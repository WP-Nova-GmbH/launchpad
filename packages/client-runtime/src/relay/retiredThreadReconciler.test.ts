import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ThreadId, type ThreadRelayRouting } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AsyncResult, Atom, AtomRegistry } from "effect/unstable/reactivity";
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

const deletion = (threadId: string) => ({
  threadId,
  operationId: "relay-operation",
  generation: 3,
  phase: "cleaning",
  errorCode: null,
});

function fakeRelay(answers: Array<(threadIds: ReadonlyArray<string>) => Response>) {
  const lookups: Array<ReadonlyArray<string>> = [];
  const waiting: Array<() => void> = [];
  const fetchFn: typeof fetch = async (url, init) => {
    const request = new Request(url, init);
    expect(new URL(request.url).pathname).toBe("/v1/thread-deletions/lookup");
    expect(request.headers.get("authorization")).toBe("Bearer owner-token");
    const { threadIds } = (await request.json()) as { threadIds: ReadonlyArray<string> };
    lookups.push(threadIds);
    waiting.shift()?.();
    const answer = answers.shift();
    if (!answer) throw new Error("Unexpected lookup");
    return answer(threadIds);
  };
  const nextLookup = () => new Promise<void>((resolve) => waiting.push(resolve));
  return { fetchFn, lookups, nextLookup };
}

function harness(relay: ReturnType<typeof fakeRelay>, initial: ReadonlyArray<Shell>) {
  const registry = AtomRegistry.make();
  registry.set(managedRelaySessionAtom, {
    accountId: "owner",
    readClerkToken: () => Effect.succeed("owner-token"),
  });
  const shellsAtom = Atom.make<ReadonlyArray<Shell>>(initial);
  const purged: string[] = [];
  const waiting: Array<() => void> = [];
  const reconciler = createRetiredThreadReconcilerAtom(
    Atom.runtime(
      tenancyLayer({ relayUrl }).pipe(Layer.provide(remoteHttpClientLayer(relay.fetchFn))),
    ),
    {
      shellsAtom,
      purge: {
        label: "purge",
        run: async (registry, input) => {
          purged.push(input.input.threadId);
          registry.set(
            shellsAtom,
            registry.get(shellsAtom).filter((entry) => entry.id !== input.input.threadId),
          );
          waiting.shift()?.();
          return AsyncResult.success(undefined);
        },
      },
    },
  );
  const nextPurge = () => new Promise<void>((resolve) => waiting.push(resolve));
  const add = (entry: Shell) => registry.set(shellsAtom, [...registry.get(shellsAtom), entry]);
  return { registry, reconciler, purged, nextPurge, add };
}

describe("retired thread copies", () => {
  it("purges only copies the relay reports deleted, in one lookup, and asks once", async () => {
    const relay = fakeRelay([
      () => Response.json({ deletions: [deletion("deleted")] }),
      () => Response.json({ deletions: [] }),
    ]);
    const h = harness(relay, [
      shell("deleted", "retired"),
      shell("kept", "retired"),
      shell("here", "active"),
      shell("elsewhere", "retired", "https://other.example.test"),
      { environmentId: desktop, id: ThreadId.make("local") },
    ]);
    const purge = h.nextPurge();
    const stop = h.registry.mount(h.reconciler);
    await purge;
    expect(relay.lookups).toEqual([["deleted", "kept"]]);
    expect(h.purged).toEqual(["deleted"]);
    const lookup = relay.nextLookup();
    h.add(shell("moved-later", "retired"));
    await lookup;
    expect(relay.lookups[1]).toEqual(["moved-later"]);
    expect(h.purged).toEqual(["deleted"]);
    stop();
    h.registry.dispose();
  });

  it("never purges on a failed lookup and asks again on the next change", async () => {
    const relay = fakeRelay([
      () => Response.json({ message: "unavailable" }, { status: 503 }),
      () => Response.json({ deletions: [] }),
      () => Response.json({ deletions: [deletion("gone")] }),
    ]);
    const h = harness(relay, [shell("kept", "retired")]);
    const failed = relay.nextLookup();
    const stop = h.registry.mount(h.reconciler);
    await failed;
    const retried = relay.nextLookup();
    h.add(shell("here", "active"));
    await retried;
    expect(relay.lookups).toEqual([["kept"], ["kept"]]);
    const purge = h.nextPurge();
    h.add(shell("gone", "retired"));
    await purge;
    expect(relay.lookups[2]).toEqual(["gone"]);
    expect(h.purged).toEqual(["gone"]);
    stop();
    h.registry.dispose();
  });
});
