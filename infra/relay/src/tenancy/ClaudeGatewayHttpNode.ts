import * as NodeDns from "node:dns";
import * as NodeNet from "node:net";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import { isPrivateNetworkHost } from "@t3tools/shared/hostClassification";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ClaudeGatewayHttp, makeWith } from "./ClaudeGatewayHttp.ts";

type ResolveAll = (
  hostname: string,
  options: NodeDns.LookupAllOptions,
  callback: (error: NodeJS.ErrnoException | null, addresses: NodeDns.LookupAddress[]) => void,
) => void;

export type PrivateGatewayHosts = ReadonlyMap<
  string,
  { readonly address: string; readonly port: string }
>;

const PRIVATE_HOSTS_SETTING = "RELAY_CLAUDE_GATEWAY_PRIVATE_HOSTS";

const systemResolveAll: ResolveAll = (hostname, options, callback) =>
  NodeDns.lookup(hostname, options, callback);

const normalizeHost = (hostname: string) => hostname.trim().toLowerCase().replace(/\.$/, "");

export const parsePrivateGatewayHosts = (value: string): PrivateGatewayHosts => {
  const hosts = new Map<string, { address: string; port: string }>();
  for (const entry of value.split(",").map((part) => part.trim())) {
    if (!entry) continue;
    const [target = "", address = "", ...extra] = entry.split("=").map((part) => part.trim());
    const [host = "", port = "443", ...rest] = target.split(":");
    const name = normalizeHost(host);
    if (
      extra.length > 0 ||
      rest.length > 0 ||
      !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(name) ||
      !/^[1-9][0-9]{0,4}$/.test(port) ||
      Number(port) > 65535 ||
      NodeNet.isIP(address) === 0 ||
      hosts.has(name)
    )
      throw new Error(
        `${PRIVATE_HOSTS_SETTING} takes host[:port]=address pairs; "${entry}" is not one.`,
      );
    hosts.set(name, { address, port: port === "443" ? "" : port });
  }
  return hosts;
};

export const makeGuardedLookup =
  (
    resolveAll: ResolveAll = systemResolveAll,
    privateHosts: PrivateGatewayHosts = new Map(),
  ): NodeNet.LookupFunction =>
  (hostname, options, callback) => {
    const pinned = privateHosts.get(normalizeHost(hostname))?.address;
    if (pinned) {
      const family = NodeNet.isIP(pinned);
      if (options.all) return callback(null, [{ address: pinned, family }]);
      return callback(null, pinned, family);
    }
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
  };

export const reachesGateway = (privateHosts: PrivateGatewayHosts) => (url: URL) =>
  url.protocol === "https:" &&
  (privateHosts.get(normalizeHost(url.hostname))?.port ?? url.port) === url.port;

export const layerNodeWith = (privateHosts: PrivateGatewayHosts) =>
  Layer.effect(ClaudeGatewayHttp, makeWith(reachesGateway(privateHosts))).pipe(
    Layer.provide(
      NodeHttpClient.layerNodeHttpNoAgent.pipe(
        Layer.provide(
          NodeHttpClient.layerAgentOptions({
            lookup: makeGuardedLookup(systemResolveAll, privateHosts),
          }),
        ),
      ),
    ),
  );

export const layerNode = Layer.unwrap(
  Effect.gen(function* () {
    const setting = yield* Config.String(PRIVATE_HOSTS_SETTING).pipe(Config.withDefault(""));
    const privateHosts = yield* Effect.try(() => parsePrivateGatewayHosts(setting));
    return layerNodeWith(privateHosts);
  }),
);
