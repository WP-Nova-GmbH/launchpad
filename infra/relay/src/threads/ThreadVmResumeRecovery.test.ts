import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { ThreadVmComputeError } from "../machines/E2BThreadVmCompute.ts";
import { makeThreadVmLeaseWorker } from "./ThreadVmLeaseWorker.ts";
import { makeThreadVmResumeStore } from "./ThreadVmResumeStore.ts";
import { makeThreadVmResumeWorker } from "./ThreadVmResumeWorker.ts";
import { nativeCheckpointCatalogTestLayer } from "./testUtils/nativeCheckpointCatalog.ts";
import { nativeRestoreSecretBoxTestLayer } from "./testUtils/nativeRestoreCatalog.ts";
import {
  nativeVmFixture,
  readIdleDeadline,
  writeIdleDeadline,
  type NativeVmFixture,
} from "./testUtils/nativeVmCatalog.ts";

const unconfirmed = () =>
  new ThreadVmComputeError({ operation: "inspect", message: "Unconfirmed native state" });
const paused = (f: NativeVmFixture) => ({ ...f.info, state: "paused" as const });
const pauseNatively = (f: NativeVmFixture) =>
  makeThreadVmLeaseWorker(f.sql, () => Effect.fail(unconfirmed()), f.hostId, {
    inspect: () => Effect.succeed(paused(f)),
  }).runOne();
const noReopen = {
  reopenAfterResume: () => Effect.die("An unconfirmed wake cannot open execution"),
};

const unknownWake = Effect.fnUntraced(function* (f: NativeVmFixture) {
  yield* pauseNatively(f);
  yield* makeThreadVmResumeStore(f.sql).request(f.threadId);
  const lostReply = makeThreadVmResumeWorker(
    f.sql,
    {
      inspect: () => Effect.succeed(paused(f)),
      recoverIngress: () =>
        Effect.fail(
          new ThreadVmComputeError({
            operation: "recover ingress",
            message: "Lost native reply",
            connectUncertain: true,
          }),
        ),
    },
    noReopen,
    f.hostId,
  );
  expect(yield* lostReply.runOne()).toBe(true);
  yield* f.sql`UPDATE relay_thread_vm_resumes SET retry_at=clock_timestamp(),
    connect_dispatched_at=connect_dispatched_at-interval '4 minutes'
    WHERE allocation_id=${f.input.allocationId}`;
});
const connectClaim = Effect.fnUntraced(function* (f: NativeVmFixture) {
  const [row] = yield* f.sql<{ connectClaimId: string | null }>`
    SELECT connect_claim_id AS "connectClaimId" FROM relay_thread_vm_resumes
    WHERE allocation_id=${f.input.allocationId}`;
  return row?.connectClaimId ?? null;
});

describe.skipIf(!process.env.LAUNCHPAD_VM_TEST_DATABASE_URL)("thread VM resume recovery", () => {
  it.layer(Layer.mergeAll(nativeCheckpointCatalogTestLayer, nativeRestoreSecretBoxTestLayer))(
    (it) => {
      it.effect("a native timeout pause clears the VM's whole idle deadline", () =>
        Effect.scoped(
          Effect.gen(function* () {
            const f = yield* nativeVmFixture();
            yield* writeIdleDeadline(f.sql, f.input.allocationId);
            yield* pauseNatively(f);
            const [allocation] = yield* f.sql`SELECT state FROM relay_thread_vm_allocations
            WHERE allocation_id=${f.input.allocationId}`;
            expect(allocation?.state).toBe("paused");
            expect(yield* readIdleDeadline(f.sql, f.input.allocationId)).toEqual([
              { pauseDueAt: null, deadlineIdleSince: null },
            ]);
          }),
        ),
      );

      it.effect("an unknown wake is held while it may still be in flight", () =>
        Effect.scoped(
          Effect.gen(function* () {
            const f = yield* nativeVmFixture();
            yield* unknownWake(f);
            yield* f.sql`UPDATE relay_thread_vm_resumes SET connect_dispatched_at=clock_timestamp()-interval '3 minutes'
            WHERE allocation_id=${f.input.allocationId}`;
            const retry = makeThreadVmResumeWorker(
              f.sql,
              {
                inspect: () => Effect.die("A wake in flight is not inspected again"),
                recoverIngress: () => Effect.die("A wake in flight is not sent again"),
              },
              noReopen,
              f.hostId,
            );
            expect(yield* retry.runOne()).toBe(false);
            expect(yield* connectClaim(f)).not.toBeNull();
          }),
        ),
      );

      it.effect("an unknown wake is sent again once E2B shows the exact VM still paused", () =>
        Effect.scoped(
          Effect.gen(function* () {
            const f = yield* nativeVmFixture();
            yield* unknownWake(f);
            let state: "paused" | "running" = "paused";
            let wakes = 0;
            let reopened = 0;
            const retry = makeThreadVmResumeWorker(
              f.sql,
              {
                inspect: () => Effect.sync(() => ({ ...f.info, state })),
                recoverIngress: () =>
                  Effect.sync(() => {
                    wakes++;
                    state = "running";
                    return {
                      sandboxId: f.computeRef,
                      trafficAccessToken: Redacted.make("resumed-private-token"),
                    };
                  }),
              },
              { reopenAfterResume: () => Effect.sync(() => void reopened++) },
              f.hostId,
            );
            expect(yield* retry.runOne()).toBe(true);
            expect({ wakes, reopened }).toEqual({ wakes: 1, reopened: 1 });
            expect((yield* makeThreadVmResumeStore(f.sql).get(f.input.allocationId))?.phase).toBe(
              "completed",
            );
          }),
        ),
      );

      for (const answer of ["another VM", "no answer"] as const)
        it.effect(`an unknown wake stays held when E2B gives ${answer}`, () =>
          Effect.scoped(
            Effect.gen(function* () {
              const f = yield* nativeVmFixture();
              yield* unknownWake(f);
              let wakes = 0;
              const retry = makeThreadVmResumeWorker(
                f.sql,
                {
                  inspect: () =>
                    answer === "another VM"
                      ? Effect.succeed({
                          ...paused(f),
                          metadata: { ...f.info.metadata, "launchpad.allocation_id": "another" },
                        })
                      : Effect.fail(unconfirmed()),
                  recoverIngress: () =>
                    Effect.sync(() => {
                      wakes++;
                      return { sandboxId: f.computeRef };
                    }),
                },
                noReopen,
                f.hostId,
              );
              yield* retry.runOne();
              expect(wakes).toBe(0);
              expect(yield* connectClaim(f)).not.toBeNull();
            }),
          ),
        );
    },
  );
});
