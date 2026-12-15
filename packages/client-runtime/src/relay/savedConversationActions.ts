import {
  CommandId,
  EnvironmentId,
  type ThreadId,
  type ThreadPromptQueue,
} from "@t3tools/contracts";
import type {
  RelayPortableThreadPlacement,
  RelayThreadCommandReceipt,
  RelayThreadCurrentQueue,
} from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import { squashAtomCommandFailure, type AtomCommandResult } from "../state/runtime.ts";
import { refreshSavedConversation } from "./portableThreadLibrary.ts";
import type {
  createThreadQueueControlJournal,
  ThreadQueueControlScope,
  ThreadQueueControlSubmission,
} from "./threadQueueControlSubmission.ts";

type Command<Input, Output> = (input: Input) => Promise<AtomCommandResult<Output, unknown>>;

export function createSavedConversationQueue(queue: {
  scope: ThreadQueueControlScope;
  journal: ReturnType<typeof createThreadQueueControlJournal>;
  loadQueue: Command<{ threadId: ThreadId; commandId?: CommandId }, RelayThreadCurrentQueue | null>;
  queueReceipt: Command<
    { threadId: ThreadId; commandId: string },
    RelayThreadCommandReceipt | null
  >;
  queueControl: Command<
    { accountId: string; command: ThreadQueueControlSubmission["command"] },
    RelayThreadCommandReceipt
  >;
  refreshCancellation: (signal: AbortSignal) => Promise<unknown>;
  observeCancellation: (queue: ThreadPromptQueue) => unknown;
  setQueueDraft: (draft: ThreadQueueControlSubmission | null) => void;
  setQueueReady: (ready: boolean) => void;
  setBusy: (busy: boolean) => void;
  setError: (error: string | null) => void;
  randomUUID: () => string;
}) {
  const { scope, journal, setBusy, setError, setQueueDraft } = queue;
  const { threadId } = scope;
  const refresh = async (signal: AbortSignal) => {
    if (signal.aborted) return;
    const check = () => {
      if (signal.aborted) throw new Error("The queue check was cancelled.");
    };
    await queue.refreshCancellation(signal);
    check();
    const next = await journal
      .refresh(
        scope,
        async (commandId) => {
          check();
          const result = await queue.loadQueue({ threadId, ...(commandId ? { commandId } : {}) });
          check();
          if (result._tag !== "Success") throw squashAtomCommandFailure(result);
          if (!result.value) throw new Error("Could not read the current queue.");
          if (result.value.threadId !== threadId)
            throw new Error("The queue belongs to another thread.");
          queue.observeCancellation(result.value.queue);
          return result.value;
        },
        async (commandId) => {
          check();
          const result = await queue.queueReceipt({ threadId, commandId });
          check();
          if (result._tag !== "Success") throw squashAtomCommandFailure(result);
          return result.value;
        },
      )
      .catch(async (cause) => {
        // A receipt may be durable even when the subsequent queue read fails.
        const saved = await journal.read(scope);
        if (!signal.aborted) setQueueDraft(saved);
        throw cause;
      });
    if (!signal.aborted) {
      setQueueDraft(next);
      queue.setQueueReady(true);
      if (next?.rejection) setError(next.rejection);
    }
  };
  const load = async (signal: AbortSignal) => {
    if (signal.aborted) return;
    try {
      const draft = await journal.read(scope);
      if (signal.aborted) return;
      setQueueDraft(draft);
      queue.setQueueReady(true);
      setError(draft?.rejection ?? null);
      await refresh(signal);
    } catch (cause) {
      if (!signal.aborted)
        setError(
          cause instanceof Error ? cause.message : "Could not verify the saved queue request.",
        );
    }
  };
  const change = async (
    signal: AbortSignal,
    currentQueue: RelayThreadCurrentQueue | null,
    enabled: boolean,
  ) => {
    if (signal.aborted) return;
    setBusy(true);
    setError(null);
    try {
      const draft = await journal.prepare(scope, currentQueue, () => {
        const current = currentQueue?.queue;
        if (!current) throw new Error("Read the current queue before changing it.");
        const metadata = {
          commandId: CommandId.make(queue.randomUUID()),
          threadId,
          createdAt: DateTime.formatIso(DateTime.nowUnsafe()),
        };
        return enabled
          ? { ...metadata, type: "thread.queue.resume", expectedRevision: current.revision }
          : { ...metadata, type: "thread.queue.pause" };
      });
      if (signal.aborted) return;
      setQueueDraft(draft);
      if (draft.rejection) {
        setError(draft.rejection);
        return;
      }
      if (draft.accepted) {
        await refresh(signal);
        return;
      }
      const result = await queue.queueControl({
        accountId: scope.accountId,
        command: draft.command,
      });
      if (signal.aborted) return;
      if (result._tag !== "Success") throw squashAtomCommandFailure(result);
      const next = await journal.acknowledge(scope, draft.command, result.value);
      if (signal.aborted) return;
      setQueueDraft(next);
      if (next?.rejection) setError(next.rejection);
      else await refresh(signal);
    } catch (cause) {
      if (!signal.aborted)
        setError(
          cause instanceof Error
            ? cause.message
            : "Could not confirm the queue request. Retry uses the same request.",
        );
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };
  const discard = async (signal: AbortSignal) => {
    if (signal.aborted) return;
    setBusy(true);
    try {
      await journal.discardRejected(scope);
      if (!signal.aborted) {
        setQueueDraft(null);
        setError(null);
      }
    } catch (cause) {
      if (!signal.aborted)
        setError(cause instanceof Error ? cause.message : "Could not clear the rejected request.");
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };
  return { load, refresh, change, discard };
}

export function savedConversationPlacementKey(
  placement: RelayPortableThreadPlacement | null | undefined,
) {
  return JSON.stringify([placement?.environmentId, placement?.generation, placement?.operationId]);
}

export async function readSavedConversationPage(page: {
  signal: AbortSignal;
  threadId: ThreadId;
  placementKey: string;
  refresh: boolean;
  loadHistory: Command<{ threadId: ThreadId; more?: boolean; refresh?: boolean }, unknown>;
  refreshPlacement: Command<{ threadId: ThreadId }, RelayPortableThreadPlacement | null>;
  refreshStatus: Command<{ environmentId: EnvironmentId; threadId: ThreadId }, unknown>;
  refreshQueue: (signal: AbortSignal) => Promise<unknown> | undefined;
}) {
  const { threadId, signal, refresh } = page;
  const readHistory = async () => {
    const result = await page.loadHistory({
      threadId,
      ...(refresh ? { refresh: true } : { more: true }),
    });
    if (result._tag !== "Success") throw squashAtomCommandFailure(result);
  };
  if (!refresh) {
    await readHistory();
    return null;
  }
  let scope = page.placementKey;
  const failures = await refreshSavedConversation({
    signal,
    placement: async () => {
      const result = await page.refreshPlacement({ threadId });
      if (result._tag !== "Success") throw squashAtomCommandFailure(result);
      if (result.value) scope = savedConversationPlacementKey(result.value);
      return result.value;
    },
    status: async (current) => {
      const result = await page.refreshStatus({
        environmentId: EnvironmentId.make(current.environmentId),
        threadId,
      });
      if (result._tag !== "Success") throw squashAtomCommandFailure(result);
    },
    queue: async () => page.refreshQueue(signal),
    history: readHistory,
  });
  return { scope, failures };
}
