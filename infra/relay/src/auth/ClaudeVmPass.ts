import { TrimmedNonEmptyString } from "@t3tools/contracts";
import { RelayThreadVmCredentialScope } from "@t3tools/contracts/relay";
import { normalizeRelayIssuer, signRelayJwt, verifyRelayJwt } from "@t3tools/shared/relayJwt";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { RelayConfiguration } from "../Config.ts";

export const CLAUDE_VM_PASS_TYP = "launchpad-claude-vm-pass+jwt";
export const CLAUDE_VM_PASS_AUDIENCE = "launchpad-claude-vm-gateway";
export const CLAUDE_VM_PASS_LIFETIME_SECONDS = 600;

export const ClaudeVmPassClaims = Schema.Struct({
  organizationId: TrimmedNonEmptyString,
  environmentId: TrimmedNonEmptyString,
  credentialId: TrimmedNonEmptyString,
  scope: RelayThreadVmCredentialScope,
  jobId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ClaudeVmPassClaims = typeof ClaudeVmPassClaims.Type;

export class ClaudeVmPassInvalid extends Schema.TaggedError<ClaudeVmPassInvalid>()(
  "ClaudeVmPassInvalid",
  {},
) {}

const decodeClaims = Schema.decodeUnknownEffect(ClaudeVmPassClaims);
const nowSeconds = DateTime.now.pipe(Effect.map((now) => Math.floor(now.epochMilliseconds / 1000)));

export const signClaudeVmPass = Effect.fn("relay.claude_vm_pass.sign")(function* (
  claims: ClaudeVmPassClaims,
) {
  const config = yield* RelayConfiguration;
  const issuedAt = yield* nowSeconds;
  const expiresAt = issuedAt + CLAUDE_VM_PASS_LIFETIME_SECONDS;
  const pass = yield* signRelayJwt({
    privateKey: Redacted.value(config.cloudMintPrivateKey),
    typ: CLAUDE_VM_PASS_TYP,
    payload: {
      iss: normalizeRelayIssuer(config.relayIssuer),
      aud: CLAUDE_VM_PASS_AUDIENCE,
      sub: claims.scope.threadId,
      jti: yield* (yield* Crypto.Crypto).randomUUIDv4,
      iat: issuedAt,
      exp: expiresAt,
      organizationId: claims.organizationId,
      environmentId: claims.environmentId,
      credentialId: claims.credentialId,
      scope: claims.scope,
      ...(claims.jobId === undefined ? {} : { jobId: claims.jobId }),
    },
  });
  return { pass, expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAt * 1000)) };
});

export const verifyClaudeVmPass = Effect.fn("relay.claude_vm_pass.verify")(function* (
  token: string,
) {
  const config = yield* RelayConfiguration;
  const invalid = () => new ClaudeVmPassInvalid();
  const payload = yield* verifyRelayJwt({
    publicKey: config.cloudMintPublicKey,
    token,
    typ: CLAUDE_VM_PASS_TYP,
    issuer: normalizeRelayIssuer(config.relayIssuer),
    audience: CLAUDE_VM_PASS_AUDIENCE,
    nowEpochSeconds: yield* nowSeconds,
    maxTokenAge: CLAUDE_VM_PASS_LIFETIME_SECONDS,
  }).pipe(Effect.mapError(invalid));
  if (typeof payload.exp !== "number") return yield* invalid();
  const claims = yield* decodeClaims(payload).pipe(Effect.mapError(invalid));
  if (payload.sub !== claims.scope.threadId) return yield* invalid();
  return claims;
});
