import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  RelayThreadVmRestoreRequest,
  RelayThreadVmBackupRecoveryRequest,
  RelayThreadVmBackupRecoveryCancellation,
  RelayThreadVmResetRequest,
  RelayThreadVmRestoreResponse,
  RelayThreadVmResetResponse,
  RelayThreadVmRequestStatus,
  RelayThreadVmReplacement,
  type RelayThreadVmReset,
  type RelayThreadVmRestore,
  type RelayThreadVmStatus,
} from "@t3tools/contracts/relay";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Schema from "effect/Schema";
import type { ThreadMoveSubmissionStorage } from "./threadMoveSubmission.ts";
const Action = Schema.Union([
  Schema.Struct({ type: Schema.Literal("restore"), payload: RelayThreadVmRestoreRequest }),
  Schema.Struct({
    type: Schema.Literal("restore_backup"),
    payload: RelayThreadVmBackupRecoveryRequest,
  }),
  Schema.Struct({ type: Schema.Literal("reset"), payload: RelayThreadVmResetRequest }),
]);
const Submission = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  action: Action,
});
const LegacyDeletion = Schema.Struct({
  action: Schema.Struct({ type: Schema.Literal("delete") }),
});
const decode = Schema.decodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Union([Submission, LegacyDeletion]))),
);
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Submission)));
const decodeRestore = Schema.decodeUnknownSync(RelayThreadVmRestoreResponse),
  decodeReset = Schema.decodeUnknownSync(RelayThreadVmResetResponse),
  decodeBackupCancellation = Schema.decodeUnknownSync(RelayThreadVmBackupRecoveryCancellation),
  decodeReplacement = Schema.decodeUnknownSync(RelayThreadVmReplacement);
export type ThreadVmActionSubmission = typeof Submission.Type;
const isRequestStatus = Schema.is(RelayThreadVmRequestStatus);
const sameSubmission = Schema.toEquivalence(Submission);

export function matchesVmRequestStatus(
  threadId: ThreadId,
  action: ThreadVmActionSubmission["action"],
  receipt: RelayThreadVmRequestStatus,
) {
  return (
    receipt.threadId === threadId &&
    receipt.type === action.type &&
    receipt.operationId === action.payload.operationId &&
    receipt.allocationId === action.payload.allocationId &&
    receipt.expectedGeneration === action.payload.expectedGeneration
  );
}

function requestOutcome({ action, threadId }: ThreadVmActionSubmission, response: unknown) {
  if (isRequestStatus(response)) {
    if (!matchesVmRequestStatus(threadId, action, response))
      throw new Error("A different VM request was confirmed.");
    if (response.status === "cancelled" || response.status === "superseded") return response.status;
    throw new Error("This VM request is still pending. Check its current status.");
  }
  const reply = action.type === "reset" ? decodeReset(response) : decodeRestore(response);
  if (reply.status === "quota_reached") {
    if (
      reply.replacement?.threadId !== threadId ||
      reply.replacement.requestId !== action.payload.operationId
    )
      throw new Error("This VM replacement request was not kept.");
    return reply.replacement.phase === "cancelled" ? "cancelled" : "pending";
  }
  const receipt = "restore" in reply ? reply.restore : reply.reset;
  if (!matchesVmRequest(threadId, action.payload, receipt))
    throw new Error("A different VM operation was confirmed.");
  if (receipt.phase === "aborted" || receipt.phase === "cancelled") return "cancelled";
  if (receipt.phase === "aborting" || receipt.phase === "cancelling")
    throw new Error("Cancellation is still pending. Check its current status.");
  if (receipt.errorCode !== null)
    throw new Error("Could not confirm the original VM request. Check its current status.");
  return "accepted";
}

export function matchesVmRequest(
  threadId: ThreadId,
  request: ThreadVmActionSubmission["action"]["payload"],
  receipt: RelayThreadVmRestore | RelayThreadVmReset,
) {
  return (
    receipt.threadId === threadId &&
    receipt.operationId === request.operationId &&
    receipt.allocationId === request.allocationId &&
    receipt.generation === request.expectedGeneration + 1
  );
}

export function savedVmRequestSettled(
  { threadId, action }: ThreadVmActionSubmission,
  status: RelayThreadVmStatus | null,
) {
  return (
    status?.threadId === threadId &&
    status.generation > action.payload.expectedGeneration &&
    !status.restore &&
    !status.reset &&
    !status.replacement
  );
}

export interface ThreadVmActionScope {
  readonly accountId: string;
  readonly relayUrl: string;
}
export const vmActionStoragePrefix = "launchpad.thread-vm-actions.v1:";
const keyFor = (scope: ThreadVmActionScope) => {
  const relay = normalizeSecureRelayUrl(scope.relayUrl);
  if (!relay || !scope.accountId)
    throw new Error("Sign in to Launchpad Connect before changing this VM.");
  return `${vmActionStoragePrefix}${JSON.stringify([scope.accountId, relay])}`;
};
/** Retains uncertain lifecycle requests independently of environment discovery and app restarts. */
export function createThreadVmActionJournal(storage: ThreadMoveSubmissionStorage) {
  const listeners = new Set<() => void>();
  const read = async (scope: ThreadVmActionScope) => {
    const raw = await storage.read(keyFor(scope));
    const stored = raw === null ? [] : decode(raw);
    const entries = stored.filter((e): e is ThreadVmActionSubmission => e.action.type !== "delete");
    if (new Set(entries.map((e) => e.threadId)).size !== entries.length)
      throw new Error("Saved VM requests contain duplicate threads.");
    return { entries, legacy: entries.length !== stored.length };
  };
  const list = async (scope: ThreadVmActionScope) => {
    const { entries, legacy } = await read(scope);
    if (!legacy) return entries;
    return storage.withLock(keyFor(scope), async () => {
      const current = await read(scope);
      if (current.legacy) await save(scope, current.entries);
      return current.entries;
    });
  };
  const save = async (
    scope: ThreadVmActionScope,
    entries: ReadonlyArray<ThreadVmActionSubmission>,
  ) => {
    if (entries.length) await storage.write(keyFor(scope), encode(entries));
    else await storage.remove(keyFor(scope));
    for (const listener of listeners) listener();
  };
  const withThreadLock = <T>(
    scope: ThreadVmActionScope,
    threadId: ThreadId,
    run: () => Promise<T>,
  ) => storage.withLock(`${keyFor(scope)}:thread:${threadId}`, run);
  const checkSubmission = async (
    scope: ThreadVmActionScope,
    incoming: ThreadVmActionSubmission,
    retry: boolean,
  ) => {
    const prior = (await list(scope)).find((entry) => entry.threadId === incoming.threadId);
    if (retry && (!prior || !sameSubmission(prior, incoming)))
      throw new Error("The VM request changed. Check its current status before trying again.");
    if (!retry && prior)
      throw new Error(
        "Check whether the last VM request went through before choosing another action.",
      );
  };
  const prepare = (
    scope: ThreadVmActionScope,
    incoming: ThreadVmActionSubmission,
    onlyNew = false,
  ) =>
    storage.withLock(keyFor(scope), async () => {
      const { entries } = await read(scope),
        prior = entries.find((e) => e.threadId === incoming.threadId);
      if (prior) {
        if (onlyNew || prior.action.type !== incoming.action.type)
          throw new Error(
            "Check whether the last VM request went through before choosing another action.",
          );
        return prior;
      }
      await save(scope, [...entries, incoming]);
      return incoming;
    });
  const remove = (scope: ThreadVmActionScope, submitted: ThreadVmActionSubmission) =>
    storage.withLock(keyFor(scope), async () => {
      const { entries } = await read(scope),
        prior = entries.find((e) => e.threadId === submitted.threadId);
      if (!prior || !sameSubmission(prior, submitted))
        throw new Error("The VM request changed while confirming it.");
      await save(
        scope,
        entries.filter((e) => e !== prior),
      );
    });
  const acknowledge = async (
    scope: ThreadVmActionScope,
    submitted: ThreadVmActionSubmission,
    response: unknown,
    cancelling = false,
  ) => {
    const outcome = requestOutcome(submitted, response);
    if (cancelling && outcome !== "cancelled")
      throw new Error("This VM request isn’t cancelled yet.");
    if (outcome === "pending") return false;
    await remove(scope, submitted);
    if (outcome === "superseded")
      throw new Error("Another VM change superseded this request. Check its current status.");
    if (outcome === "cancelled" && !cancelling) throw new Error("This VM request was cancelled.");
    return true;
  };
  const acknowledgeReplacementCancellation = (
    scope: ThreadVmActionScope,
    threadId: ThreadId,
    response: unknown,
  ) =>
    storage.withLock(keyFor(scope), async () => {
      const { entries } = await read(scope),
        prior = entries.find((e) => e.threadId === threadId);
      if (!prior) return;
      const receipt = decodeReplacement(response);
      if (
        receipt.threadId !== threadId ||
        receipt.requestId !== prior.action.payload.operationId ||
        receipt.phase !== "cancelled"
      )
        throw new Error("This VM replacement isn’t cancelled yet.");
      await save(
        scope,
        entries.filter((e) => e.threadId !== threadId),
      );
    });
  const acknowledgeBackupCancellation = (
    scope: ThreadVmActionScope,
    submitted: { threadId: ThreadId; operationId: string },
    response: unknown,
  ) =>
    storage.withLock(keyFor(scope), async () => {
      const { entries } = await read(scope),
        prior = entries.find((entry) => entry.threadId === submitted.threadId),
        receipt = decodeBackupCancellation(response);
      if (
        !prior ||
        prior.action.type !== "restore_backup" ||
        prior.action.payload.operationId !== submitted.operationId ||
        receipt.operationId !== submitted.operationId ||
        receipt.threadId !== submitted.threadId
      )
        throw new Error("This backup recovery request isn’t cancelled yet.");
      await save(
        scope,
        entries.filter((entry) => entry.threadId !== submitted.threadId),
      );
    });
  return {
    list,
    withThreadLock,
    checkSubmission,
    dropUnsent: remove,
    prepare,
    acknowledge,
    acknowledgeReplacementCancellation,
    acknowledgeBackupCancellation,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
