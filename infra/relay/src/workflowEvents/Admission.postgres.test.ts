import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { RelaySecretBox } from "../auth/SecretBox.ts";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import { CurrentTransformer } from "effect/unstable/sql/Statement";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { RelayConfiguration } from "../Config.ts";
import { RelayDb } from "../db.ts";
import * as Store from "../workflowSources/Store.ts";
import * as Sources from "../workflowSources/Sources.ts";
import {
  databaseUrl,
  withDatabase,
  tokenReply,
  identityReply,
  transport,
} from "../workflowSources/test-fixture.ts";
import * as Fence from "./Fence.ts";
import {
  configured,
  webhookConfig,
  seed,
  clock,
  issue,
  revocation,
  receive,
  counts,
  sign,
} from "./test-fixture.ts";
if (!databaseUrl)
  throw new Error(
    "Admission tests require WORKFLOW_SOURCES_TEST_DATABASE_URL pointing to disposable PostgreSQL.",
  );
const testDb = <A, E, R>(effect: Effect.Effect<A, E, R>) => withDatabase(configured(effect));
const gateExchange = Effect.fn(function* (state: string) {
  const entered = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  const callback = Sources.callback(state, "code").pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((req) =>
        req.url.endsWith("/oauth/token")
          ? Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(HttpClientResponse.fromWeb(req, Response.json(tokenReply))),
            )
          : Effect.succeed(HttpClientResponse.fromWeb(req, Response.json(identityReply))),
      ),
    ),
  );
  return { entered, release, callback };
});
describe("verified event admission (PostgreSQL)", () => {
  it.live(
    "records observed team coverage only for the current generation/epoch; admission defaults off",
    () =>
      testDb(
        Effect.gen(function* () {
          yield* seed;
          const sql = (yield* RelayDb).$client;
          yield* sql`UPDATE relay_workflow_connections SET delivery_evidence=NULL`;
          const off = {
            ...webhookConfig,
            linearWorkflowWebhook: {
              ...webhookConfig.linearWorkflowWebhook,
              admissionEnabled: false,
            },
          };
          const start = issue(yield* clock);
          yield* receive(start).pipe(Effect.provideService(RelayConfiguration, off));
          expect(
            (yield* receive({ ...start, webhookTimestamp: start.webhookTimestamp - 3600000 }).pipe(
              Effect.provideService(RelayConfiguration, off),
            )).status,
          ).toBe(200);
          const firstConnection = (yield* Store.connection("connection"))!;
          expect(Fence.evidence(firstConnection, "coverage-1")?.teams.team).toEqual({
            created: true,
            entered: false,
          });
          yield* receive(
            issue(start.webhookTimestamp + 1, {
              action: "update",
              updatedFrom: { stateId: "todo" },
            }),
          ).pipe(Effect.provideService(RelayConfiguration, off));
          const c = (yield* Store.connection("connection"))!;
          expect(Fence.evidence(c, "coverage-1")?.teams).toEqual({
            team: { created: true, entered: true },
          });
          expect(Fence.evidence(c, "coverage-2")).toBeNull();
          expect(Fence.evidence({ ...c, authorization_epoch: 2 }, "coverage-1")).toBeNull();
          expect(
            (yield* Store.repositorySnapshot("repo", "maintainer")).sources[0]?.source.delivery,
          ).toBe("verified");
          expect(yield* counts).toEqual({ occurrences: 2, admissions: 0, jobs: 0 });
        }),
      ),
  );
  it.live("keeps observed team coverage at its limit", () =>
    testDb(
      Effect.gen(function* () {
        yield* seed;
        const sql = (yield* RelayDb).$client;
        const evidence = {
          generation: "coverage-1",
          epoch: 1,
          teams: Object.fromEntries(
            Array.from({ length: 256 }, (_, index) => [
              `observed-team-${index}`,
              { created: true, entered: true },
            ]),
          ),
        };
        yield* sql`UPDATE relay_workflow_connections SET delivery_evidence=${sql.json(evidence)}`;
        expect((yield* receive(issue(yield* clock))).status).toBe(200);
        expect(yield* counts).toEqual({ occurrences: 1, admissions: 0, jobs: 0 });
        expect((yield* Store.connection("connection"))?.delivery_evidence).toEqual(evidence);
      }),
    ),
  );
  it.live("stores issues without recording delivery during a reconnect", () =>
    testDb(
      Effect.gen(function* () {
        yield* seed;
        const sql = (yield* RelayDb).$client;
        const incomplete = {
          generation: "coverage-1",
          epoch: 1,
          teams: { team: { created: false, entered: true } },
        };
        yield* sql`UPDATE relay_workflow_connections SET delivery_evidence=${sql.json(incomplete)}`;
        const pending = yield* Sources.begin("org", "admin", {
          attemptId: "incomplete-coverage",
          expectedVersion: 0,
          connectionId: "connection",
        });
        const gate = yield* gateExchange(
          new URL(pending.authorization!.url).searchParams.get("state")!,
        );
        const callback = yield* gate.callback.pipe(Effect.forkChild);
        yield* Deferred.await(gate.entered);

        expect((yield* receive(issue(yield* clock))).status).toBe(200);
        expect(yield* counts).toEqual({ occurrences: 1, admissions: 0, jobs: 0 });
        expect((yield* Store.connection("connection"))?.delivery_evidence).toEqual(incomplete);

        yield* Deferred.succeed(gate.release, undefined);
        expect(yield* Fiber.join(callback)).toBe("connection");
        expect((yield* Store.connection("connection"))?.delivery_evidence).toBeNull();
      }),
    ),
  );
  it.live(
    "fences first-connection late OAuth callbacks and retains a later authorization through old revocations",
    () =>
      testDb(
        Effect.gen(function* () {
          const sql = (yield* RelayDb).$client;
          const pending = yield* Sources.begin("org", "admin", {
            attemptId: "before-revocation",
            expectedVersion: 0,
            connectionId: null,
          });
          const gate = yield* gateExchange(
            new URL(pending.authorization!.url).searchParams.get("state")!,
          );
          const callback = yield* gate.callback.pipe(Effect.flip, Effect.forkChild);
          yield* Deferred.await(gate.entered);
          const attempt = (yield* Store.attempt("org", "native-app"))!;
          const stamp = Date.parse(attempt.started_at!);
          expect((yield* receive(revocation(stamp))).status).toBe(200);
          expect(
            yield* sql`SELECT facts FROM relay_workflow_occurrences WHERE event_type='revocation'`,
          ).toEqual([{ facts: {} }]);
          yield* Deferred.succeed(gate.release, undefined);
          expect(yield* Fiber.join(callback)).toMatchObject({
            code: "conflict",
          });
          expect(yield* sql`SELECT * FROM relay_workflow_connections`).toHaveLength(0);
          const current = yield* Store.attempt("org", "native-app");
          const later = yield* Sources.begin("org", "admin", {
            attemptId: "later",
            expectedVersion: current!.version,
            connectionId: null,
          });
          const id = yield* Sources.callback(
            new URL(later.authorization!.url).searchParams.get("state")!,
            "code",
          );
          const c = (yield* Store.connection(id))!;
          expect(c.status).toBe("connected");
          expect((yield* receive(revocation(stamp))).status).toBe(200);
          expect((yield* Store.connection(id))?.authorization_epoch).toBe(c.authorization_epoch);
          expect((yield* receive(revocation(stamp - 1))).status).toBe(200);
          expect((yield* Store.connection(id))?.status).toBe("connected");
        }),
      ),
  );
  it.live(
    "revokes only exact app/workspace generations and never revives with a stalled refresh",
    () =>
      testDb(
        Effect.gen(function* () {
          yield* seed;
          const sql = (yield* RelayDb).$client;
          yield* sql`UPDATE relay_workflow_connections SET health='{"code":"healthy","retryAt":null}',payload_sealed=payload_sealed`;
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          // Force refresh via the public credentials boundary; token HTTP deliberately remains in flight.
          const box = yield* RelaySecretBox;
          const sealed = yield* box.seal(
            Store.json({ accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
          );
          yield* sql`UPDATE relay_workflow_connections SET payload_sealed=${sealed}`;
          const http = HttpClient.make((req) =>
            req.url.endsWith("/oauth/token")
              ? Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as(HttpClientResponse.fromWeb(req, Response.json(tokenReply))),
                )
              : Effect.succeed(HttpClientResponse.fromWeb(req, Response.json(identityReply))),
          );
          const refresh = yield* Sources.credentials((yield* Store.connection("connection"))!).pipe(
            Effect.provideService(HttpClient.HttpClient, http),
            Effect.exit,
            Effect.forkChild,
          );
          yield* Deferred.await(entered);
          // Receiver must return while refresh HTTP is still held.
          expect((yield* receive(issue(yield* clock))).status).toBe(200);
          expect((yield* counts).occurrences).toBe(1);
          expect((yield* receive(revocation(yield* clock))).status).toBe(200);
          expect((yield* Store.connection("connection"))?.status).toBe("reconnect_required");
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(refresh);
          expect((yield* Store.connection("connection"))?.payload_sealed).toBeNull();
          expect((yield* counts).occurrences).toBe(2);
        }),
      ),
  );
  it.live(
    "isolates app revocation and issue deliveries from the old signing secret and unrelated workspaces",
    () =>
      testDb(
        Effect.gen(function* () {
          yield* seed;
          const sql = (yield* RelayDb).$client;
          const now = yield* clock;
          for (const legacy of [{ ...revocation(now), oauthClientId: "legacy-app" }, issue(now)]) {
            const signature = yield* sign(Store.json(legacy), "legacy-webhook-test-secret");
            expect((yield* receive(legacy, { "linear-signature": signature })).status).toBe(401);
          }
          const reconnect = yield* Sources.begin("org", "admin", {
            attemptId: "unrelated-workspace",
            expectedVersion: 0,
            connectionId: "connection",
          });
          expect(
            yield* Sources.callback(
              new URL(reconnect.authorization!.url).searchParams.get("state")!,
              "wrong-workspace-code",
            ).pipe(
              Effect.provide(
                transport((req) =>
                  Response.json(
                    req.url.endsWith("/oauth/token")
                      ? tokenReply
                      : {
                          data: {
                            ...identityReply.data,
                            organization: { id: "other-workspace", name: "Unrelated" },
                          },
                        },
                  ),
                ),
              ),
              Effect.flip,
            ),
          ).toMatchObject({ code: "workspace_mismatch" });
          const connection = yield* Store.connection("connection");
          expect((yield* receive(issue(now, { organizationId: "other-workspace" }))).status).toBe(
            200,
          );
          expect(yield* counts).toEqual({ occurrences: 0, jobs: 0, admissions: 0 });
          expect(yield* Store.connection("connection")).toEqual(connection);
          expect(
            (yield* receive({ ...revocation(now), organizationId: "other-workspace" })).status,
          ).toBe(200);
          expect((yield* Store.connection("connection"))?.status).toBe("connected");
          expect((yield* receive(revocation(now))).status).toBe(200);
          expect((yield* Store.connection("connection"))?.status).toBe("reconnect_required");
          expect(
            yield* sql`SELECT grant_id FROM relay_workflow_repository_grants WHERE NOT revoked`,
          ).toHaveLength(1);
          const before = yield* counts;
          expect((yield* receive(issue((yield* clock) + 1))).status).toBe(200);
          expect(yield* counts).toEqual(before);
        }),
      ),
  );
  it.live("rejects intake if relay configuration tries to reassign the bound app", () =>
    testDb(
      Effect.gen(function* () {
        yield* seed;
        const mismatched = {
          ...webhookConfig,
          linearWorkflow: { ...webhookConfig.linearWorkflow!, organizationId: "other-org" },
          linearWorkflowWebhook: {
            ...webhookConfig.linearWorkflowWebhook,
            organizationId: "other-org",
          },
        };
        const payload = revocation(yield* clock);
        expect(
          (yield* receive(payload).pipe(Effect.provideService(RelayConfiguration, mismatched)))
            .status,
        ).toBe(503);
        expect((yield* counts).occurrences).toBe(0);
        expect((yield* Store.connection("connection"))?.status).toBe("connected");
        expect((yield* receive(payload)).status).toBe(200);
        expect((yield* Store.connection("connection"))?.status).toBe("reconnect_required");
      }),
    ),
  );
  it.live(
    "rejects stale or future deliveries and ignores fresh issues without an installed connection",
    () =>
      testDb(
        Effect.gen(function* () {
          const time = yield* clock;
          expect((yield* receive(issue(time - 61000))).status).toBe(401);
          expect((yield* receive(issue(time + 61000))).status).toBe(401);
          expect((yield* receive(issue(time, { createdAt: Store.iso(time + 61000) }))).status).toBe(
            401,
          );
          expect(yield* counts).toEqual({ occurrences: 0, jobs: 0, admissions: 0 });
          expect(
            (yield* receive(issue(time, { action: "remove", data: { id: "issue" } }))).status,
          ).toBe(200);
          expect((yield* counts).occurrences).toBe(0);
          expect((yield* receive(issue(time))).status).toBe(200);
          expect((yield* counts).occurrences).toBe(0);
        }),
      ),
  );
  it.live("persists a boundary emoji and deduplicates it", () =>
    testDb(
      Effect.gen(function* () {
        yield* seed;
        const original = issue(yield* clock);
        const payload = {
          ...original,
          data: { ...original.data, title: "a".repeat(119) + "🚀" },
        };
        expect((yield* receive(payload)).status).toBe(200);
        const sql = (yield* RelayDb).$client;
        const [row] = yield* sql<{
          facts: { title: string };
        }>`SELECT facts FROM relay_workflow_occurrences`;
        expect(row?.facts.title).toBe("a".repeat(119));
        expect((yield* receive({ ...payload, webhookTimestamp: yield* clock })).status).toBe(200);
        expect(yield* counts).toEqual({ occurrences: 1, jobs: 0, admissions: 0 });
      }),
    ),
  );

  it.live.each(["before exchange", "during exchange", "after commit"] as const)(
    "preserves a newer reconnect when an old revocation arrives %s",
    (arrival) =>
      testDb(
        Effect.gen(function* () {
          yield* seed;
          const sql = (yield* RelayDb).$client;
          const pending = yield* Sources.begin("org", "admin", {
            attemptId: "later-reconnect",
            connectionId: "connection",
            expectedVersion: 0,
          });
          expect((yield* Store.attempt("org", "native-app"))?.started_at).toBeNull();
          // The event occurred with consent open. Set the later exchange and activation
          // timestamps explicitly so this ordering never depends on the clock advancing.
          const revokedAt = yield* clock;
          let stamp = revokedAt;
          const gate = yield* gateExchange(
            new URL(pending.authorization!.url).searchParams.get("state")!,
          );
          const callback = gate.callback.pipe(
            Effect.provideService(CurrentTransformer, (statement) =>
              Effect.succeed(
                statement.compile()[0].includes("to_char(clock_timestamp()")
                  ? sql`SELECT ${Store.iso(++stamp)}::text AS stamp`
                  : statement,
              ),
            ),
          );
          let fiber = arrival === "before exchange" ? null : yield* callback.pipe(Effect.forkChild);
          if (fiber) yield* Deferred.await(gate.entered);
          if (arrival === "after commit") {
            yield* Deferred.succeed(gate.release, undefined);
            expect(yield* Fiber.join(fiber!)).toBe("connection");
          }
          expect((yield* receive(revocation(revokedAt))).status).toBe(200);
          if (arrival !== "after commit") {
            expect(yield* Store.connection("connection")).toMatchObject({
              status: "reconnect_required",
              payload_sealed: null,
              delivery_evidence: null,
              authorization_epoch: 2,
            });
            expect((yield* Store.attempt("org", "native-app"))?.expected_epoch).toBe(2);
            fiber ??= yield* callback.pipe(Effect.forkChild);
            yield* Deferred.succeed(gate.release, undefined);
            expect(yield* Fiber.join(fiber)).toBe("connection");
          }
          const connected = (yield* Store.connection("connection"))!;
          expect(connected).toMatchObject({
            status: "connected",
            authorization_epoch: arrival === "after commit" ? 2 : 3,
            authorization_started_at: Store.iso(revokedAt + 1),
            activated_at: Store.iso(revokedAt + 2),
            delivery_evidence: null,
          });
          expect(connected.payload_sealed).not.toBeNull();
          expect((yield* receive(revocation(revokedAt))).status).toBe(200);
          expect((yield* receive(revocation(revokedAt - 1))).status).toBe(200);
          expect(yield* Store.connection("connection")).toEqual(connected);
          expect(
            yield* sql`SELECT grant_id FROM relay_workflow_repository_grants WHERE grant_id='grant' AND NOT revoked`,
          ).toHaveLength(1);
          expect((yield* receive(revocation(revokedAt + 1))).status).toBe(200);
          expect((yield* Store.connection("connection"))?.status).toBe("reconnect_required");
        }),
      ),
  );

  it.live("disconnect still cancels a forwarded reconnect during exchange", () =>
    testDb(
      Effect.gen(function* () {
        yield* seed;
        const pending = yield* Sources.begin("org", "admin", {
          attemptId: "later-disconnect",
          connectionId: "connection",
          expectedVersion: 0,
        });
        const gate = yield* gateExchange(
          new URL(pending.authorization!.url).searchParams.get("state")!,
        );
        const callback = yield* gate.callback.pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(gate.entered);
        const attempt = (yield* Store.attempt("org", "native-app"))!;
        expect((yield* receive(revocation(Date.parse(attempt.started_at!) - 1))).status).toBe(200);
        yield* Sources.disconnect("org", "admin", "connection", 2);
        yield* Deferred.succeed(gate.release, undefined);
        expect(yield* Fiber.join(callback)).toMatchObject({ code: "conflict" });
        expect(yield* Store.connection("connection")).toMatchObject({
          status: "disconnected",
          payload_sealed: null,
        });
      }),
    ),
  );
  it.live.each([0, 1])(
    "blocks reconnect when the revocation occurs %d ms after exchange starts",
    (offset) =>
      testDb(
        Effect.gen(function* () {
          yield* seed;
          const pending = yield* Sources.begin("org", "admin", {
            attemptId: "blocked",
            expectedVersion: 0,
            connectionId: "connection",
          });
          const gate = yield* gateExchange(
            new URL(pending.authorization!.url).searchParams.get("state")!,
          );
          const callback = yield* gate.callback.pipe(Effect.flip, Effect.forkChild);
          yield* Deferred.await(gate.entered);
          const attempt = (yield* Store.attempt("org", "native-app"))!;
          const boundary = Date.parse(attempt.started_at!);
          expect((yield* receive(revocation(boundary + offset))).status).toBe(200);
          expect((yield* Store.attempt("org", "native-app"))?.expected_epoch).toBe(1);
          yield* Deferred.succeed(gate.release, undefined);
          expect(yield* Fiber.join(callback)).toMatchObject({ code: "conflict" });
          expect((yield* Store.connection("connection"))?.payload_sealed).toBeNull();
        }),
      ),
  );

  it.live("does not forward an expired pending reconnect attempt", () =>
    testDb(
      Effect.gen(function* () {
        yield* seed;
        const pending = yield* Sources.begin("org", "admin", {
          attemptId: "expired",
          expectedVersion: 0,
          connectionId: "connection",
        });
        const sql = (yield* RelayDb).$client;
        const stamp = yield* clock;
        const expiredAt = Store.iso(Date.parse(yield* Fence.timestamp) - 1);
        yield* sql`UPDATE relay_workflow_authorizations SET expires_at=${expiredAt}`;
        expect((yield* receive(revocation(stamp))).status).toBe(200);
        expect((yield* Store.attempt("org", "native-app"))?.expected_epoch).toBe(1);
        expect(
          yield* Sources.callback(
            new URL(pending.authorization!.url).searchParams.get("state")!,
            "code",
          ).pipe(Effect.flip),
        ).toMatchObject({ code: "conflict" });
      }),
    ),
  );

  it.live("serializes a concurrent Begin before forwarding the later reconnect", () =>
    testDb(
      Effect.gen(function* () {
        yield* seed;
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const attemptingRevocation = yield* Deferred.make<void>();
        const begin = yield* Sources.begin("org", "admin", {
          attemptId: "concurrent",
          expectedVersion: 0,
          connectionId: "connection",
        }).pipe(
          Effect.provideService(CurrentTransformer, (statement) =>
            Effect.gen(function* () {
              if (statement.compile()[0].includes("SET started_at=NULL")) {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
              }
              return statement;
            }),
          ),
          Effect.forkChild,
        );
        yield* Deferred.await(entered);
        const revokedAt = (yield* clock) - 1;
        const revoking = yield* receive(revocation(revokedAt)).pipe(
          Effect.provideService(CurrentTransformer, (statement) =>
            Effect.gen(function* () {
              const query = statement.compile()[0];
              if (
                query.includes("FROM relay_workflow_authorizations") &&
                query.includes("FOR UPDATE")
              )
                yield* Deferred.succeed(attemptingRevocation, undefined);
              return statement;
            }),
          ),
          Effect.forkChild,
        );
        yield* Deferred.await(attemptingRevocation);
        yield* Deferred.succeed(release, undefined);
        const pending = yield* Fiber.join(begin);
        expect((yield* Fiber.join(revoking)).status).toBe(200);
        expect((yield* Store.attempt("org", "native-app"))?.expected_epoch).toBe(2);
        expect(
          yield* Sources.callback(
            new URL(pending.authorization!.url).searchParams.get("state")!,
            "code",
          ),
        ).toBe("connection");
      }),
    ),
  );

  it.live("keeps unrelated epoch changes and a newer retained cutoff fenced", () =>
    testDb(
      Effect.gen(function* () {
        yield* seed;
        const sql = (yield* RelayDb).$client;
        const pending = yield* Sources.begin("org", "admin", {
          attemptId: "stale-epoch",
          expectedVersion: 0,
          connectionId: "connection",
        });
        // A different authority mutation cannot inherit the exception for provider revocation.
        yield* sql`UPDATE relay_workflow_connections SET authorization_epoch=authorization_epoch+1 WHERE connection_id='connection'`;
        expect((yield* receive(revocation((yield* clock) - 1000))).status).toBe(200);
        expect((yield* Store.attempt("org", "native-app"))?.expected_epoch).toBe(1);
        expect(
          yield* Sources.callback(
            new URL(pending.authorization!.url).searchParams.get("state")!,
            "code",
          ).pipe(Effect.flip),
        ).toMatchObject({ code: "conflict" });
        const owner = yield* Sources.owner("org", "admin");
        const next = yield* Sources.begin("org", "admin", {
          attemptId: "stale-time",
          expectedVersion: owner.version,
          connectionId: "connection",
        });
        const gate = yield* gateExchange(
          new URL(next.authorization!.url).searchParams.get("state")!,
        );
        const callback = yield* gate.callback.pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(gate.entered);
        const nextAttempt = (yield* Store.attempt("org", "native-app"))!;
        const boundary = Date.parse(nextAttempt.started_at!);
        expect((yield* receive(revocation(boundary + 1))).status).toBe(200);
        expect((yield* receive(revocation(boundary - 1))).status).toBe(200);
        yield* Deferred.succeed(gate.release, undefined);
        expect(yield* Fiber.join(callback)).toMatchObject({ code: "conflict" });
      }),
    ),
  );
});
