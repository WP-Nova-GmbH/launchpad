import type * as NodeDns from "node:dns";
import * as NodeNet from "node:net";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/unstable/http/FetchHttpClient";
import * as HttpClient from "effect/unstable/http/HttpClient";
import * as HttpClientError from "effect/unstable/http/HttpClientError";
import type * as HttpClientRequest from "effect/unstable/http/HttpClientRequest";
import * as HttpClientResponse from "effect/unstable/http/HttpClientResponse";
import { ClaudeGatewayHttp, layerNode, make, makeGuardedLookup } from "./ClaudeGatewayHttp.ts";

type LookupResult = {
  error: NodeJS.ErrnoException | null;
  address: unknown;
  family: number | undefined;
};

const lookupAgainst = (addresses: NodeDns.LookupAddress[], all: boolean) =>
  new Promise<LookupResult>((resolve) =>
    makeGuardedLookup((_hostname, _options, callback) => callback(null, addresses))(
      "gateway.example.com",
      { all },
      (error, address, family) => resolve({ error, address, family }),
    ),
  );

const publicAddress = { address: "93.184.216.34", family: 4 };

describe("makeGuardedLookup", () => {
  it("refuses any private, loopback or empty answer", async () => {
    for (const addresses of [
      [{ address: "10.0.0.8", family: 4 }],
      [publicAddress, { address: "127.0.0.1", family: 4 }],
      [{ address: "fd00::1", family: 6 }],
      [],
    ])
      expect((await lookupAgainst(addresses, false)).error?.code).toBe("EPRIVATEADDRESS");
  });

  it("answers in the shape the caller asked for", async () => {
    expect(await lookupAgainst([publicAddress], false)).toEqual({
      error: null,
      address: "93.184.216.34",
      family: 4,
    });
    expect((await lookupAgainst([publicAddress], true)).address).toEqual([publicAddress]);
  });
});

const countingServer = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<{ server: NodeNet.Server; connections: () => number }>((resolve) => {
        let connections = 0;
        const server = NodeNet.createServer((socket) => {
          connections += 1;
          socket.destroy();
        });
        server.listen(0, "127.0.0.1", () => resolve({ server, connections: () => connections }));
      }),
  ),
  ({ server }) =>
    Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
);

const listeningPort = (server: NodeNet.Server) => {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected a TCP address");
  return address.port;
};

describe("ClaudeGatewayHttp on Node", () => {
  it.live("refuses a host that resolves to loopback before opening a socket", () =>
    Effect.gen(function* () {
      const { server, connections } = yield* countingServer;
      const http = yield* ClaudeGatewayHttp;
      const result = yield* http.probe(`https://localhost:${listeningPort(server)}`, "secret");
      expect(result).toBe("unreachable");
      expect(connections()).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(layerNode)),
  );
});

const stubbed = (
  respond: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<Response, HttpClientError.HttpClientError>,
) => {
  const requests: HttpClientRequest.HttpClientRequest[] = [];
  const fetchOptions: globalThis.RequestInit[] = [];
  const service = make.pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.gen(function* () {
          requests.push(request);
          fetchOptions.push(
            Option.getOrElse(yield* Effect.serviceOption(FetchHttpClient.RequestInit), () => ({})),
          );
          return HttpClientResponse.fromWeb(request, yield* respond(request));
        }),
      ),
    ),
  );
  return { requests, fetchOptions, service };
};

const jsonBody = (request: HttpClientRequest.HttpClientRequest | undefined): unknown => {
  if (request?.body._tag !== "Uint8Array") throw new Error("expected a JSON body");
  return JSON.parse(new TextDecoder().decode(request.body.body));
};

const baseUrl = "https://gateway.example.com/anthropic";

describe("ClaudeGatewayHttp probe", () => {
  it.effect("sends one Messages request with both auth headers and no redirects", () =>
    Effect.gen(function* () {
      const f = stubbed(() => Effect.succeed(Response.json({ type: "message", content: [] })));
      expect(yield* (yield* f.service).probe(baseUrl, "tok-1234")).toBeNull();
      const [request] = f.requests;
      expect(f.requests).toHaveLength(1);
      expect(request?.method).toBe("POST");
      expect(request?.url).toBe(`${baseUrl}/v1/messages`);
      expect(request?.headers).toMatchObject({
        authorization: "Bearer tok-1234",
        "x-api-key": "tok-1234",
        "anthropic-version": "2023-06-01",
      });
      expect(jsonBody(request)).toEqual({
        model: "claude-haiku-5-5",
        max_tokens: 1,
        messages: [{ role: "user", content: "." }],
      });
      expect(f.fetchOptions).toEqual([{ redirect: "error", credentials: "omit" }]);
    }),
  );

  it.effect("maps what the gateway answers to an error code", () =>
    Effect.gen(function* () {
      const cases: Array<[Effect.Effect<Response, HttpClientError.HttpClientError>, unknown]> = [
        [
          Effect.succeed(Response.json({ type: "error", error: {} }, { status: 401 })),
          "token_rejected",
        ],
        [
          Effect.succeed(
            new Response(null, { status: 307, headers: { location: "https://x.example" } }),
          ),
          "unreachable",
        ],
        [Effect.succeed(new Response("<html>Welcome</html>")), "unexpected_response"],
        [
          Effect.succeed(new Response(`{"type":"message","pad":"${"x".repeat(70_000)}"}`)),
          "unexpected_response",
        ],
      ];
      for (const [response, expected] of cases)
        expect(yield* (yield* stubbed(() => response).service).probe(baseUrl, "tok")).toBe(
          expected,
        );
      const failing = stubbed((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause: "refused" }),
          }),
        ),
      );
      expect(yield* (yield* failing.service).probe(baseUrl, "tok")).toBe("unreachable");
    }),
  );

  it.effect("gives up on a silent gateway after 15 seconds", () =>
    Effect.gen(function* () {
      const sent = yield* Deferred.make<void>();
      const f = stubbed(() => Deferred.succeed(sent, undefined).pipe(Effect.andThen(Effect.never)));
      const work = yield* (yield* f.service).probe(baseUrl, "tok").pipe(Effect.forkChild);
      yield* Deferred.await(sent);
      yield* TestClock.adjust("15 seconds");
      expect(yield* Fiber.join(work)).toBe("unreachable");
    }),
  );
});
