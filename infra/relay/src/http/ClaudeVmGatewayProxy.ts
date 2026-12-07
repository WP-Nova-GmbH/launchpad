import type { ClaudeVmGatewayErrorCode } from "@t3tools/contracts/relay";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import {
  HttpClientRequest,
  type HttpClientResponse,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/unstable/http";
import { verifyClaudeVmPass, type ClaudeVmPassClaims } from "../auth/ClaudeVmPass.ts";
import { RelaySecretBox } from "../auth/SecretBox.ts";
import { RelayDb } from "../db.ts";
import { ClaudeGatewayHttp } from "../tenancy/ClaudeGatewayHttp.ts";
import { makeClaudeVmGateways } from "../tenancy/ClaudeVmGateways.ts";
import { makeThreadVmClaudePassBindings } from "../threads/ThreadVmClaudePassBinding.ts";
import {
  CLAUDE_VM_GATEWAY_BODY_LIMIT_BYTES,
  CLAUDE_VM_INFERENCE_PREFIX,
  gatewayRequestHeaders,
  healthWrite,
  observeGatewayResponse,
  relayAnswer,
  vmResponseHeaders,
  type GatewayObservation,
} from "./ClaudeVmGatewayAnswers.ts";

const forwardedPaths = new Map([
  [`${CLAUDE_VM_INFERENCE_PREFIX}/v1/messages`, "/v1/messages"],
  [`${CLAUDE_VM_INFERENCE_PREFIX}/v1/messages/count_tokens`, "/v1/messages/count_tokens"],
]);

export interface ForwardingGateway {
  readonly epoch: number;
  readonly status: "connected" | "failing";
  readonly errorCode: ClaudeVmGatewayErrorCode | null;
  readonly baseUrl: string;
  readonly token: string;
}

export interface ClaudeVmGatewayForwarding {
  readonly isCurrent: (claims: ClaudeVmPassClaims) => Effect.Effect<boolean, unknown>;
  readonly readForForwarding: (
    organizationId: string,
  ) => Effect.Effect<ForwardingGateway | null, unknown>;
  readonly recordHealth: (
    organizationId: string,
    epoch: number,
    errorCode: ClaudeVmGatewayErrorCode | null,
  ) => Effect.Effect<unknown, unknown>;
}

const readPass = (headers: Readonly<Record<string, string>>) => {
  const apiKey = headers["x-api-key"];
  const authorization = headers["authorization"];
  const bearer = authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined;
  if (authorization !== undefined && bearer === undefined) return undefined;
  if (apiKey !== undefined && bearer !== undefined && apiKey !== bearer) return undefined;
  return apiKey ?? bearer;
};

const declaredLength = (headers: Readonly<Record<string, string>>) => {
  const value = headers["content-length"];
  return value !== undefined && /^\d+$/u.test(value) ? Number(value) : undefined;
};

const responseBody = (response: HttpClientResponse.HttpClientResponse) =>
  response.stream.pipe(
    Stream.catchTag("HttpClientError", (error) =>
      error.reason._tag === "EmptyBodyError" ? Stream.empty : Stream.fail(error),
    ),
  );

const forward = Effect.fnUntraced(function* (input: {
  readonly request: HttpServerRequest.HttpServerRequest;
  readonly url: string;
  readonly gateway: ForwardingGateway;
  readonly recordHealth: (observed: GatewayObservation) => Effect.Effect<void>;
}) {
  const http = yield* ClaudeGatewayHttp;
  let size = 0;
  let tooLarge = false;
  const body = input.request.stream.pipe(
    Stream.mapEffect((chunk) => {
      size += chunk.length;
      if (size <= CLAUDE_VM_GATEWAY_BODY_LIMIT_BYTES) return Effect.succeed(chunk);
      tooLarge = true;
      return Effect.fail("too_large" as const);
    }),
  );
  const outgoing = HttpClientRequest.post(input.url).pipe(
    HttpClientRequest.setHeaders(gatewayRequestHeaders(input.request.headers, input.gateway.token)),
    HttpClientRequest.bodyStream(body, {
      contentType: input.request.headers["content-type"],
      contentLength: declaredLength(input.request.headers),
    }),
  );
  const startedAt = yield* Clock.currentTimeMillis;
  const response = yield* http.forward(outgoing).pipe(
    Effect.timeoutOrElse({ duration: "10 minutes", orElse: () => Effect.succeed(undefined) }),
    Effect.orElseSucceed(() => undefined),
  );
  yield* Effect.annotateCurrentSpan({
    "relay.claude_gateway.time_to_headers_ms": (yield* Clock.currentTimeMillis) - startedAt,
    "relay.claude_gateway.upstream_status": response?.status ?? 0,
  });
  if (response === undefined) {
    if (tooLarge) return relayAnswer("too_large");
    yield* input.recordHealth(observeGatewayResponse({ kind: "network" }));
    return relayAnswer("unreachable");
  }
  yield* input.recordHealth(observeGatewayResponse({ kind: "response", status: response.status }));
  if (response.status === 401) return relayAnswer("token_rejected");
  if (response.status >= 300 && response.status < 400) return relayAnswer("unreachable");
  const refused = response.status === 403;
  return HttpServerResponse.stream(responseBody(response), {
    status: refused ? 400 : response.status,
    headers: {
      ...vmResponseHeaders(response.headers),
      ...(refused ? { "x-should-retry": "false" } : {}),
    },
  });
});

export const proxyClaudeVmInference = (forwarding: ClaudeVmGatewayForwarding) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const queryAt = request.url.indexOf("?");
    const path = queryAt === -1 ? request.url : request.url.slice(0, queryAt);
    const query = queryAt === -1 ? "" : request.url.slice(queryAt);
    const upstreamPath = request.method === "POST" ? forwardedPaths.get(path) : undefined;
    yield* Effect.annotateCurrentSpan({ "relay.claude_gateway.route": upstreamPath ?? "none" });
    if (!upstreamPath) return relayAnswer("not_found");
    const claims = yield* Effect.option(verifyClaudeVmPass(readPass(request.headers) ?? ""));
    if (Option.isNone(claims)) return relayAnswer("pass_invalid");
    const { organizationId, scope } = claims.value;
    yield* Effect.annotateCurrentSpan({
      "relay.organization_id": organizationId,
      "relay.thread_id": scope.threadId,
    });
    if ((declaredLength(request.headers) ?? 0) > CLAUDE_VM_GATEWAY_BODY_LIMIT_BYTES)
      return relayAnswer("too_large");
    if (!(yield* forwarding.isCurrent(claims.value))) return relayAnswer("binding_gone");
    const gateway = yield* forwarding.readForForwarding(organizationId);
    if (!gateway) return relayAnswer("disconnected");
    const recordHealth = (observed: GatewayObservation) => {
      const write = healthWrite(gateway, observed);
      return write
        ? forwarding
            .recordHealth(organizationId, gateway.epoch, write.errorCode)
            .pipe(Effect.ignore)
        : Effect.void;
    };
    return yield* forward({
      request,
      url: `${gateway.baseUrl}${upstreamPath}${query}`,
      gateway,
      recordHealth,
    });
  }).pipe(
    Effect.catch(() => Effect.succeed(relayAnswer("relay_failed"))),
    Effect.tap((response) =>
      Effect.annotateCurrentSpan({ "relay.claude_gateway.status": response.status }),
    ),
    Effect.withSpan("relay.claude_vm_gateway.proxy"),
  );

export const claudeVmGatewayProxyRoute = HttpRouter.add(
  "*",
  `${CLAUDE_VM_INFERENCE_PREFIX}/*`,
  Effect.gen(function* () {
    const sql = (yield* RelayDb).$client;
    const gateways = makeClaudeVmGateways(sql, yield* RelaySecretBox);
    return yield* proxyClaudeVmInference({
      isCurrent: makeThreadVmClaudePassBindings(sql).isCurrent,
      readForForwarding: gateways.readForForwarding,
      recordHealth: gateways.recordHealth,
    });
  }),
);
