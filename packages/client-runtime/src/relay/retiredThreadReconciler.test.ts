import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId, type ThreadRelayRouting } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, AtomRegistry } from "effect/unstable/reactivity";
import { layer as wakeupsLayer, type ConnectionWakeup } from "../connection/wakeups.ts";
import { layer as tenancyLayer } from "./managedRelayTenancy.ts";
import { remoteHttpClientLayer } from "../rpc/http.ts";
import { managedRelaySessionAtom } from "./managedRelayState.ts";
import { createRetiredThreadReconcilerAtom } from "./retiredThreadReconciler.ts";

const relayUrl = "https://relay.example.test",
  desktop = EnvironmentId.make("desktop");

interface Shell {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly relayRouting?: ThreadRelayRouting;
}

const shell = (id: string, phase: ThreadRelayRouting["phase"], relay = relayUrl): Shell => ({
  environmentId: desktop,
  id: ThreadId.make(id),
  relayRouting: { relayUrl: relay, generation: 2, phase },
});

const signedIn = (accountId: string) => ({
  accountId,
  readClerkToken: () => Effect.succeed("owner-token"),
});

const deleted =
  (...threadIds: string[]) =>
  () =>
    Response.json({
      deletions: threadIds.map((threadId) => ({
        threadId,
        operationId: "relay-operation",
        generation: 3,
        phase: "cleaning",
        errorCode: null,
      })),
    });

const unavailable = () => Response.json({ message: "unavailable" }, { status: 503 });

type Answer = () => Response | Promise<Response>;

function events<T>() {
  const seen: T[] = [];
  const waiting: Array<() => void> = [];
  return {
    seen,
    record: (value: T) => {
      seen.push(value);
      waiting.shift()?.();
    },
    next: () => new Promise<void>((resolve) => waiting.push(resolve)),
  };
}

const harness = Effect.fnUntraced(function* (
  answers: Answer[],
  initial: ReadonlyArray<Shell>,
  failedPurges = 0,
) {
  const lookups = events<ReadonlyArray<string>>(),
    purges = events<string>();
  const fetchFn: typeof fetch = async (url, init) => {
    const request = new Request(url, init);
    expect(new URL(request.url).pathname).toBe("/v1/thread-deletions/lookup");
    expect(request.headers.get("authorization")).toBe("Bearer owner-token");
    const { threadIds } = (await request.json()) as { threadIds: ReadonlyArray<string> };
    const answer = answers.shift();
    lookups.record(threadIds);
    if (!answer) throw new Error("Unexpected lookup");
    return answer();
  };
  const wakeups = yield* Queue.unbounded<ConnectionWakeup>();
  const runtime = Atom.runtime(
    Layer.mergeAll(
      tenancyLayer({ relayUrl }).pipe(Layer.provide(remoteHttpClientLayer(fetchFn))),
      wakeupsLayer({ changes: Stream.fromQueue(wakeups) }),
    ),
  );
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  registry.set(managedRelaySessionAtom, signedIn("owner"));
  yield* AtomRegistry.mount(registry, runtime);
  yield* AtomRegistry.getResult(registry, runtime);
  const shellsAtom = Atom.make<ReadonlyArray<Shell>>(initial);
  let attempts = 0;
  const reconciler = createRetiredThreadReconcilerAtom(runtime, {
    shellsAtom,
    purge: {
      label: "purge",
      run: async (registry, input) => {
        const threadId = input.input.threadId;
        if (++attempts <= failedPurges) {
          purges.record(`failed ${threadId}`);
          return AsyncResult.failure(Cause.fail(new Error("Environment reconnecting")));
        }
        registry.set(
          shellsAtom,
          registry.get(shellsAtom).filter((entry) => entry.id !== threadId),
        );
        purges.record(threadId);
        return AsyncResult.success(undefined);
      },
    },
  });
  return {
    registry,
    lookups,
    purges,
    mount: AtomRegistry.mount(registry, reconciler),
    wake: Queue.offer(wakeups, "application-active"),
    add: (entry: Shell) => registry.set(shellsAtom, [...registry.get(shellsAtom), entry]),
  };
});

describe("retired thread copies", () => {
  it.effect("purges only copies the relay reports deleted, in one lookup, and asks once", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* harness(
          [deleted("deleted"), deleted()],
          [
            shell("deleted", "retired"),
            shell("kept", "retired"),
            shell("here", "active"),
            shell("elsewhere", "retired", "https://other.example.test"),
            { environmentId: desktop, id: ThreadId.make("local") },
          ],
        );
        const purged = h.purges.next();
        yield* h.mount;
        yield* Effect.promise(() => purged);
        expect(h.lookups.seen).toEqual([["deleted", "kept"]]);
        const asked = h.lookups.next();
        h.add(shell("moved-later", "retired"));
        yield* Effect.promise(() => asked);
        expect(h.lookups.seen[1]).toEqual(["moved-later"]);
        expect(h.purges.seen).toEqual(["deleted"]);
      }),
    ),
  );

  it.effect("asks again after a failed lookup once the app is active", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* harness([unavailable, deleted("gone")], [shell("gone", "retired")]);
        const failed = h.lookups.next();
        yield* h.mount;
        yield* Effect.promise(() => failed);
        const purged = h.purges.next();
        yield* h.wake;
        yield* Effect.promise(() => purged);
        expect(h.lookups.seen).toEqual([["gone"], ["gone"]]);
        expect(h.purges.seen).toEqual(["gone"]);
      }),
    ),
  );

  it.effect("retries a local delete that failed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* harness([deleted("gone"), deleted("gone")], [shell("gone", "retired")], 1);
        const failed = h.purges.next();
        yield* h.mount;
        yield* Effect.promise(() => failed);
        const purged = h.purges.next();
        yield* h.wake;
        yield* Effect.promise(() => purged);
        expect(h.purges.seen).toEqual(["failed gone", "gone"]);
        expect(h.lookups.seen).toHaveLength(2);
      }),
    ),
  );

  it.effect("asks again for a new account", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* harness([deleted(), deleted(), deleted()], [shell("kept", "retired")]);
        const first = h.lookups.next();
        yield* h.mount;
        yield* Effect.promise(() => first);
        const moved = h.lookups.next();
        h.add(shell("moved", "retired"));
        yield* Effect.promise(() => moved);
        const again = h.lookups.next();
        h.registry.set(managedRelaySessionAtom, signedIn("other"));
        yield* Effect.promise(() => again);
        expect(h.lookups.seen).toEqual([["kept"], ["moved"], ["kept", "moved"]]);
      }),
    ),
  );

  it.effect("drops an answer that arrives after signing out", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const held = Promise.withResolvers<Response>();
        const h = yield* harness([() => held.promise, deleted()], [shell("gone", "retired")]);
        const pending = h.lookups.next();
        yield* h.mount;
        yield* Effect.promise(() => pending);
        h.registry.set(managedRelaySessionAtom, null);
        held.resolve(deleted("gone")());
        const asked = h.lookups.next();
        h.registry.set(managedRelaySessionAtom, signedIn("owner"));
        yield* Effect.promise(() => asked);
        expect(h.lookups.seen).toEqual([["gone"], ["gone"]]);
        expect(h.purges.seen).toEqual([]);
      }),
    ),
  );
});
