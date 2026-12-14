import * as Effect from "effect/Effect";
import type { VmHarnessStopAdmission } from "../../vmWorkload.ts";

export interface ClaudeIdleSession {
  stopped: boolean;
  readonly turnState: unknown;
  readonly pendingApprovals: { readonly size: number };
  readonly pendingUserInputs: { readonly size: number };
  readonly liveTaskIds: { readonly size: number };
}

export const isClaudeSessionIdle = (session: ClaudeIdleSession) =>
  !session.stopped &&
  session.turnState === undefined &&
  session.pendingApprovals.size === 0 &&
  session.pendingUserInputs.size === 0 &&
  session.liveTaskIds.size === 0;

export const stopIdleClaudeVmSession = <E>(input: {
  readonly session: ClaudeIdleSession | undefined;
  readonly vmWorkloads: boolean;
  readonly admit: VmHarnessStopAdmission;
  readonly recoverOnly: true | undefined;
  readonly stop: Effect.Effect<void, E>;
}) =>
  Effect.gen(function* () {
    const session = input.session;
    if (!session) return input.recoverOnly !== true;
    if (!input.vmWorkloads || input.recoverOnly || !isClaudeSessionIdle(session)) return false;
    const receipt = yield* input.admit(
      Effect.sync(() => {
        if (!isClaudeSessionIdle(session)) return { admitted: false };
        session.stopped = true;
        return { admitted: true };
      }),
    );
    if (!receipt.admitted) return false;
    yield* input.stop;
    return true;
  }).pipe(Effect.uninterruptible);
