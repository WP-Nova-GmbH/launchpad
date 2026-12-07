import * as NodeDns from "node:dns";
import type * as NodeNet from "node:net";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import { isPrivateNetworkHost } from "@t3tools/shared/hostClassification";
import * as Layer from "effect/Layer";
import { ClaudeGatewayHttp, make } from "./ClaudeGatewayHttp.ts";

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

const guardedNodeHttpClientLayer = NodeHttpClient.layerNodeHttpNoAgent.pipe(
  Layer.provide(NodeHttpClient.layerAgentOptions({ lookup: makeGuardedLookup() })),
);

export const layerNode = Layer.effect(ClaudeGatewayHttp, make).pipe(
  Layer.provide(guardedNodeHttpClientLayer),
);
