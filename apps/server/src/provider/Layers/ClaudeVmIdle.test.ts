import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { VmHarnessStopAdmission } from "../../vmWorkload.ts";
import { type ClaudeIdleSession, stopIdleClaudeVmSession } from "./ClaudeVmIdle.ts";

const idleSession = (): ClaudeIdleSession => ({
  stopped: false,
  turnState: undefined,
  pendingApprovals: new Map(),
  pendingUserInputs: new Map(),
  liveTaskIds: new Set(),
});
const passthrough: VmHarnessStopAdmission = (signal) => signal;

const run = (
  session: ClaudeIdleSession | undefined,
  options: {
    readonly vmWorkloads?: boolean;
    readonly recoverOnly?: true;
    readonly admit?: VmHarnessStopAdmission;
  } = {},
) =>
  Effect.gen(function* () {
    let stops = 0;
    let admissions = 0;
    const stopped = yield* stopIdleClaudeVmSession({
      session,
      vmWorkloads: options.vmWorkloads ?? true,
      recoverOnly: options.recoverOnly,
      admit: (signal) => {
        admissions += 1;
        return (options.admit ?? passthrough)(signal);
      },
      stop: Effect.sync(() => {
        stops += 1;
      }),
    });
    return { stopped, stops, admissions };
  });

it.effect("stops an idle VM session after admission and seals it against new turns", () =>
  Effect.gen(function* () {
    const session = idleSession();
    assert.deepEqual(yield* run(session), { stopped: true, stops: 1, admissions: 1 });
    assert.equal(session.stopped, true);
  }),
);

it.effect("keeps a busy session running without asking for admission", () =>
  Effect.gen(function* () {
    for (const busy of [
      { ...idleSession(), turnState: { turnId: "turn" } },
      { ...idleSession(), pendingApprovals: new Map([["approval", {}]]) },
      { ...idleSession(), pendingUserInputs: new Map([["question", {}]]) },
      { ...idleSession(), liveTaskIds: new Set(["task"]) },
    ]) {
      assert.deepEqual(yield* run(busy), { stopped: false, stops: 0, admissions: 0 });
      assert.equal(busy.stopped, false);
    }
  }),
);

it.effect("refuses a stop when a turn starts while admission waits", () =>
  Effect.gen(function* () {
    const session = idleSession();
    const result = yield* run(session, {
      admit: (signal) =>
        Effect.suspend(() => {
          Object.assign(session, { turnState: { turnId: "late-turn" } });
          return signal;
        }),
    });
    assert.deepEqual(result, { stopped: false, stops: 0, admissions: 1 });
    assert.equal(session.stopped, false);
  }),
);

it.effect("keeps the session when ownership admission declines", () =>
  Effect.gen(function* () {
    const session = idleSession();
    const result = yield* run(session, { admit: () => Effect.succeed({ admitted: false }) });
    assert.deepEqual(result, { stopped: false, stops: 0, admissions: 1 });
    assert.equal(session.stopped, false);
  }),
);

it.effect("leaves local, recovery-only and absent sessions to their existing paths", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* run(idleSession(), { vmWorkloads: false }), {
      stopped: false,
      stops: 0,
      admissions: 0,
    });
    assert.deepEqual(yield* run(idleSession(), { recoverOnly: true }), {
      stopped: false,
      stops: 0,
      admissions: 0,
    });
    assert.equal((yield* run(undefined)).stopped, true);
    assert.equal((yield* run(undefined, { recoverOnly: true })).stopped, false);
  }),
);
