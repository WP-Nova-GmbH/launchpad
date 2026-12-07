import * as NodeDns from "node:dns";
import type * as NodeNet from "node:net";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import type { ClaudeVmGatewayErrorCode } from "@t3tools/contracts/relay";
import { isPrivateNetworkHost } from "@t3tools/shared/hostClassification";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/unstable/http/FetchHttpClient";
import * as HttpClient from "effect/unstable/http/HttpClient";
import * as HttpClientRequest from "effect/unstable/http/HttpClientRequest";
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
  }
>()("relay/ClaudeGatewayHttp") {}

type ResolveAll = (
  hostname: string,
  options: NodeDns.LookupAllOptions,
  callback: (error: NodeJS.ErrnoException | null, addresses: NodeDns.LookupAddress[]) => void,
) => void;

const systemResolveAll: ResolveAll = (hostname, options, callback) =>
  NodeDns.lookup(hostname, options, callback);

export const makeGuardedLookup =
  (resolveAll: ResolveAll = systemResolveAll): NodeNet.LookupFunction =>
  (hostname, options, callback) =>
    resolveAll(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error, []);
      const [first] = addresses;
      if (!first || addresses.some((entry) => isPrivateNetworkHost(entry.address)))
        return callback(
          Object.assign(new Error("The gateway resolves to a private network address."), {
            code: "EPRIVATEADDRESS",
          }),
          [],
        );
      if (options.all) return callback(null, addresses);
      callback(null, first.address, first.family);
    });

export const guardedNodeHttpClientLayer = NodeHttpClient.layerNodeHttpNoAgent.pipe(
  Layer.provide(NodeHttpClient.layerAgentOptions({ lookup: makeGuardedLookup() })),
);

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

export const make = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const send = (baseUrl: string, token: string) =>
    Effect.gen(function* () {
      const request = claudeGatewayProbeRequest(baseUrl, token);
      const response = yield* client.execute(
        HttpClientRequest.post(request.url).pipe(
          HttpClientRequest.setHeaders(request.headers),
          HttpClientRequest.bodyJsonUnsafe(request.body),
        ),
      );
      if (response.status >= 300 && response.status < 400)
        return { kind: "redirect" } satisfies ClaudeGatewayProbeOutcome;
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
      Effect.provideService(FetchHttpClient.RequestInit, {
        redirect: "error",
        credentials: "omit",
      }),
      Effect.map(classifyClaudeGatewayProbe),
      Effect.withTracerEnabled(false),
    );
  return ClaudeGatewayHttp.of({ probe });
});

export const layerNode = Layer.effect(ClaudeGatewayHttp, make).pipe(
  Layer.provide(guardedNodeHttpClientLayer),
);
export const layerFetch = Layer.effect(ClaudeGatewayHttp, make).pipe(
  Layer.provide(FetchHttpClient.layer),
);
