import { useAuth } from "@clerk/react";
import type { ManagedRelay } from "@t3tools/client-runtime/relay";
import { ManagedRelayTenancy } from "@t3tools/client-runtime/relay";
import type {
  RelayClaudeVmGateway,
  RelayClaudeVmGatewayConnect,
  RelayClaudeVmGatewayUpdate,
} from "@t3tools/contracts/relay";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { runtime } from "../lib/runtime";
import { useClaudeVmGatewayStatus } from "./managedRelayState";
import { resolveRelayClerkTokenOptions } from "./publicConfig";

type Tenancy = ManagedRelayTenancy.ManagedRelayTenancyClient["Service"];
type Operation = (
  client: Tenancy,
  clerkToken: string,
) => Effect.Effect<RelayClaudeVmGateway, ManagedRelay.ManagedRelayClientError>;
type Account = { readonly userId: string | null | undefined; readonly organizationId: string };

class AccountChangedError extends Schema.TaggedError<AccountChangedError>()(
  "ClaudeVmGatewayAccountChanged",
  {},
) {
  override get message(): string {
    return "Your account or organization changed. Reload and try again.";
  }
}

const failureMessage = (error: unknown) =>
  error instanceof Error && error.message
    ? error.message
    : "Could not reach Launchpad Connect. Try again.";

async function runGatewayOperation(input: {
  readonly clerkToken: string | null;
  readonly expected: Account;
  readonly current: () => boolean;
  readonly mutation: boolean;
  readonly operation: Operation;
}) {
  const { clerkToken, expected, current, mutation, operation } = input;
  if (!clerkToken || !current()) throw new AccountChangedError();
  const exit = await runtime.runPromiseExit(
    ManagedRelayTenancy.ManagedRelayTenancyClient.pipe(
      Effect.flatMap((client) =>
        Effect.gen(function* () {
          if (mutation) {
            const membership = yield* client.getOrganization({ clerkToken });
            if (
              membership.userId !== expected.userId ||
              membership.organization.organizationId !== expected.organizationId ||
              !current()
            )
              return yield* new AccountChangedError();
          }
          return yield* operation(client, clerkToken);
        }),
      ),
      Effect.withTracerEnabled(false),
    ),
  );
  if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
  return exit.value;
}

function useGatewayRunner(organizationId: string) {
  const { getToken, userId } = useAuth();
  const account = useRef<Account>({ userId, organizationId });
  const live = useRef(true);
  useLayoutEffect(() => {
    account.current = { userId, organizationId };
  }, [userId, organizationId]);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  return useCallback(
    async (operation: Operation, mutation: boolean) => {
      const expected = { userId, organizationId };
      const current = () =>
        live.current &&
        account.current.userId === expected.userId &&
        account.current.organizationId === expected.organizationId;
      const clerkToken = await getToken({ ...resolveRelayClerkTokenOptions(), skipCache: true });
      return runGatewayOperation({ clerkToken, expected, current, mutation, operation });
    },
    [getToken, userId, organizationId],
  );
}

export const newestClaudeVmGateway = (
  previous: RelayClaudeVmGateway | null,
  next: RelayClaudeVmGateway,
) =>
  !previous ||
  next.epoch > previous.epoch ||
  (next.epoch === previous.epoch && (next.checkedAt ?? "") >= (previous.checkedAt ?? ""))
    ? next
    : previous;

const gatewayActions = (
  mutate: (epoch: number, operation: Operation) => Promise<boolean>,
  epoch: number,
) => ({
  connect: (payload: RelayClaudeVmGatewayConnect) =>
    mutate(epoch, (client, clerkToken) => client.connectClaudeVmGateway({ clerkToken, payload })),
  update: (payload: Omit<RelayClaudeVmGatewayUpdate, "expectedEpoch">) =>
    mutate(epoch, (client, clerkToken) =>
      client.updateClaudeVmGateway({ clerkToken, payload: { ...payload, expectedEpoch: epoch } }),
    ),
  test: () =>
    mutate(epoch, (client, clerkToken) =>
      client.testClaudeVmGateway({ clerkToken, expectedEpoch: epoch }),
    ),
  disconnect: () =>
    mutate(epoch, (client, clerkToken) =>
      client.disconnectClaudeVmGateway({ clerkToken, expectedEpoch: epoch }),
    ),
});

export function useClaudeVmGateway(organizationId: string) {
  const run = useGatewayRunner(organizationId);
  const status = useClaudeVmGatewayStatus();
  const refreshStatus = status.refresh;
  const [applied, setApplied] = useState<RelayClaudeVmGateway | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<{
    readonly message: string;
    readonly epoch: number;
  } | null>(null);
  const read = status.data?.organizationId === organizationId ? status.data.gateway : null;
  const gateway = read ? newestClaudeVmGateway(applied, read) : applied;

  const load = useCallback(async () => {
    const next = await refreshStatus();
    return next?.organizationId === organizationId ? next.gateway : null;
  }, [refreshStatus, organizationId]);
  const refresh = useCallback(async () => {
    await load();
  }, [load]);

  const mutate = useCallback(
    async (epoch: number, operation: Operation) => {
      setBusy(true);
      setActionError(null);
      try {
        const next = await run(operation, true);
        setApplied((previous) => newestClaudeVmGateway(previous, next));
        void refreshStatus();
        return true;
      } catch (error) {
        const message = failureMessage(error);
        const latest = await load();
        setActionError({ message, epoch: latest?.epoch ?? epoch });
        return false;
      } finally {
        setBusy(false);
      }
    },
    [run, load, refreshStatus],
  );

  useEffect(() => {
    void refreshStatus();
    const focus = () => void refreshStatus();
    window.addEventListener("focus", focus);
    return () => window.removeEventListener("focus", focus);
  }, [refreshStatus]);

  return {
    gateway,
    loading: status.isPending || (!gateway && !status.error),
    busy,
    readError: status.error,
    actionError: actionError && actionError.epoch === gateway?.epoch ? actionError.message : null,
    refresh,
    ...gatewayActions(mutate, gateway?.epoch ?? 0),
  };
}

export type ClaudeVmGatewayState = ReturnType<typeof useClaudeVmGateway>;
