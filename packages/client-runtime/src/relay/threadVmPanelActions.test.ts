import { describe, expect, it } from "vite-plus/test";
import { AsyncResult } from "effect/unstable/reactivity";
import * as Cause from "effect/Cause";
import { ThreadId } from "@t3tools/contracts";
import type { RelayThreadVmStatus } from "@t3tools/contracts/relay";
import type { AtomCommandResult } from "../state/runtime.ts";
import { runThreadVmPanelAction } from "./threadVmPanelActions.ts";

const status = { threadId: ThreadId.make("vm-thread"), generation: 2 } as RelayThreadVmStatus;

function panel(deleteThread: () => Promise<AtomCommandResult<unknown, unknown>>) {
  const events: string[] = [];
  let revision = 0;
  return {
    events,
    reopen: () => revision++,
    context: {
      status,
      selectedBackup: null,
      busy: false,
      currentDialogRevision: () => revision,
      openConfirmation: () => undefined,
      setError: (error: string | null) => events.push(`error:${error}`),
      setBusy: (busy: boolean) => events.push(`busy:${busy}`),
      setBackup: () => undefined,
      readPreview: () => Promise.reject(new Error("unused")),
      openLink: () => Promise.reject(new Error("unused")),
      readBackup: () => Promise.reject(new Error("unused")),
      randomUUID: () => "unused",
      run: () => {
        events.push("journaled run");
      },
      deleteThread,
      closeConfirmation: () => events.push("closed"),
      refresh: () => undefined,
    },
  };
}

describe("VM panel deletion", () => {
  it("deletes through the shared thread delete and closes the dialog", async () => {
    const p = panel(async () => AsyncResult.success({ phase: "stopping" }));
    await runThreadVmPanelAction("delete", p.context);
    expect(p.events).toEqual(["busy:true", "error:null", "closed", "busy:false"]);
  });

  it("keeps the dialog open with the reason when the delete is not confirmed", async () => {
    const refused = panel(async () =>
      AsyncResult.failure(Cause.fail(new Error("This thread’s VM changed."))),
    );
    await runThreadVmPanelAction("delete", refused.context);
    expect(refused.events).toContain("error:This thread’s VM changed.");
    expect(refused.events).not.toContain("closed");
    const lost = panel(() => Promise.reject(new Error("Lost response")));
    await runThreadVmPanelAction("delete", lost.context);
    expect(lost.events).toContain("error:Couldn’t confirm the delete. Try again.");
  });

  it("keeps a failure that arrives after the dialog was closed", async () => {
    const reply = Promise.withResolvers<AtomCommandResult<unknown, unknown>>();
    const p = panel(() => reply.promise);
    const pending = runThreadVmPanelAction("delete", p.context);
    p.reopen();
    reply.resolve(AsyncResult.failure(Cause.fail(new Error("Too late"))));
    await pending;
    expect(p.events).toEqual(["busy:true", "error:null", "error:Too late", "busy:false"]);
    const lost = panel(() => Promise.reject(new Error("Lost response")));
    const lostPending = runThreadVmPanelAction("delete", lost.context);
    lost.reopen();
    await lostPending;
    expect(lost.events).toContain("error:Couldn’t confirm the delete. Try again.");
  });

  it("does not close a newer dialog when a delete succeeds late", async () => {
    const reply = Promise.withResolvers<AtomCommandResult<unknown, unknown>>();
    const p = panel(() => reply.promise);
    const pending = runThreadVmPanelAction("delete", p.context);
    p.reopen();
    reply.resolve(AsyncResult.success({ phase: "stopping" }));
    await pending;
    expect(p.events).toEqual(["busy:true", "error:null", "busy:false"]);
  });
});
