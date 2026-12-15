import * as Cause from "effect/Cause";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

export const THREAD_VM_LEASE_PASS_TIMEOUT = "4 minutes";

export const runThreadVmPass = <A, E, R>(
  pass: Effect.Effect<A, E, R>,
  retry: string,
  timeout?: Duration.Input,
): Effect.Effect<void, never, R> =>
  Effect.catchCause(
    timeout === undefined ? Effect.asVoid(pass) : Effect.asVoid(Effect.timeout(pass, timeout)),
    (cause) => (Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.logWarning(retry, cause)),
  );
