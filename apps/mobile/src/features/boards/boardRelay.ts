import { useAtomValue } from "@effect/atom-react";
import { useFocusEffect } from "@react-navigation/native";
import {
  ManagedRelay,
  ManagedRelayTenancy,
  managedRelaySessionAtom,
  readBoardAttention,
  type ManagedRelaySession,
} from "@t3tools/client-runtime/relay";
import {
  createBoardAttentionStore,
  createBoardCardStore,
  createBoardStore,
  type PolledStore,
} from "@t3tools/client-runtime/relay/board";
import type { RelayOrganizationMember, RelayRepositoryId } from "@t3tools/contracts/relay";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { runtime } from "../../lib/runtime";
import { relativeTime } from "../../lib/time";

type Client = ManagedRelayTenancy.ManagedRelayTenancyClient["Service"];

export type BoardCall = <A>(
  operation: (
    client: Client,
    clerkToken: string,
  ) => Effect.Effect<A, ManagedRelay.ManagedRelayClientError>,
) => Promise<A>;

class BoardSignInError extends Error {
  constructor() {
    super("Sign in to Launchpad to see cards that need you.");
  }
}

function sessionCall(session: ManagedRelaySession): BoardCall {
  return async (operation) => {
    const token = await runtime.runPromise(session.readClerkToken());
    if (!token) throw new BoardSignInError();
    const result = await runtime.runPromiseExit(
      ManagedRelayTenancy.ManagedRelayTenancyClient.pipe(
        Effect.flatMap((client) => operation(client, token)),
      ),
    );
    if (Exit.isFailure(result)) throw Cause.squash(result.cause);
    return result.value;
  };
}

export function useBoardSession() {
  const session = useAtomValue(managedRelaySessionAtom);
  const call = useMemo(() => (session ? sessionCall(session) : null), [session]);
  return { session, call };
}

function subscribeAppState(listener: () => void) {
  const subscription = AppState.addEventListener("change", listener);
  return () => subscription.remove();
}

export function useAppActive() {
  return useSyncExternalStore(subscribeAppState, () => AppState.currentState === "active");
}

export function usePolledWhileFocused<A>(store: PolledStore<A> | null, enabled = true) {
  const state = useSyncExternalStore(
    useCallback((listener: () => void) => store?.subscribe(listener) ?? (() => {}), [store]),
    () => store?.getSnapshot() ?? null,
  );
  const active = useAppActive();
  useFocusEffect(
    useCallback(() => {
      if (store && active && enabled) return store.watch();
    }, [store, active, enabled]),
  );
  return state;
}

export function useAttentionStore(session: ManagedRelaySession | null) {
  return useMemo(
    () =>
      session
        ? createBoardAttentionStore((signal) =>
            runtime.runPromise(readBoardAttention(session), { signal }),
          )
        : null,
    [session],
  );
}

export function useCardStores(
  call: BoardCall | null,
  repositoryId: RelayRepositoryId,
  cardId: string,
) {
  return useMemo(
    () =>
      call
        ? {
            board: createBoardStore(() =>
              call((client, clerkToken) => client.readBoard({ clerkToken, repositoryId })),
            ),
            card: createBoardCardStore(() =>
              call((client, clerkToken) =>
                client.readBoardCard({ clerkToken, repositoryId, cardId }),
              ),
            ),
          }
        : null,
    [call, repositoryId, cardId],
  );
}

export function useMemberNames(call: BoardCall | null) {
  const [members, setMembers] = useState<ReadonlyMap<string, RelayOrganizationMember>>(new Map());
  useEffect(() => {
    if (!call) return;
    let current = true;
    call((client, clerkToken) => client.listMembers({ clerkToken })).then(
      (list) => {
        if (current) setMembers(new Map(list.map((member) => [member.userId, member])));
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [call]);
  return useCallback(
    (userId: string) => {
      const identity = members.get(userId)?.identity;
      return identity?.displayName ?? identity?.email ?? "A person";
    },
    [members],
  );
}

export function useMinuteClock() {
  const active = useAppActive();
  const [now, setNow] = useState(Date.now);
  useFocusEffect(
    useCallback(() => {
      if (!active) return;
      setNow(Date.now());
      const timer = setInterval(() => setNow(Date.now()), 60_000);
      return () => clearInterval(timer);
    }, [active]),
  );
  return now;
}

export function sinceLabel(since: string, now: number) {
  const ago = relativeTime(since, now);
  return ago === "<1m" ? "just now" : `${ago} ago`;
}
