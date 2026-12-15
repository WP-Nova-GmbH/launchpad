import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { createThreadVmActionController } from "./threadVmActionController.ts";
import {
  createThreadVmActionJournal,
  type ThreadVmActionSubmission,
} from "./threadVmActionSubmission.ts";
import type { ThreadMoveSubmissionStorage } from "./threadMoveSubmission.ts";
import type { ManagedRelaySession } from "./managedRelayState.ts";
const session: ManagedRelaySession = {
  accountId: "owner",
  readClerkToken: () => Effect.succeed("private"),
};
const relayUrl = "https://relay.example.test",
  scope = { accountId: session.accountId, relayUrl };
const request: ThreadVmActionSubmission = {
  environmentId: EnvironmentId.make("old-vm"),
  threadId: ThreadId.make("work"),
  action: {
    type: "restore",
    payload: {
      operationId: "00000000-0000-4000-8000-000000000001",
      allocationId: "00000000-0000-4000-8000-000000000002",
      savedDiskOperationId: "00000000-0000-4000-8000-000000000003",
      expectedGeneration: 4,
    },
  },
};
const response = {
  status: "accepted",
  restore: {
    ...request.action.payload,
    threadId: request.threadId,
    generation: 5,
    phase: "pending",
    errorCode: null,
  },
};
const until = (
  controller: ReturnType<typeof createThreadVmActionController>,
  ready: (state: ReturnType<typeof controller.getSnapshot>) => boolean,
) => {
  if (ready(controller.getSnapshot())) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const unsubscribe = controller.subscribe(() => {
      if (ready(controller.getSnapshot())) {
        unsubscribe();
        resolve();
      }
    });
  });
};
function storage() {
  const data = new Map<string, string>(),
    locks = new Map<string, Promise<unknown>>();
  const store: ThreadMoveSubmissionStorage = {
    read: async (key) => data.get(key) ?? null,
    write: async (key, value) => {
      data.set(key, value);
    },
    remove: async (key) => {
      data.delete(key);
    },
    withLock: (key, action) => {
      const next = (locks.get(key) ?? Promise.resolve()).catch(() => undefined).then(action);
      locks.set(key, next);
      return next;
    },
  };
  return store;
}
describe("account-scoped VM action presentation", () => {
  it("keeps a cancelling restore, then removes only the operation confirmed aborted", async () => {
    const journal = createThreadVmActionJournal(storage());
    await journal.prepare(scope, request);
    const other = { ...request, threadId: ThreadId.make("unrelated") };
    await journal.prepare(scope, other);
    let phase = "aborting";
    const controller = createThreadVmActionController(journal, session, relayUrl, async () => ({
      ...response.restore,
      phase,
    }));
    const dispose = controller.mount();
    await until(controller, (state) => state.ready);
    const cancel = {
      ...request,
      action: { type: "cancel_restore" as const, operationId: request.action.payload.operationId },
    };
    expect(await controller.run(cancel)).toBe(false);
    expect(controller.getSnapshot().entries).toEqual([request, other]);
    phase = "aborted";
    expect(await controller.run(cancel)).toBe(true);
    expect(controller.getSnapshot().entries).toEqual([other]);
    expect(await journal.list(scope)).toEqual([other]);
    dispose();
  });
  it("serializes retries across tabs without locking other threads or resurrecting a cleared ID", async () => {
    const disk = storage();
    const first = createThreadVmActionJournal(disk);
    await first.prepare(scope, request);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const a = createThreadVmActionController(first, session, relayUrl, async (input) => {
      expect((await input.submission!.prepare())()).toBe(true);
      started.resolve();
      await release.promise;
      return response;
    });
    const b = createThreadVmActionController(
      createThreadVmActionJournal(disk),
      session,
      relayUrl,
      async () => {
        throw new Error("Repeated a stale retry");
      },
    );
    const c = createThreadVmActionController(
      createThreadVmActionJournal(disk),
      session,
      relayUrl,
      async () => ({}),
    );
    const stops = [a.mount(), b.mount(), c.mount()];
    await Promise.all([a, b, c].map((controller) => until(controller, (state) => state.ready)));
    const pending = a.run(request, "retry");
    await started.promise;
    const stale = b.run(request, "retry");
    expect(
      await c.run({ ...request, threadId: ThreadId.make("other"), action: { type: "resume" } }),
    ).toBe(true);
    release.resolve();
    expect(await pending).toBe(true);
    expect(await stale).toBe(false);
    expect(b.getSnapshot().entries).toEqual([]);
    expect(b.getSnapshot().error).toMatch(/changed/i);
    expect(await first.list(scope)).toEqual([]);
    for (const stop of stops) stop();
  });
  it("rejects a fresh action while another tab owns an uncertain request", async () => {
    const disk = storage();
    const journal = createThreadVmActionJournal(disk);
    const controller = createThreadVmActionController(
      journal,
      session,
      relayUrl,
      async () => response,
    );
    const stop = controller.mount();
    await until(controller, (state) => state.ready);
    await createThreadVmActionJournal(disk).prepare(scope, request);
    expect(await controller.run(request)).toBe(false);
    expect(controller.getSnapshot().entries).toEqual([request]);
    expect(await journal.list(scope)).toEqual([request]);
    stop();
  });
  it("saves before sending, serializes repeated clicks, and recovers a lost reply", async () => {
    const journal = createThreadVmActionJournal(storage()),
      arrived = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    let calls = 0;
    const controller = createThreadVmActionController(journal, session, relayUrl, async (input) => {
      expect((await input.submission!.prepare())()).toBe(true);
      expect(await journal.list(scope)).toEqual([request]);
      expect(input.accountId).toBe("owner");
      calls++;
      if (calls === 1) {
        arrived.resolve();
        await release.promise;
        throw new Error("Lost response");
      }
      return response;
    });
    const dispose = controller.mount();
    await until(controller, (state) => state.ready);
    const pending = controller.run(request);
    await arrived.promise;
    expect(await controller.run(request)).toBe(false);
    expect(calls).toBe(1);
    release.resolve();
    expect(await pending).toBe(false);
    expect(controller.getSnapshot().error).toBe("Lost response");
    expect(await journal.list(scope)).toEqual([request]);
    expect(await controller.run(request, "retry")).toBe(true);
    expect(await journal.list(scope)).toEqual([]);
    dispose();
  });
  it("sends a delete without saving it", async () => {
    const journal = createThreadVmActionJournal(storage()),
      sent: unknown[] = [];
    const controller = createThreadVmActionController(journal, session, relayUrl, async (input) => {
      expect(await journal.list(scope)).toEqual([]);
      sent.push(input.action);
      return { threadId: request.threadId, operationId: "relay", generation: 4, phase: "stopping" };
    });
    const dispose = controller.mount();
    await until(controller, (state) => state.ready);
    const action = { type: "delete" as const, payload: { confirmWorkspaceLoss: true as const } };
    expect(
      await controller.run({
        environmentId: request.environmentId,
        threadId: request.threadId,
        action,
      }),
    ).toBe(true);
    expect(sent).toEqual([action]);
    expect(await journal.list(scope)).toEqual([]);
    dispose();
  });
  it("does not consume a late acceptance after disposal or Strict Mode remount", async () => {
    const journal = createThreadVmActionJournal(storage()),
      arrived = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const controller = createThreadVmActionController(journal, session, relayUrl, async (input) => {
      expect((await input.submission!.prepare())()).toBe(true);
      arrived.resolve();
      await release.promise;
      return response;
    });
    const dispose = controller.mount();
    await until(controller, (state) => state.ready);
    const pending = controller.run(request);
    await arrived.promise;
    dispose();
    const remount = controller.mount();
    await until(controller, (state) => state.ready);
    release.resolve();
    expect(await pending).toBe(false);
    expect(await journal.list(scope)).toEqual([request]);
    expect(controller.getSnapshot().busy).toBe(false);
    expect(await controller.run(request, "retry")).toBe(true);
    remount();
  });
  it("keeps another account empty and blocks actions when storage cannot be verified", async () => {
    const disk = storage(),
      journal = createThreadVmActionJournal(disk);
    await journal.prepare(scope, request);
    const other = createThreadVmActionController(
      journal,
      { ...session, accountId: "other" },
      relayUrl,
      async () => {
        throw new Error("Must not submit");
      },
    );
    const stop = other.mount();
    await until(other, (state) => state.ready);
    expect(other.getSnapshot().entries).toEqual([]);
    stop();
    const broken = createThreadVmActionController(
      createThreadVmActionJournal({ ...disk, read: async () => "corrupt" }),
      session,
      relayUrl,
      async () => {
        throw new Error("Must not submit");
      },
    );
    const dispose = broken.mount();
    await until(broken, (state) => state.error !== null);
    expect(await broken.run(request)).toBe(false);
    expect(broken.getSnapshot().ready).toBe(false);
    dispose();
  });
});
