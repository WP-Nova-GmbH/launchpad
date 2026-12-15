import type { ClaudeVmGatewayErrorCode } from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/unstable/http/FetchHttpClient";
import * as HttpClient from "effect/unstable/http/HttpClient";
import * as HttpClientRequest from "effect/unstable/http/HttpClientRequest";
import * as HttpClientError from "effect/unstable/http/HttpClientError";
import type * as HttpClientResponse from "effect/unstable/http/HttpClientResponse";
import {
  CLAUDE_GATEWAY_PROBE_BODY_LIMIT_BYTES,
  classifyClaudeGatewayProbe,
  claudeGatewayProbeRequest,
  type ClaudeGatewayProbeOutcome,
} from "./ClaudeGatewayProbe.ts";

export class ClaudeGatewayHttp extends Context.Service<
  ClaudeGatewayHttp,
  {
    readonly probe: (
      baseUrl: string,
      token: string,
    ) => Effect.Effect<ClaudeVmGatewayErrorCode | null>;
    readonly forward: (
      request: HttpClientRequest.HttpClientRequest,
    ) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>;
  }
>()("launchpad-relay/tenancy/ClaudeGatewayHttp") {}

const readBoundedBody = (response: HttpClientResponse.HttpClientResponse) =>
  response.stream.pipe(
    Stream.catchTag("HttpClientError", (error) =>
      error.reason._tag === "EmptyBodyError" ? Stream.empty : Stream.fail(error),
    ),
    Stream.runFoldEffect(
      () => new Uint8Array(0),
      (previous, chunk) => {
        if (previous.length + chunk.length > CLAUDE_GATEWAY_PROBE_BODY_LIMIT_BYTES)
          return Effect.fail("too_large" as const);
        const next = new Uint8Array(previous.length + chunk.length);
        next.set(previous);
        next.set(chunk, previous.length);
        return Effect.succeed(next);
      },
    ),
    Effect.map((bytes) => new TextDecoder().decode(bytes)),
    Effect.catchIf(
      (error) => error === "too_large",
      () => Effect.succeed(""),
    ),
  );

const fetchInit: RequestInit = { redirect: "manual", credentials: "omit" };

export const makeWith = (reaches: (url: URL) => boolean) =>
  Effect.gen(function* () {
    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.mapRequestEffect((request) =>
        URL.canParse(request.url) && reaches(new URL(request.url))
          ? Effect.succeed(request)
          : Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.InvalidUrlError({
                  request,
                  description: "The relay does not send Claude gateway traffic to this address.",
                }),
              }),
            ),
      ),
    );
    const send = (baseUrl: string, token: string) =>
      Effect.gen(function* () {
        const request = claudeGatewayProbeRequest(baseUrl, token);
        const response = yield* client.execute(
          HttpClientRequest.post(request.url).pipe(
            HttpClientRequest.setHeaders(request.headers),
            HttpClientRequest.bodyJsonUnsafe(request.body),
          ),
        );
        const body = yield* readBoundedBody(response);
        return {
          kind: "response",
          status: response.status,
          body,
        } satisfies ClaudeGatewayProbeOutcome;
      });
    const probe = (baseUrl: string, token: string) =>
      send(baseUrl, token).pipe(
        Effect.timeoutOrElse({
          duration: "15 seconds",
          orElse: () => Effect.succeed<ClaudeGatewayProbeOutcome>({ kind: "timeout" }),
        }),
        Effect.orElseSucceed((): ClaudeGatewayProbeOutcome => ({ kind: "network" })),
        Effect.provideService(FetchHttpClient.RequestInit, fetchInit),
        Effect.map(classifyClaudeGatewayProbe),
        Effect.withTracerEnabled(false),
      );
    const forward = (request: HttpClientRequest.HttpClientRequest) =>
      client.execute(request).pipe(Effect.provideService(FetchHttpClient.RequestInit, fetchInit));
    return ClaudeGatewayHttp.of({ probe, forward });
  });

export const make = makeWith((url) => url.protocol === "https:");

export const layerFetch = Layer.effect(ClaudeGatewayHttp, make).pipe(
  Layer.provide(FetchHttpClient.layer),
);
