import * as Schema from "effect/Schema";
import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const ClaudeVmGatewayFailureReason = Schema.Literals([
  "access_denied",
  "invalid_request",
  "invalid_url",
  "already_connected",
  "not_connected",
  "stale",
  "token_required",
  "token_rejected",
  "unreachable",
  "unexpected_response",
]);
export type ClaudeVmGatewayFailureReason = typeof ClaudeVmGatewayFailureReason.Type;

const failureMessages = {
  access_denied: "Only organization admins can change the Claude gateway.",
  invalid_request: "The Claude gateway request is invalid. Reload and try again.",
  invalid_url:
    "Enter an https address with a public host name, and no user name, query or fragment.",
  already_connected: "A Claude gateway is already connected. Reload to see it.",
  not_connected: "No Claude gateway is connected.",
  stale: "Someone else changed the Claude gateway. Reload and try again.",
  token_required: "Enter the token again to move the gateway to a new host.",
  token_rejected: "The gateway rejected this token.",
  unreachable: "The gateway could not be reached over HTTPS. Check the address.",
  unexpected_response:
    "This address does not answer like the Anthropic Messages API. Check the base URL.",
} satisfies Record<ClaudeVmGatewayFailureReason, string>;

export class ClaudeVmGatewayError extends Schema.TaggedError<ClaudeVmGatewayError>()(
  "ClaudeVmGatewayError",
  { reason: ClaudeVmGatewayFailureReason },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return failureMessages[this.reason];
  }
}

export const ClaudeVmGatewayErrorCode = Schema.Literals([
  "token_rejected",
  "unreachable",
  "unexpected_response",
]);
export type ClaudeVmGatewayErrorCode = typeof ClaudeVmGatewayErrorCode.Type;

export const RelayClaudeVmGateway = Schema.Struct({
  status: Schema.Literals(["disconnected", "connected", "failing"]),
  errorCode: Schema.NullOr(ClaudeVmGatewayErrorCode),
  baseUrl: Schema.NullOr(Schema.String),
  tokenHint: Schema.NullOr(Schema.String.check(Schema.isMaxLength(8))),
  checkedAt: Schema.NullOr(IsoDateTime),
  epoch: NonNegativeInt,
});
export type RelayClaudeVmGateway = typeof RelayClaudeVmGateway.Type;

export const CLAUDE_GATEWAY_TOKEN_MIN_LENGTH = 16;

const GatewayBaseUrl = TrimmedNonEmptyString.check(Schema.isMaxLength(2048));
const GatewayToken = TrimmedNonEmptyString.check(
  Schema.isMinLength(CLAUDE_GATEWAY_TOKEN_MIN_LENGTH),
  Schema.isMaxLength(4096),
);

const originOf = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

export const claudeGatewayHostChanged = (savedBaseUrl: string, nextBaseUrl: string) => {
  const saved = originOf(savedBaseUrl);
  return saved === null || saved !== originOf(nextBaseUrl);
};

export const RelayClaudeVmGatewayConnect = Schema.Struct({
  baseUrl: GatewayBaseUrl,
  token: GatewayToken,
});
export type RelayClaudeVmGatewayConnect = typeof RelayClaudeVmGatewayConnect.Type;

export const RelayClaudeVmGatewayUpdate = Schema.Struct({
  expectedEpoch: NonNegativeInt,
  baseUrl: Schema.optionalKey(GatewayBaseUrl),
  token: Schema.optionalKey(GatewayToken),
});
export type RelayClaudeVmGatewayUpdate = typeof RelayClaudeVmGatewayUpdate.Type;

export const RelayClaudeVmGatewayExpectedEpoch = Schema.Struct({
  expectedEpoch: NonNegativeInt,
});
export type RelayClaudeVmGatewayExpectedEpoch = typeof RelayClaudeVmGatewayExpectedEpoch.Type;

export const RelayClaudeVmPass = Schema.Struct({
  pass: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
  expiresAt: IsoDateTime,
});
export type RelayClaudeVmPass = typeof RelayClaudeVmPass.Type;
