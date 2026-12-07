import * as NodeCrypto from "node:crypto";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import { RELAY_THREAD_VM_PREVIEW_TYP, signRelayJwt } from "@t3tools/shared/relayJwt";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as RelayConfiguration from "../Config.ts";
import {
  CLAUDE_VM_PASS_AUDIENCE,
  CLAUDE_VM_PASS_TYP,
  ClaudeVmPassInvalid,
  signClaudeVmPass,
  verifyClaudeVmPass,
} from "./ClaudeVmPass.ts";

const keyPair = () =>
  NodeCrypto.generateKeyPairSync("ed25519", {
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  });
const relayKeys = keyPair();
const issuer = "https://relay.example.test";

const layer = Layer.mergeAll(
  RelayConfiguration.layer(
    RelayConfiguration.RelayConfiguration.of({
      relayIssuer: `${issuer}/`,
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
);

const claims = {
  organizationId: "org_1",
  environmentId: "env_1",
  credentialId: "cred_1",
  scope: {
    allocationId: "alloc_1",
    threadId: ThreadId.make("thread_1"),
    repositoryId: "repo_1",
    generation: 2,
  },
} as const;
const now = Date.parse("2026-12-07T12:00:00.000Z") / 1000;

const handMade = (input: {
  readonly payload: Record<string, unknown>;
  readonly privateKey?: string;
  readonly typ?: string;
}) =>
  signRelayJwt({
    privateKey: input.privateKey ?? relayKeys.privateKey,
    typ: input.typ ?? CLAUDE_VM_PASS_TYP,
    payload: {
      iss: issuer,
      aud: CLAUDE_VM_PASS_AUDIENCE,
      sub: claims.scope.threadId,
      iat: now,
      exp: now + 600,
      ...claims,
      ...input.payload,
    },
  });

const expectInvalid = (token: string) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(verifyClaudeVmPass(token));
    expect(Exit.isFailure(exit) && exit.cause.toString()).toContain(ClaudeVmPassInvalid.name);
  });

describe("Claude VM gateway pass", () => {
  it.effect("round-trips the binding claims and expires ten minutes after issue", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now * 1000);
      const { pass, expiresAt } = yield* signClaudeVmPass(claims);
      expect(expiresAt).toBe("2026-12-07T12:10:00.000Z");
      expect(yield* verifyClaudeVmPass(pass)).toEqual(claims);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses a pass once it has expired", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now * 1000);
      const { pass } = yield* signClaudeVmPass(claims);
      yield* TestClock.adjust("661 seconds");
      yield* expectInvalid(pass);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses passes that are too old, foreign or incomplete", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now * 1000);
      const other = keyPair();
      const { credentialId: _credentialId, ...withoutCredential } = claims;
      const tokens = [
        yield* handMade({ payload: { iat: now - 700, exp: now + 600 } }),
        yield* handMade({ payload: {}, privateKey: other.privateKey }),
        yield* handMade({ payload: {}, typ: RELAY_THREAD_VM_PREVIEW_TYP }),
        yield* handMade({ payload: { aud: "t3-env:env_1" } }),
        yield* handMade({ payload: { sub: "thread_2" } }),
        yield* handMade({ payload: { exp: undefined } }),
        yield* signRelayJwt({
          privateKey: relayKeys.privateKey,
          typ: CLAUDE_VM_PASS_TYP,
          payload: {
            iss: issuer,
            aud: CLAUDE_VM_PASS_AUDIENCE,
            sub: claims.scope.threadId,
            iat: now,
            exp: now + 600,
            ...withoutCredential,
          },
        }),
      ];
      for (const token of [...tokens, "not-a-jwt"]) yield* expectInvalid(token);
    }).pipe(Effect.provide(layer)),
  );
});
