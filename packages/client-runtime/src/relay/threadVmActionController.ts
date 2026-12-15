import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { ManagedRelaySession } from "./managedRelayState.ts";
import type { ThreadVmControlAction } from "./threadVmControls.ts";
import type {
  createThreadVmActionJournal,
  ThreadVmActionScope,
  ThreadVmActionSubmission,
} from "./threadVmActionSubmission.ts";
export interface ThreadVmSubmissionGate {
  readonly retry: boolean;
  readonly prepare: () => Promise<() => boolean>;
}
export interface ThreadVmActionInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly accountId: string;
  readonly relayUrl: string;
  readonly action: ThreadVmControlAction;
  readonly submission?: ThreadVmSubmissionGate;
}
type Action = Omit<ThreadVmActionInput, "accountId" | "relayUrl" | "submission">;
type Journal = ReturnType<typeof createThreadVmActionJournal>;
type Submit = (input: ThreadVmActionInput) => Promise<unknown>;

async function submitSavedAction(
  journal: Journal,
  scope: ThreadVmActionScope,
  entry: ThreadVmActionSubmission,
  retry: boolean,
  current: () => boolean,
  submit: Submit,
) {
  await journal.checkSubmission(scope, entry, retry);
  if (!current()) return false;
  let written = false,
    sent = false;
  const prepare = async () => {
    if (!current()) throw new Error("Check this thread again before changing its VM.");
    if (retry) await journal.checkSubmission(scope, entry, true);
    else {
      await journal.prepare(scope, entry, true);
      written = true;
    }
    return () => {
      if (!current()) return false;
      sent = true;
      return true;
    };
  };
  try {
    const reply = await submit({ ...entry, ...scope, submission: { retry, prepare } });
    if (!current()) return false;
    await journal.acknowledge(scope, entry, reply);
    return true;
  } finally {
    if (written && !sent) await journal.dropUnsent(scope, entry);
  }
}

async function submitControl(
  journal: Journal,
  scope: ThreadVmActionScope,
  input: Action,
  retry: boolean,
  current: () => boolean,
  submit: Submit,
) {
  const { action, threadId, environmentId } = input;
  if (action.type === "restore" || action.type === "restore_backup" || action.type === "reset")
    return submitSavedAction(
      journal,
      scope,
      { action, threadId, environmentId },
      retry,
      current,
      submit,
    );
  const prior = (await journal.list(scope)).find((entry) => entry.threadId === threadId);
  if (!current()) return false;
  const reply = await submit({ ...input, ...scope });
  if (!current()) return false;
  if (action.type === "cancel_replacement")
    await journal.acknowledgeReplacementCancellation(scope, threadId, reply);
  else if (action.type === "cancel_backup_recovery")
    await journal.acknowledgeBackupCancellation(
      scope,
      { threadId, operationId: action.payload.operationId },
      reply,
    );
  else if (
    prior &&
    (action.type === "cancel_restore" || action.type === "cancel_reset") &&
    action.operationId === prior.action.payload.operationId &&
    (action.type === "cancel_reset") === (prior.action.type === "reset")
  )
    await journal.acknowledge(
      scope,
      prior,
      action.type === "cancel_reset"
        ? { status: "accepted", reset: reply }
        : { status: "accepted", restore: reply },
      true,
    );
  return true;
}

export interface ThreadVmActionState {
  readonly entries: ReadonlyArray<ThreadVmActionSubmission>;
  readonly ready: boolean;
  readonly busy: boolean;
  readonly error: string | null;
}
/** Account-scoped presentation; disposal retains the original persisted request for a later retry. */
export function createThreadVmActionController(
  journal: Journal,
  session: ManagedRelaySession | null,
  relayUrl: string | null,
  submit: Submit,
) {
  let state: ThreadVmActionState = { entries: [], ready: false, busy: false, error: null };
  let epoch = 0,
    active = false,
    readRevision = 0;
  const listeners = new Set<() => void>();
  const update = (next: Partial<ThreadVmActionState>) => {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  };
  const scope = session && relayUrl ? { accountId: session.accountId, relayUrl } : null;
  const refresh = async () => {
    if (!scope || !active) return;
    const version = ++readRevision,
      started = epoch;
    try {
      const entries = await journal.list(scope);
      if (active && started === epoch && version === readRevision) update({ entries, ready: true });
    } catch {
      if (active && started === epoch && version === readRevision)
        update({
          ready: false,
          error:
            "Could not read the last VM request from this device. Fix storage before changing the VM.",
        });
    }
  };
  const run = async (input: Action, mode: "new" | "retry" = "new") => {
    if (!scope || !active || !state.ready || state.busy) return false;
    const started = epoch,
      current = () => active && started === epoch;
    update({ busy: true, error: null });
    try {
      const confirmed = await journal.withThreadLock(scope, input.threadId, () =>
        submitControl(journal, scope, input, mode === "retry", current, submit),
      );
      if (current()) await refresh();
      return current() && confirmed;
    } catch (cause) {
      if (current()) await refresh();
      if (current())
        update({
          error:
            cause instanceof Error
              ? cause.message
              : "Could not confirm this VM request. Retry uses the same request.",
        });
      return false;
    } finally {
      if (current()) update({ busy: false });
    }
  };
  return {
    run,
    refresh,
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    mount: () => {
      active = true;
      epoch++;
      update({ entries: [], ready: false, busy: false, error: null });
      void refresh();
      const unsubscribe = journal.subscribe(() => {
        void refresh();
      });
      return () => {
        active = false;
        epoch++;
        unsubscribe();
      };
    },
  };
}
