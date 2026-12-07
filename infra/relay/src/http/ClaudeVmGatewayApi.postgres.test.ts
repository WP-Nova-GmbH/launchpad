import { describe, expect, it } from "@effect/vitest";
import type { ClaudeVmGatewayErrorCode } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import { ClaudeGatewayHttp } from "../tenancy/ClaudeGatewayHttp.ts";
import type { ClaudeVmGateways } from "../tenancy/ClaudeVmGateways.ts";
import {
  admin,
  databaseUrl,
  member,
  organizationId,
  testSecrets,
  withDatabase,
} from "../tenancy/ClaudeVmGateways.test-fixture.ts";
import { makeClaudeVmGatewayActions } from "./ClaudeVmGatewayApi.ts";

const baseUrl = "https://gateway.example.com/anthropic";
const token = "sk-secret-token-5678";

const harness = (store: ClaudeVmGateways) => {
  const probes: Array<readonly [string, string]> = [];
  let answer: ClaudeVmGatewayErrorCode | null = null;
  const actions = makeClaudeVmGatewayActions({
    store,
    secrets: testSecrets,
    http: ClaudeGatewayHttp.of({
      probe: (url, value) =>
        Effect.sync(() => {
          probes.push([url, value]);
          return answer;
        }),
    }),
  });
  const answerWith = (next: ClaudeVmGatewayErrorCode | null) => {
    answer = next;
  };
  return { actions, probes, answerWith };
};

const reason = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => (Predicate.hasProperty(error, "reason") ? error.reason : error)),
  );

describe.skipIf(!databaseUrl)("Claude VM gateway actions (PostgreSQL)", () => {
  it.effect("connects only after a passing test and never returns the token", () =>
    withDatabase((request) =>
      request((store, sql) =>
        Effect.gen(function* () {
          const { actions, probes, answerWith } = harness(store);
          expect(
            yield* reason(actions.connect(admin, { baseUrl: "http://gw.example", token })),
          ).toBe("invalid_url");
          expect(probes).toHaveLength(0);
          answerWith("token_rejected");
          expect(yield* reason(actions.connect(admin, { baseUrl, token }))).toBe("token_rejected");
          expect(
            yield* sql`SELECT 1 FROM relay_claude_vm_gateways WHERE token_sealed IS NOT NULL`,
          ).toHaveLength(0);
          answerWith(null);
          const connected = yield* actions.connect(admin, { baseUrl: `${baseUrl}/`, token });
          expect(connected).toMatchObject({
            status: "connected",
            baseUrl,
            tokenHint: "5678",
            epoch: 1,
          });
          expect(probes.at(-1)).toEqual([baseUrl, token]);
          expect(
            yield* sql`SELECT token_sealed AS "tokenSealed" FROM relay_claude_vm_gateways`,
          ).toEqual([{ tokenSealed: `test-sealed:${token}` }]);
          expect(yield* actions.status(organizationId, false)).toMatchObject({ tokenHint: null });
          expect(yield* actions.status(organizationId, true)).toMatchObject({ tokenHint: "5678" });
          for (const response of [connected, yield* actions.status(organizationId, true)])
            expect(JSON.stringify(response)).not.toContain("secret-token");
          expect(yield* reason(actions.connect(admin, { baseUrl, token }))).toBe(
            "already_connected",
          );
          expect(probes).toHaveLength(2);
        }),
      ),
    ),
  );

  it.effect("keeps the working configuration when an update fails its test", () =>
    withDatabase((request) =>
      request((store) =>
        Effect.gen(function* () {
          const { actions, probes, answerWith } = harness(store);
          yield* actions.connect(admin, { baseUrl, token });
          answerWith("unreachable");
          expect(
            yield* reason(
              actions.update(admin, { expectedEpoch: 1, baseUrl: "https://llm.example.com" }),
            ),
          ).toBe("unreachable");
          expect(yield* actions.status(organizationId, true)).toMatchObject({
            status: "connected",
            baseUrl,
            tokenHint: "5678",
            epoch: 1,
          });
          expect(yield* reason(actions.update(admin, { expectedEpoch: 1 }))).toBe(
            "invalid_request",
          );
          answerWith(null);
          expect(
            yield* actions.update(admin, { expectedEpoch: 1, token: "sk-new-9999" }),
          ).toMatchObject({
            baseUrl,
            tokenHint: "9999",
            epoch: 2,
          });
          expect(probes.at(-1)).toEqual([baseUrl, "sk-new-9999"]);
          expect(yield* reason(actions.update(admin, { expectedEpoch: 1, baseUrl }))).toBe("stale");
        }),
      ),
    ),
  );

  it.effect("records a re-test and disconnects on the current epoch", () =>
    withDatabase((request) =>
      request((store) =>
        Effect.gen(function* () {
          const { actions, probes, answerWith } = harness(store);
          yield* actions.connect(admin, { baseUrl, token });
          answerWith("unexpected_response");
          expect(yield* actions.test(admin, 1)).toMatchObject({
            status: "failing",
            errorCode: "unexpected_response",
            epoch: 1,
          });
          expect(probes.at(-1)).toEqual([baseUrl, token]);
          expect(yield* reason(actions.test(admin, 0))).toBe("stale");
          expect(yield* actions.disconnect(admin, 1)).toMatchObject({
            status: "disconnected",
            baseUrl: null,
            epoch: 2,
          });
          expect(yield* reason(actions.test(admin, 2))).toBe("not_connected");
        }),
      ),
    ),
  );

  it.effect("refuses a member in the store even without the HTTP check", () =>
    withDatabase((request) =>
      request((store) =>
        Effect.gen(function* () {
          const { actions } = harness(store);
          expect(yield* reason(actions.connect(member, { baseUrl, token }))).toBe("access_denied");
          yield* actions.connect(admin, { baseUrl, token });
          expect(
            yield* reason(actions.update(member, { expectedEpoch: 1, token: "sk-x-0000" })),
          ).toBe("access_denied");
          expect(yield* reason(actions.test(member, 1))).toBe("access_denied");
          expect(yield* reason(actions.disconnect(member, 1))).toBe("access_denied");
          expect(yield* actions.status(organizationId, true)).toMatchObject({
            tokenHint: "5678",
            epoch: 1,
          });
        }),
      ),
    ),
  );
});
