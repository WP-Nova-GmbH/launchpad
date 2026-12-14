import {
  createBoardCardStore,
  createBoardStore,
  type PolledStore,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { BoardSource } from "@t3tools/contracts/boards";
import type { RelayOrganizationMember } from "@t3tools/contracts/relay";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useWorkflowClient } from "../workflows/workflowState";

export type BoardCall = ReturnType<typeof useWorkflowClient>;

function subscribeVisibility(listener: () => void) {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
}

export function usePolled<A>(store: PolledStore<A>, enabled = true) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const foreground = useSyncExternalStore(
    subscribeVisibility,
    () => document.visibilityState !== "hidden",
    () => false,
  );
  useEffect(() => {
    if (!foreground || !enabled) return;
    const stop = store.watch();
    const onFocus = () => {
      void store.refresh();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      stop();
      window.removeEventListener("focus", onFocus);
    };
  }, [store, foreground, enabled]);
  return state;
}

export function useInFlight() {
  const [running, setRunning] = useState(0);
  const track = (work: () => Promise<unknown> | undefined) => {
    setRunning((count) => count + 1);
    void Promise.resolve(work()).finally(() => setRunning((count) => count - 1));
  };
  return { busy: running > 0, track };
}

export function useBoardStore(scope: WorkflowScope, call: BoardCall) {
  const { repositoryId } = scope;
  return useMemo(
    () =>
      createBoardStore(() =>
        call((client, token) => client.readBoard({ clerkToken: token, repositoryId })),
      ),
    [call, repositoryId],
  );
}

export function useBoardCardStore(scope: WorkflowScope, call: BoardCall, cardId: string) {
  const { repositoryId } = scope;
  return useMemo(
    () =>
      createBoardCardStore(() =>
        call((client, token) => client.readBoardCard({ clerkToken: token, repositoryId, cardId })),
      ),
    [call, repositoryId, cardId],
  );
}

export function useBoardSources(accountId: string | null | undefined) {
  const call = useWorkflowClient({ accountId: accountId ?? "" });
  const [sources, setSources] = useState<{
    readonly accountId: string;
    readonly list: ReadonlyArray<BoardSource>;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    if (!accountId) return null;
    const { sources: list } = await call((client, token) =>
      client.listBoardSources({ clerkToken: token }),
    );
    return { accountId, list };
  }, [accountId, call]);
  const settle = useCallback(
    (loaded: Promise<Awaited<ReturnType<typeof load>>>) =>
      loaded.then(
        (next) => {
          if (next) setSources(next);
          setError(null);
          return next?.list ?? null;
        },
        () => {
          setError("Could not load boards.");
          return null;
        },
      ),
    [],
  );
  const refresh = useCallback(() => settle(load()), [load, settle]);
  useEffect(() => {
    void settle(load());
  }, [load, settle]);
  const list = sources && sources.accountId === accountId ? sources.list : null;
  return { sources: list, error, refresh };
}

export function useOrganizationMembers(call: BoardCall, enabled = true) {
  const [members, setMembers] = useState<ReadonlyMap<string, RelayOrganizationMember>>(new Map());
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    call((client, token) => client.listMembers({ clerkToken: token })).then(
      (list) => {
        if (current) setMembers(new Map(list.map((member) => [member.userId, member])));
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [call, enabled]);
  return members;
}

export const memberName = (
  members: ReadonlyMap<string, RelayOrganizationMember>,
  userId: string,
) => {
  const identity = members.get(userId)?.identity;
  return identity?.displayName ?? identity?.email ?? "A person";
};
