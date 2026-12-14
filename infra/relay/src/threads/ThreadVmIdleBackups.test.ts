import { describe, expect, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { makeThreadVmActivityStore } from "./ThreadVmActivityStore.ts";
import { makeThreadVmPauseStore } from "./ThreadVmPauseStore.ts";
import { backupCatalogFixture } from "./testUtils/backupCatalog.ts";
import { nativeCheckpointCatalogTestLayer } from "./testUtils/nativeCheckpointCatalog.ts";

const fixture = Effect.fnUntraced(function* () {
  const f = yield* backupCatalogFixture();
  const activity = makeThreadVmActivityStore(f.sql);
  const finish = Effect.fnUntraced(function* (revision: number, result: "idle" | "unknown") {
    expect(
      yield* activity.finishInspection({
        allocationId: f.input.allocationId,
        revision,
        activity: result,
      }),
    ).toBe(true);
  });
  const check = Effect.fnUntraced(function* (result: "idle" | "unknown") {
    yield* finish(yield* activity.beginInspection(f.input.allocationId), result);
  });
  const backUp = Effect.fnUntraced(function* (id: string) {
    yield* f.freeze(id);
    yield* f.complete(id);
    yield* f.source.confirmActivation({ ...f.owner, operationId: id });
  });
  const intervalElapsed = (id: string) =>
    f.sql`UPDATE relay_thread_vm_backups SET verified_at=clock_timestamp()-interval '1 hour'
      WHERE operation_id=${id}`;
  const pauseDue = makeThreadVmPauseStore(f.sql)
    .reserveIdle(f.hostId)
    .pipe(Effect.map((allocationId) => allocationId === f.input.allocationId));
  return { ...f, activity, finish, check, backUp, intervalElapsed, pauseDue };
});

describe.skipIf(!process.env.LAUNCHPAD_VM_TEST_DATABASE_URL)(
  "periodic backups of idle VMs (Postgres)",
  () => {
    layer(nativeCheckpointCatalogTestLayer)((it) => {
      it.effect(
        "an unknown check during a periodic backup keeps the VM due for its idle pause",
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              const f = yield* fixture(),
                id = yield* f.enqueue;
              const revision = yield* f.activity.beginInspection(f.input.allocationId);
              yield* f.freeze(id);
              yield* f.finish(revision, "unknown");
              yield* f.complete(id);
              yield* f.source.confirmActivation({ ...f.owner, operationId: id });
              yield* f.check("idle");
              expect(yield* f.pauseDue).toBe(true);
            }),
          ),
      );
      it.effect("a backup that outlasts the activity freshness window keeps the idle timer", () =>
        Effect.scoped(
          Effect.gen(function* () {
            const f = yield* fixture(),
              id = yield* f.enqueue;
            yield* f.freeze(id);
            yield* f.complete(id);
            yield* f.sql`UPDATE relay_thread_vm_activity SET observed_at=clock_timestamp()-interval '5 minutes'
              WHERE allocation_id=${f.input.allocationId}`;
            yield* f.source.confirmActivation({ ...f.owner, operationId: id });
            yield* f.check("idle");
            expect(yield* f.pauseDue).toBe(true);
          }),
        ),
      );
      it.effect(
        "an unknown check after the backup has released the thread restarts the timer",
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              const f = yield* fixture(),
                id = yield* f.enqueue;
              yield* f.backUp(id);
              yield* f.sql`UPDATE relay_thread_vm_backups SET source_reopened_at=clock_timestamp()-interval '3 minutes'
                WHERE operation_id=${id}`;
              yield* f.check("unknown");
              yield* f.check("idle");
              expect(yield* f.pauseDue).toBe(false);
            }),
          ),
      );
      it.effect("a VM idle since its last backup gets no new periodic backup", () =>
        Effect.scoped(
          Effect.gen(function* () {
            const f = yield* fixture(),
              id = yield* f.enqueue;
            yield* f.backUp(id);
            yield* f.check("idle");
            yield* f.intervalElapsed(id);
            expect(yield* f.backup.enqueueDue(f.hostId)).toBeNull();
          }),
        ),
      );
      it.effect("work after the last backup makes the next periodic backup due", () =>
        Effect.scoped(
          Effect.gen(function* () {
            const f = yield* fixture(),
              id = yield* f.enqueue;
            yield* f.backUp(id);
            yield* f.work;
            yield* f.check("idle");
            yield* f.intervalElapsed(id);
            expect(yield* f.backup.enqueueDue(f.hostId)).toBeTypeOf("string");
          }),
        ),
      );
    });
  },
);
