import type { ClaudeVmGatewayErrorCode, RelayClaudeVmGateway } from "@t3tools/contracts/relay";
import * as HttpServerResponse from "effect/unstable/http/HttpServerResponse";

export const CLAUDE_VM_INFERENCE_PREFIX = "/v1/vm-inference/claude";
export const CLAUDE_VM_GATEWAY_BODY_LIMIT_BYTES = 32 * 1024 * 1024;

const answers = {
  pass_invalid: {
    status: 401,
    type: "authentication_error",
    message: "Launchpad gateway pass is invalid or expired.",
    retry: true,
  },
  binding_gone: {
    status: 400,
    type: "invalid_request_error",
    message: "This VM can no longer use Claude for VMs.",
    retry: false,
  },
  disconnected: {
    status: 400,
    type: "invalid_request_error",
    message: "Claude for VMs is disconnected. Ask an organization admin to reconnect it.",
    retry: false,
  },
  token_rejected: {
    status: 400,
    type: "invalid_request_error",
    message:
      "The Claude gateway rejected the organization's token. Ask an organization admin to replace it in Claude for VMs.",
    retry: false,
  },
  unreachable: {
    status: 502,
    type: "api_error",
    message: "Claude for VMs could not reach the gateway.",
    retry: true,
  },
  relay_failed: {
    status: 500,
    type: "api_error",
    message: "Claude for VMs failed inside the Launchpad relay.",
    retry: true,
  },
  too_large: {
    status: 413,
    type: "request_too_large",
    message: "Request is larger than 32 MiB.",
    retry: false,
  },
  not_found: {
    status: 404,
    type: "not_found_error",
    message: "Claude for VMs forwards only the Messages API.",
    retry: false,
  },
} as const;

export type ClaudeVmGatewayRelayAnswer = keyof typeof answers;

export const relayAnswer = (answer: ClaudeVmGatewayRelayAnswer) => {
  const { status, type, message, retry } = answers[answer];
  return HttpServerResponse.jsonUnsafe(
    { type: "error", error: { type, message } },
    {
      status,
      headers: {
        "cache-control": "no-store",
        ...(retry ? {} : { "x-should-retry": "false" }),
      },
    },
  );
};

export type GatewayObservation = "ok" | "token_rejected" | "unreachable" | "other";

export const observeGatewayResponse = (
  outcome: { readonly kind: "response"; readonly status: number } | { readonly kind: "network" },
): GatewayObservation => {
  if (outcome.kind === "network") return "unreachable";
  if (outcome.status >= 200 && outcome.status < 300) return "ok";
  return outcome.status === 401 ? "token_rejected" : "other";
};

export const healthWrite = (
  stored: Pick<RelayClaudeVmGateway, "status" | "errorCode">,
  observed: GatewayObservation,
): { readonly errorCode: ClaudeVmGatewayErrorCode | null } | undefined => {
  if (observed === "other") return undefined;
  const errorCode = observed === "ok" ? null : observed;
  const current = stored.status === "failing" ? stored.errorCode : null;
  return current === errorCode ? undefined : { errorCode };
};

const allowed = (name: string, exact: ReadonlyArray<string>, prefixes: ReadonlyArray<string>) =>
  exact.includes(name) || prefixes.some((prefix) => name.startsWith(prefix));

const pick = (
  headers: Readonly<Record<string, string>>,
  exact: ReadonlyArray<string>,
  prefixes: ReadonlyArray<string>,
) =>
  Object.fromEntries(
    Object.entries(headers).filter(([name]) => allowed(name.toLowerCase(), exact, prefixes)),
  );

export const gatewayRequestHeaders = (
  headers: Readonly<Record<string, string>>,
  token: string,
) => ({
  ...pick(headers, ["content-type", "accept", "user-agent"], ["anthropic-", "x-claude-code-"]),
  authorization: `Bearer ${token}`,
  "x-api-key": token,
});

export const vmResponseHeaders = (headers: Readonly<Record<string, string>>) => ({
  ...pick(headers, ["content-type", "retry-after", "x-should-retry", "request-id"], ["anthropic-"]),
  "cache-control": "no-store",
});
