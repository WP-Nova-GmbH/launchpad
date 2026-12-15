import type * as NodeDns from "node:dns";
import * as NodeNet from "node:net";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ClaudeGatewayHttp } from "./ClaudeGatewayHttp.ts";
import {
  layerNode,
  layerNodeWith,
  makeGuardedLookup,
  parsePrivateGatewayHosts,
  type PrivateGatewayHosts,
} from "./ClaudeGatewayHttpNode.ts";

type LookupResult = {
  error: NodeJS.ErrnoException | null;
  address: unknown;
  family: number | undefined;
};

const lookupAgainst = (
  addresses: NodeDns.LookupAddress[],
  all: boolean,
  hostname = "gateway.example.com",
  privateHosts: PrivateGatewayHosts = new Map(),
) =>
  new Promise<LookupResult>((resolve) =>
    makeGuardedLookup((_hostname, _options, callback) => callback(null, addresses), privateHosts)(
      hostname,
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

  it("sends only a host the operator allowed to its fixed private address", async () => {
    const allowed = parsePrivateGatewayHosts("proxy.corp.example.com=10.110.10.10");
    expect(await lookupAgainst([publicAddress], false, "PROXY.corp.example.com.", allowed)).toEqual(
      { error: null, address: "10.110.10.10", family: 4 },
    );
    expect(
      (await lookupAgainst([publicAddress], true, "proxy.corp.example.com", allowed)).address,
    ).toEqual([{ address: "10.110.10.10", family: 4 }]);
    expect(
      (
        await lookupAgainst(
          [{ address: "10.110.10.10", family: 4 }],
          false,
          "other.corp.example.com",
          allowed,
        )
      ).error?.code,
    ).toBe("EPRIVATEADDRESS");
  });
});

describe("parsePrivateGatewayHosts", () => {
  it("reads host[:port]=address pairs and refuses anything else", () => {
    expect([...parsePrivateGatewayHosts("")]).toEqual([]);
    expect([
      ...parsePrivateGatewayHosts(
        " Proxy.Example.com=10.0.0.5 , v6.example.com:8443=fd00::1 , tls.example.com:443=10.0.0.6,",
      ),
    ]).toEqual([
      ["proxy.example.com", { address: "10.0.0.5", port: "" }],
      ["v6.example.com", { address: "fd00::1", port: "8443" }],
      ["tls.example.com", { address: "10.0.0.6", port: "" }],
    ]);
    for (const invalid of [
      "proxy.example.com",
      "proxy.example.com=gateway.example.com",
      "proxy.example.com=10.0.0.5=10.0.0.6",
      "localhost=127.0.0.1",
      "https://proxy.example.com=10.0.0.5",
      "proxy.example.com:0=10.0.0.5",
      "proxy.example.com:65536=10.0.0.5",
      "proxy.example.com:80:81=10.0.0.5",
      "proxy.example.com=10.0.0.5,proxy.example.com=10.0.0.6",
    ])
      expect(() => parsePrivateGatewayHosts(invalid)).toThrow("host[:port]=address");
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

  const probePinned = (pin: string, url: string) =>
    Effect.gen(function* () {
      const http = yield* ClaudeGatewayHttp;
      return yield* http.probe(url, "secret");
    }).pipe(Effect.provide(layerNodeWith(parsePrivateGatewayHosts(pin))));

  it.live("connects to the fixed private address of an allowed host and port", () =>
    Effect.gen(function* () {
      const { server, connections } = yield* countingServer;
      const port = listeningPort(server);
      yield* probePinned(
        `gateway.example.test:${port}=127.0.0.1`,
        `https://gateway.example.test:${port}`,
      );
      expect(connections()).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.live("refuses an allowed host on another port or without https before opening a socket", () =>
    Effect.gen(function* () {
      const { server, connections } = yield* countingServer;
      const port = listeningPort(server);
      for (const [pin, url] of [
        ["gateway.example.test=127.0.0.1", `https://gateway.example.test:${port}`],
        [`gateway.example.test:${port}=127.0.0.1`, `http://gateway.example.test:${port}`],
      ] as const)
        expect(yield* probePinned(pin, url)).toBe("unreachable");
      expect(connections()).toBe(0);
    }).pipe(Effect.scoped),
  );
});
