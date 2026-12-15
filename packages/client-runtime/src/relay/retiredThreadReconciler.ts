import type { EnvironmentId, ThreadId, ThreadRelayRouting } from "@t3tools/contracts";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Effect from "effect/Effect";
import { Atom } from "effect/unstable/reactivity";
import { createRuntimeCommand, type AtomCommand } from "../state/runtime.ts";
import { ManagedRelayTenancyClient } from "./managedRelayTenancy.ts";
import { managedRelaySessionAtom, type ManagedRelaySession } from "./managedRelayState.ts";
import { createWakeupAtom } from "./portableThreadPresentation.ts";

interface ThreadCopy {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly relayRouting?: ThreadRelayRouting | undefined;
}

interface RetiredCopy {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly relayUrl: string;
  readonly key: string;
}

const retiredCopies = (shells: ReadonlyArray<ThreadCopy>): ReadonlyArray<RetiredCopy> =>
  shells.flatMap((shell) => {
    const route = shell.relayRouting;
    if (route?.phase !== "retired") return [];
    return [
      {
        environmentId: shell.environmentId,
        threadId: shell.id,
        relayUrl: route.relayUrl,
        key: JSON.stringify([shell.environmentId, shell.id, route.relayUrl, route.generation]),
      },
    ];
  });

const createDeletionLookup = <R, E>(runtime: Atom.AtomRuntime<ManagedRelayTenancyClient | R, E>) =>
  createRuntimeCommand(runtime, {
    label: "retired-thread-deletions",
    execute: (request: {
      readonly session: ManagedRelaySession;
      readonly copies: ReadonlyArray<RetiredCopy>;
    }) =>
      Effect.gen(function* () {
        const relay = yield* ManagedRelayTenancyClient;
        const relayUrl = normalizeSecureRelayUrl(relay.relayUrl);
        const checked = request.copies.filter(
          (copy) => relayUrl !== null && normalizeSecureRelayUrl(copy.relayUrl) === relayUrl,
        );
        const clerkToken = checked.length ? yield* request.session.readClerkToken() : null;
        if (!clerkToken) return { checked: [], deleted: new Set<ThreadId>() };
        const deletions = yield* relay.lookupThreadDeletions({
          clerkToken,
          threadIds: [...new Set(checked.map((copy) => copy.threadId))],
        });
        return { checked, deleted: new Set(deletions.map((deletion) => deletion.threadId)) };
      }),
  });

export function createRetiredThreadReconcilerAtom<R, E>(
  runtime: Atom.AtomRuntime<ManagedRelayTenancyClient | R, E>,
  input: {
    readonly shellsAtom: Atom.Atom<ReadonlyArray<ThreadCopy>>;
    readonly purge: AtomCommand<
      { readonly environmentId: EnvironmentId; readonly input: { readonly threadId: ThreadId } },
      unknown,
      unknown
    >;
  },
) {
  const lookup = createDeletionLookup(runtime);
  const wakeupAtom = createWakeupAtom(runtime);
  const fingerprintAtom = Atom.make((get) =>
    JSON.stringify(
      retiredCopies(get(input.shellsAtom))
        .map((copy) => copy.key)
        .sort(),
    ),
  );

  return Atom.make((get) => {
    const registry = get.registry;
    let active = true,
      running = false,
      again = false,
      session: ManagedRelaySession | null = null,
      settled = new Set<string>();
    const sweep = async () => {
      const current = registry.get(managedRelaySessionAtom);
      if (current !== session) {
        session = current;
        settled = new Set();
      }
      if (!current) return;
      const copies = retiredCopies(registry.get(input.shellsAtom)).filter(
        (copy) => !settled.has(copy.key),
      );
      if (copies.length === 0) return;
      const result = await lookup.run(registry, { session: current, copies });
      if (result._tag === "Failure" || !active || registry.get(managedRelaySessionAtom) !== current)
        return;
      for (const copy of result.value.checked) {
        const finished =
          !result.value.deleted.has(copy.threadId) ||
          (
            await input.purge.run(registry, {
              environmentId: copy.environmentId,
              input: { threadId: copy.threadId },
            })
          )._tag === "Success";
        if (finished) settled.add(copy.key);
      }
    };
    const reconcile = () => {
      if (running) {
        again = true;
        return;
      }
      running = true;
      again = false;
      void sweep().finally(() => {
        running = false;
        if (again && active) reconcile();
      });
    };
    get.subscribe(managedRelaySessionAtom, reconcile);
    get.subscribe(runtime, reconcile);
    get.subscribe(wakeupAtom, (result) => {
      if (result._tag === "Success") reconcile();
    });
    get.mount(wakeupAtom);
    get.mount(fingerprintAtom);
    get.subscribe(fingerprintAtom, reconcile, { immediate: true });
    get.addFinalizer(() => {
      active = false;
    });
  }).pipe(Atom.keepAlive);
}
