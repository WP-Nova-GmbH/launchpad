import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import {
  admin,
  databaseUrl,
  member,
  organizationId,
  sealedToken,
  withDatabase,
} from "./ClaudeVmGateways.test-fixture.ts";

const baseUrl = "https://gateway.example.com/anthropic";
const otherUrl = "https://llm.example.com";
const reason = <A, E extends { readonly reason?: unknown }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

describe.skipIf(!databaseUrl)("Claude VM gateway store (PostgreSQL)", () => {
  it.effect("connects, records tests and disconnects", () =>
    withDatabase((request) =>
      request((store) =>
        Effect.gen(function* () {
          expect(yield* store.read(organizationId)).toMatchObject({
            status: "disconnected",
            epoch: 0,
          });
          expect(yield* store.connect(admin, baseUrl, sealedToken("tok-1234"))).toMatchObject({
            status: "connected",
            errorCode: null,
            baseUrl,
            tokenHint: "1234",
            epoch: 1,
          });
          expect(yield* reason(store.connect(admin, otherUrl, sealedToken("tok-9999")))).toBe(
            "already_connected",
          );
          expect(yield* store.recordTest(admin, 1, "token_rejected")).toMatchObject({
            status: "failing",
            errorCode: "token_rejected",
            epoch: 1,
          });
          expect(yield* store.recordTest(admin, 1, null)).toMatchObject({
            status: "connected",
            errorCode: null,
          });
          expect(yield* store.readForForwarding(organizationId)).toEqual({
            epoch: 1,
            status: "connected",
            errorCode: null,
            baseUrl,
            token: "tok-1234",
          });
          expect(yield* reason(store.disconnect(admin, 0))).toBe("stale");
          expect(yield* store.disconnect(admin, 1)).toEqual({
            status: "disconnected",
            errorCode: null,
            baseUrl: null,
            tokenHint: null,
            checkedAt: null,
            epoch: 2,
          });
          expect(yield* store.readForForwarding(organizationId)).toBeNull();
          for (const action of [
            store.update(admin, 2, otherUrl, null),
            store.recordTest(admin, 2, null),
            store.disconnect(admin, 2),
          ])
            expect(yield* reason(action)).toBe("not_connected");
          expect(yield* store.connect(admin, otherUrl, sealedToken("tok-5678"))).toMatchObject({
            status: "connected",
            epoch: 3,
          });
        }),
      ),
    ),
  );

  it.effect("fences updates by epoch and keeps the token unless one is given", () =>
    withDatabase((request) =>
      request((store) =>
        Effect.gen(function* () {
          yield* store.connect(admin, baseUrl, sealedToken("tok-1234"));
          yield* store.recordTest(admin, 1, "unreachable");
          expect(yield* store.update(admin, 1, otherUrl, null)).toMatchObject({
            status: "connected",
            errorCode: null,
            baseUrl: otherUrl,
            tokenHint: "1234",
            epoch: 2,
          });
          expect(yield* reason(store.update(admin, 1, baseUrl, sealedToken("tok-5678")))).toBe(
            "stale",
          );
          expect(yield* reason(store.recordTest(admin, 1, null))).toBe("stale");
          yield* store.update(admin, 2, otherUrl, sealedToken("tok-5678"));
          expect(yield* store.readForForwarding(organizationId)).toEqual({
            epoch: 3,
            status: "connected",
            errorCode: null,
            baseUrl: otherUrl,
            token: "tok-5678",
          });
        }),
      ),
    ),
  );

  it.effect("refuses a member inside the transaction", () =>
    withDatabase((request) =>
      request((store, sql) =>
        Effect.gen(function* () {
          expect(yield* reason(store.connect(member, baseUrl, sealedToken("tok-1234")))).toBe(
            "access_denied",
          );
          expect(yield* sql`SELECT 1 FROM relay_claude_vm_gateways`).toHaveLength(0);
          yield* store.connect(admin, baseUrl, sealedToken("tok-1234"));
          for (const action of [
            store.update(member, 1, otherUrl, null),
            store.recordTest(member, 1, null),
            store.disconnect(member, 1),
          ])
            expect(yield* reason(action)).toBe("access_denied");
          yield* sql`UPDATE relay_organization_members SET role='member' WHERE user_id=${admin.userId}`;
          expect(yield* reason(store.disconnect(admin, 1))).toBe("access_denied");
          expect(yield* store.read(organizationId)).toMatchObject({
            status: "connected",
            epoch: 1,
          });
        }),
      ),
    ),
  );

  it.effect("ignores health from an older epoch", () =>
    withDatabase((request) =>
      request((store) =>
        Effect.gen(function* () {
          yield* store.connect(admin, baseUrl, sealedToken("tok-1234"));
          yield* store.update(admin, 1, otherUrl, null);
          expect(yield* store.recordHealth(organizationId, 1, "unreachable")).toBe(false);
          expect(yield* store.read(organizationId)).toMatchObject({ status: "connected" });
          expect(yield* store.recordHealth(organizationId, 2, "unreachable")).toBe(true);
          expect(yield* store.read(organizationId)).toMatchObject({
            status: "failing",
            errorCode: "unreachable",
          });
          expect(yield* store.readForForwarding(organizationId)).toMatchObject({
            epoch: 2,
            status: "failing",
            errorCode: "unreachable",
          });
          expect(yield* store.recordHealth(organizationId, 2, null)).toBe(true);
          yield* store.disconnect(admin, 2);
          expect(yield* store.recordHealth(organizationId, 3, null)).toBe(false);
          expect(yield* store.read(organizationId)).toMatchObject({ status: "disconnected" });
        }),
      ),
    ),
  );

  it.effect("rejects forbidden column combinations and cascades with the organization", () =>
    withDatabase((request) =>
      request((store, sql) =>
        Effect.gen(function* () {
          const configured = [baseUrl, "sealed", "1234"] as const;
          const insert = (
            status: string,
            errorCode: string | null,
            [url, sealed, hint]: readonly [string | null, string | null, string | null],
          ) =>
            sql`INSERT INTO relay_claude_vm_gateways(organization_id,status,error_code,base_url,token_sealed,token_hint,updated_at)
              VALUES(${organizationId},${status},${errorCode},${url},${sealed},${hint},'now')`;
          for (const [status, errorCode, columns] of [
            ["paused", null, configured],
            ["connected", null, [null, null, null]],
            ["connected", null, [baseUrl, null, "1234"]],
            ["failing", "unreachable", [null, "sealed", "1234"]],
            ["disconnected", null, configured],
            ["disconnected", null, [null, null, "1234"]],
            ["failing", null, configured],
            ["failing", "teapot", configured],
            ["connected", "unreachable", configured],
          ] as const)
            expect(Exit.isFailure(yield* Effect.exit(insert(status, errorCode, columns)))).toBe(
              true,
            );
          yield* insert("failing", "unreachable", configured);
          yield* sql`DELETE FROM relay_claude_vm_gateways`;
          yield* store.connect(admin, baseUrl, sealedToken("tok-1234"));
          yield* sql`DELETE FROM relay_organizations WHERE organization_id=${organizationId}`;
          expect(yield* sql`SELECT 1 FROM relay_claude_vm_gateways`).toHaveLength(0);
        }),
      ),
    ),
  );
});
