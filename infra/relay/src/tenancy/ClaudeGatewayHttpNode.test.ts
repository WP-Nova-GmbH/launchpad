import type * as NodeDns from "node:dns";
import * as NodeNet from "node:net";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ClaudeGatewayHttp } from "./ClaudeGatewayHttp.ts";
import { layerNode, makeGuardedLookup } from "./ClaudeGatewayHttpNode.ts";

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
