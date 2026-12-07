import type { ClaudeVmGatewayErrorCode } from "@t3tools/contracts/relay";
import { isPrivateNetworkHost } from "@t3tools/shared/hostClassification";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const CLAUDE_GATEWAY_PROBE_MODEL = "claude-haiku-5-5";
export const CLAUDE_GATEWAY_PROBE_BODY_LIMIT_BYTES = 64 * 1024;

const isIpLiteral = (hostname: string) =>
  hostname.startsWith("[") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname);

const isReservedHost = (hostname: string) => {
  const host = hostname.replace(/\.$/, "");
  return isPrivateNetworkHost(host) || host.endsWith(".internal");
};

const parseUrl = (value: string) => {
  try {
    return new URL(value);
  } catch {
    return null;
  }
};

export const parseClaudeGatewayBaseUrl = (input: string): string | null => {
  const value = input.trim();
  if (value.includes("?") || value.includes("#")) return null;
  const url = parseUrl(value);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    isIpLiteral(url.hostname) ||
    isReservedHost(url.hostname)
  )
    return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
};

export const claudeGatewayProbeRequest = (baseUrl: string, token: string) => ({
  url: `${baseUrl}/v1/messages`,
  headers: {
    "anthropic-version": "2023-06-01",
    "content-type": "application/json",
    authorization: `Bearer ${token}`,
    "x-api-key": token,
  },
  body: {
    model: CLAUDE_GATEWAY_PROBE_MODEL,
    max_tokens: 1,
    messages: [{ role: "user", content: "." }],
  },
});

export type ClaudeGatewayProbeOutcome =
  | { readonly kind: "response"; readonly status: number; readonly body: string }
  | { readonly kind: "network" | "timeout" };

const decodeAnthropicBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.String,
      error: Schema.optionalKey(Schema.Struct({ type: Schema.String })),
    }),
  ),
);
const acceptedErrorStatuses = new Set([400, 404, 429, 529]);

export const classifyClaudeGatewayProbe = (
  outcome: ClaudeGatewayProbeOutcome,
): ClaudeVmGatewayErrorCode | null => {
  if (outcome.kind !== "response") return "unreachable";
  const { status } = outcome;
  if (status === 401 || status === 403) return "token_rejected";
  if (status >= 300 && status < 400) return "unreachable";
  const body = Option.getOrNull(decodeAnthropicBody(outcome.body));
  if (status >= 200 && status < 300 && body?.type === "message") return null;
  if (acceptedErrorStatuses.has(status) && body?.type === "error" && body.error) return null;
  return "unexpected_response";
};
