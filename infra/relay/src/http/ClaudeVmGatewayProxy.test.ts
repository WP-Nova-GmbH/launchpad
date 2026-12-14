import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import type { ClaudeVmGatewayErrorCode } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/unstable/http/FetchHttpClient";
import * as HttpServerRequest from "effect/unstable/http/HttpServerRequest";
import * as HttpServerResponse from "effect/unstable/http/HttpServerResponse";

import * as RelayConfiguration from "../Config.ts";
import { signClaudeVmPass } from "../auth/ClaudeVmPass.ts";
import { ClaudeGatewayHttp, make as makeGatewayHttp } from "../tenancy/ClaudeGatewayHttp.ts";
import { CLAUDE_VM_INFERENCE_PREFIX } from "./ClaudeVmGatewayAnswers.ts";
import { proxyClaudeVmInference, type ForwardingGateway } from "./ClaudeVmGatewayProxy.ts";

const relayKeys = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const layer = Layer.mergeAll(
  RelayConfiguration.layer(
    RelayConfiguration.RelayConfiguration.of({
      relayIssuer: "https://relay.example.test/",
      apns: null,
      apnsDeliveryJobSigningSecret: Redacted.make("job-secret"),
      clerkSecretKey: Redacted.make("clerk-secret"),
      clerkPublishableKey: "pk_test_test",
      clerkJwtAudience: "t3-code-relay",
      cloudMintPrivateKey: Redacted.make(relayKeys.privateKey),
      cloudMintPublicKey: relayKeys.publicKey,
      github: undefined,
      managedEndpointBaseDomain: undefined,
      managedEndpointNamespace: undefined,
    }),
  ),
  NodeCryptoLayer.layer,
  Layer.effect(ClaudeGatewayHttp, makeGatewayHttp).pipe(Layer.provide(FetchHttpClient.layer)),
);
const claims = {
  organizationId: "org",
  environmentId: "vm-environment",
  credentialId: "vm-credential",
  scope: {
    allocationId: "allocation",
    threadId: ThreadId.make("thread"),
    repositoryId: "repo",
    generation: 2,
  },
};

const signal = () => {
  let resolve = () => {};
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve: () => resolve() };
};

interface SeenRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
}
type GatewayHandler = (
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  seen: Array<SeenRequest>,
) => void;

const reply =
  (status: number, body: string, headers: NodeHttp.OutgoingHttpHeaders = {}): GatewayHandler =>
  (request, response, seen) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", () => {
      seen.push({
        method: request.method!,
        url: request.url!,
        headers: request.headers,
        body: text,
      });
      response.writeHead(status, { "content-type": "application/json", ...headers });
      response.end(body);
    });
    request.on("error", () => undefined);
  };

const startGateway = (handler: GatewayHandler) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ baseUrl: string; seen: Array<SeenRequest>; server: NodeHttp.Server }>(
          (resolve) => {
            const seen: Array<SeenRequest> = [];
            const server = NodeHttp.createServer((request, response) =>
              handler(request, response, seen),
            );
            server.listen(0, "127.0.0.1", () =>
              resolve({
                baseUrl: `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}/gateway`,
                seen,
                server,
              }),
            );
          },
        ),
    ),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
  );

const forwarding = (gateways: Array<ForwardingGateway | null>, current = true) => {
  const writes: Array<readonly [number, ClaudeVmGatewayErrorCode | null]> = [];
  const [first = null, ...later] = gateways;
  let gateway = first;
  let reads = 0;
  return {
    writes,
    store: {
      isCurrent: () => Effect.succeed(current),
      readForForwarding: () =>
        Effect.sync(() => {
          if (reads++ > 0 && later.length) gateway = later.shift() ?? null;
          return gateway;
        }),
      recordHealth: (
        _organizationId: string,
        epoch: number,
        errorCode: ClaudeVmGatewayErrorCode | null,
      ) =>
        Effect.sync(() => {
          writes.push([epoch, errorCode]);
          if (gateway && gateway.epoch === epoch)
            gateway = { ...gateway, status: errorCode ? "failing" : "connected", errorCode };
        }),
    },
  };
};

const connected = (baseUrl: string, epoch = 1, token = "gateway-token"): ForwardingGateway => ({
  epoch,
  status: "connected",
  errorCode: null,
  baseUrl,
  token,
});

const send = (
  store: ReturnType<typeof forwarding>["store"],
  init: {
    readonly path?: string;
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: BodyInit;
    readonly pass?: string | null;
  } = {},
) =>
  Effect.gen(function* () {
    const pass =
      init.pass === undefined ? (yield* signClaudeVmPass(claims)).pass : (init.pass ?? undefined);
    const request = new Request(
      `https://relay.example.test${CLAUDE_VM_INFERENCE_PREFIX}${init.path ?? "/v1/messages?beta=true"}`,
      {
        method: init.method ?? "POST",
        headers: {
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
          ...(pass ? { "x-api-key": pass, authorization: `Bearer ${pass}` } : {}),
          ...init.headers,
        },
        ...(init.method === "GET" || init.method === "HEAD"
          ? {}
          : { body: init.body ?? '{"model":"claude","messages":[]}', duplex: "half" }),
      } as RequestInit,
    );
    const response = yield* proxyClaudeVmInference(store).pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(request),
      ),
    );
    return HttpServerResponse.toWeb(response, { context: yield* Effect.context<never>() });
  });

const errorOf = (response: Response) =>
  Effect.promise(() => response.json() as Promise<{ error: { type: string; message: string } }>);

describe("Claude gateway proxy", () => {
  it.effect("forwards with the gateway token, keeps the query and hides the token", () =>
    Effect.gen(function* () {
      const gateway = yield* startGateway(
        reply(200, '{"type":"message"}', { "request-id": "req_1", "set-cookie": "a=1" }),
      );
      const f = forwarding([connected(gateway.baseUrl)]);
      const response = yield* send(f.store, { headers: { "x-claude-code-session-id": "s" } });
      const pass = (yield* signClaudeVmPass(claims)).pass;
      expect(response.status).toBe(200);
      expect(yield* Effect.promise(() => response.text())).toBe('{"type":"message"}');
      expect([...response.headers.keys()].sort()).toEqual(
        ["cache-control", "content-type", "request-id"].sort(),
      );
      const [seen] = gateway.seen;
      expect(seen?.url).toBe("/gateway/v1/messages?beta=true");
      expect(seen?.headers["x-api-key"]).toBe("gateway-token");
      expect(seen?.headers.authorization).toBe("Bearer gateway-token");
      expect(seen?.headers["x-claude-code-session-id"]).toBe("s");
      expect(JSON.stringify(seen?.headers)).not.toContain(pass.split(".")[2]);
      expect(seen?.body).toBe('{"model":"claude","messages":[]}');
      expect(f.writes).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("streams server-sent events as the gateway sends them", () =>
    Effect.gen(function* () {
      const firstRead = signal();
      const gateway = yield* startGateway((request, response) => {
        request.resume();
        request.on("end", () => {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.write("event: message_start\ndata: {}\n\n");
          void firstRead.promise.then(() => {
            response.write("event: ping\ndata: {}\n\n");
            response.end("event: message_stop\ndata: {}\n\n");
          });
        });
      });
      const response = yield* send(forwarding([connected(gateway.baseUrl)]).store);
      const reader = response.body!.getReader();
      const first = new TextDecoder().decode((yield* Effect.promise(() => reader.read())).value);
      expect(first).toBe("event: message_start\ndata: {}\n\n");
      firstRead.resolve();
      let rest = "";
      for (;;) {
        const chunk = yield* Effect.promise(() => reader.read());
        if (chunk.done) break;
        rest += new TextDecoder().decode(chunk.value);
      }
      expect(rest).toBe("event: ping\ndata: {}\n\nevent: message_stop\ndata: {}\n\n");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("aborts the gateway request when the VM disconnects", () =>
    Effect.gen(function* () {
      const closed = signal();
      const gateway = yield* startGateway((request, response) => {
        request.resume();
        request.on("end", () => {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.write("event: message_start\ndata: {}\n\n");
          response.on("close", () => closed.resolve());
        });
      });
      const response = yield* send(forwarding([connected(gateway.baseUrl)]).store);
      const reader = response.body!.getReader();
      yield* Effect.promise(() => reader.read());
      yield* Effect.promise(() => reader.cancel());
      yield* Effect.promise(() => closed.promise);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("uses the new gateway and token after an epoch change", () =>
    Effect.gen(function* () {
      const first = yield* startGateway(reply(200, "{}"));
      const second = yield* startGateway(reply(200, "{}"));
      const f = forwarding([connected(first.baseUrl), connected(second.baseUrl, 2, "rotated")]);
      yield* send(f.store);
      yield* send(f.store);
      expect(first.seen.map((seen) => seen.headers["x-api-key"])).toEqual(["gateway-token"]);
      expect(second.seen.map((seen) => seen.headers["x-api-key"])).toEqual(["rotated"]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});

describe("Claude gateway proxy answers", () => {
  it.effect("refuses a missing, forged or mismatched pass with 401", () =>
    Effect.gen(function* () {
      const gateway = yield* startGateway(reply(200, "{}"));
      const f = forwarding([connected(gateway.baseUrl)]);
      const pass = (yield* signClaudeVmPass(claims)).pass;
      for (const init of [
        { pass: null },
        { pass: "not.a.pass" },
        { pass: null, headers: { "x-api-key": pass, authorization: "Bearer other" } },
        { pass: null, headers: { authorization: `Basic ${pass}` } },
      ]) {
        const response = yield* send(f.store, init);
        expect(response.status).toBe(401);
        expect((yield* errorOf(response)).error.type).toBe("authentication_error");
      }
      expect(gateway.seen).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("answers 400 without contacting the gateway for a stale binding or a disconnect", () =>
    Effect.gen(function* () {
      const gateway = yield* startGateway(reply(200, "{}"));
      const stale = yield* send(forwarding([connected(gateway.baseUrl)], false).store);
      expect(stale.status).toBe(400);
      expect(stale.headers.get("x-should-retry")).toBe("false");
      expect((yield* errorOf(stale)).error.message).toBe(
        "This VM can no longer use Claude for VMs.",
      );
      const disconnected = yield* send(forwarding([null]).store);
      expect(disconnected.status).toBe(400);
      expect((yield* errorOf(disconnected)).error.message).toContain("disconnected");
      expect(gateway.seen).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("turns a gateway 401 into a permanent 400 and records it once", () =>
    Effect.gen(function* () {
      let status = 401;
      const gateway = yield* startGateway((request, response, seen) =>
        reply(status, '{"error":"gateway-token rejected"}')(request, response, seen),
      );
      const f = forwarding([connected(gateway.baseUrl)]);
      for (const _ of [1, 2]) {
        const response = yield* send(f.store);
        expect(response.status).toBe(400);
        expect(response.headers.get("x-should-retry")).toBe("false");
        const body = yield* errorOf(response);
        expect(body.error.message).toContain("replace it in Claude for VMs");
        expect(JSON.stringify(body)).not.toContain("gateway-token");
      }
      expect(f.writes).toEqual([[1, "token_rejected"]]);
      status = 200;
      expect((yield* send(f.store)).status).toBe(200);
      expect(f.writes).toEqual([
        [1, "token_rejected"],
        [1, null],
      ]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("passes a gateway 403 body through as a 400 without recording health", () =>
    Effect.gen(function* () {
      const refusal =
        '{"type":"error","error":{"type":"permission_error","message":"model blocked"}}';
      const gateway = yield* startGateway(reply(403, refusal));
      const f = forwarding([connected(gateway.baseUrl)]);
      const response = yield* send(f.store);
      expect(response.status).toBe(400);
      expect(response.headers.get("x-should-retry")).toBe("false");
      expect(yield* Effect.promise(() => response.text())).toBe(refusal);
      expect(f.writes).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("passes rate limits and overloads through unchanged", () =>
    Effect.gen(function* () {
      for (const status of [429, 529]) {
        const body = `{"type":"error","error":{"type":"status_${status}"}}`;
        const gateway = yield* startGateway(
          reply(status, body, { "retry-after": "7", "x-should-retry": "true" }),
        );
        const f = forwarding([connected(gateway.baseUrl)]);
        const response = yield* send(f.store);
        expect(response.status).toBe(status);
        expect(response.headers.get("retry-after")).toBe("7");
        expect(response.headers.get("x-should-retry")).toBe("true");
        expect(yield* Effect.promise(() => response.text())).toBe(body);
        expect(f.writes).toEqual([]);
      }
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("answers 502 for an unreachable gateway and records it once", () =>
    Effect.gen(function* () {
      const gone = yield* Effect.scoped(startGateway(reply(200, "{}")));
      const f = forwarding([connected(gone.baseUrl)]);
      for (const _ of [1, 2]) {
        const response = yield* send(f.store);
        expect(response.status).toBe(502);
        expect((yield* errorOf(response)).error.type).toBe("api_error");
      }
      expect(f.writes).toEqual([[1, "unreachable"]]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("answers 502 for a redirect without following it", () =>
    Effect.gen(function* () {
      const target = yield* startGateway(reply(200, "{}"));
      const gateway = yield* startGateway(
        reply(307, "", { location: `${target.baseUrl}/v1/messages` }),
      );
      const f = forwarding([connected(gateway.baseUrl)]);
      expect((yield* send(f.store)).status).toBe(502);
      expect(gateway.seen).toHaveLength(1);
      expect(target.seen).toEqual([]);
      expect(f.writes).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("answers 413 for a declared or streamed body over 32 MiB", () =>
    Effect.gen(function* () {
      const gateway = yield* startGateway(reply(200, "{}"));
      const f = forwarding([connected(gateway.baseUrl)]);
      const declared = yield* send(f.store, {
        headers: { "content-length": String(33 * 1024 * 1024) },
      });
      expect(declared.status).toBe(413);
      expect(gateway.seen).toEqual([]);
      const chunk = new Uint8Array(1024 * 1024);
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull: (controller) => {
          if (sent++ < 33) controller.enqueue(chunk);
          else controller.close();
        },
      });
      const streamed = yield* send(f.store, { body });
      expect(streamed.status).toBe(413);
      expect(f.writes).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("answers 404 for every other method or path", () =>
    Effect.gen(function* () {
      const gateway = yield* startGateway(reply(200, "{}"));
      const f = forwarding([connected(gateway.baseUrl)]);
      for (const init of [
        { path: "/v1/models", method: "GET" },
        { path: "/v1/messages", method: "GET" },
        { path: "/api/hello", method: "HEAD" },
        { path: "/v1/messages/batches" },
        { path: "/v1/complete" },
      ]) {
        expect((yield* send(f.store, init)).status).toBe(404);
      }
      expect(gateway.seen).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
