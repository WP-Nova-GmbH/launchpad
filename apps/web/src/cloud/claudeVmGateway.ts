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

const readGateway: Operation = (client, clerkToken) => client.getClaudeVmGateway({ clerkToken });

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
  const [gateway, setGateway] = useState<RelayClaudeVmGateway | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{
    readonly message: string;
    readonly epoch: number;
  } | null>(null);
  const apply = useCallback((next: RelayClaudeVmGateway) => {
    setGateway((previous) => newestClaudeVmGateway(previous, next));
    setReadError(null);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const next = await run(readGateway, false);
      apply(next);
      return next;
    } catch (error) {
      setReadError(failureMessage(error));
      return null;
    } finally {
      setLoading(false);
    }
  }, [run, apply]);
  const mounted = useRef(false);
  const refresh = useCallback(async () => {
    if (mounted.current) await load();
  }, [load]);

  const mutate = useCallback(
    async (epoch: number, operation: Operation) => {
      setBusy(true);
      setActionError(null);
      try {
        apply(await run(operation, true));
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
    [run, apply, load],
  );

  useEffect(() => {
    mounted.current = true;
    void refresh();
    const focus = () => void refresh();
    window.addEventListener("focus", focus);
    return () => {
      mounted.current = false;
      window.removeEventListener("focus", focus);
    };
  }, [refresh]);

  return {
    gateway,
    loading,
    busy,
    readError,
    actionError: actionError && actionError.epoch === gateway?.epoch ? actionError.message : null,
    refresh,
    ...gatewayActions(mutate, gateway?.epoch ?? 0),
  };
}

export type ClaudeVmGatewayState = ReturnType<typeof useClaudeVmGateway>;
