import {
  CommandId,
  MessageId,
  ThreadId,
  EnvironmentId,
  ProjectId,
  type ThreadMoveQueueEntry,
  type ThreadPromptQueue,
  type ThreadPromptQueueEntry,
} from "@t3tools/contracts";
import type { RelayPortableThreadPlacement } from "@t3tools/contracts/relay";
import { describe, expect, it } from "vite-plus/test";
import {
  threadLocationNotice,
  threadRunOnStatus,
  threadRunOnTargetAvailability,
} from "./threadRunOn.ts";
import type { ThreadMoveSubmission } from "./threadMoveSubmission.ts";

const move: ThreadMoveQueueEntry = {
  kind: "move",
  messageId: MessageId.make("move"),
  destination: { kind: "vm" },
  revision: 0,
  acceptedSequence: 1,
  createdAt: "2026-10-21T00:00:00.000Z",
  state: "pending",
};
const queue = {
  entries: [move],
  enabled: true,
  pauseReason: null,
} satisfies Pick<ThreadPromptQueue, "entries" | "enabled" | "pauseReason">;
const saved: ThreadMoveSubmission = {
  originEnvironmentId: EnvironmentId.make("source"),
  command: {
    type: "thread.move.enqueue",
    commandId: CommandId.make("command"),
    messageId: move.messageId,
    threadId: ThreadId.make("thread"),
    destination: move.destination,
    position: "last",
    createdAt: move.createdAt,
  },
};

describe("threadRunOnStatus", () => {
  it("uses actual queue order after a move is reordered", () => {
    expect(threadRunOnStatus({ queue, saved: null })?.detail).toContain("Moves next");
    const prompt: ThreadPromptQueueEntry = {
      kind: "prompt",
      messageId: MessageId.make("earlier"),
      text: "First",
      revision: 0,
      acceptedSequence: 0,
      createdAt: move.createdAt,
      state: "pending",
      attachments: [],
      runtimeMode: "full-access",
      interactionMode: "default",
    };
    const later = threadRunOnStatus({ queue: { ...queue, entries: [prompt, move] }, saved: null });
    expect(later?.phase).toBe("queued");
    expect(later?.detail).toBe("Waiting behind earlier queue entries.");
  });

  it.each(["moving", "blocked", "cancelling"] as const)(
    "preserves %s and the server detail",
    (state) => {
      const status = threadRunOnStatus({
        queue: { ...queue, entries: [{ ...move, state, detail: "Exact server reason" }] },
        saved,
      });
      expect(status?.phase).toBe(state);
      expect(status?.detail).toBe("Exact server reason");
    },
  );

  it("keeps paused moves paused without claiming they run next", () => {
    const status = threadRunOnStatus({
      queue: {
        ...queue,
        enabled: false,
        pauseReason: { code: "stopped", detail: "Paused by Vali" },
      },
      saved: null,
    });
    expect(status?.phase).toBe("paused");
    expect(status?.detail).toBe("Paused by Vali");
  });

  it("shows the admitted VM-to-machine move instead of the retired machine's outbound queue", () => {
    const activeMove = {
      operationId: "return-move",
      sourceEnvironmentId: "vm",
      sourceGeneration: 2,
      sourceKind: "vm",
      destinationEnvironmentId: "source",
      destinationProjectId: "original-project",
      destinationKind: "environment",
      phase: "reopening",
      cancellationMode: "legacy",
    } as const;
    const placement = {
      threadId: "thread",
      organizationId: "org",
      repositoryId: "repo",
      ownerUserId: "user",
      environmentId: "vm",
      projectId: "vm-project",
      generation: 2,
      operationId: null,
      activeMove,
    } satisfies RelayPortableThreadPlacement;
    const retiredQueue = {
      ...queue,
      entries: [{ ...move, state: "blocked", detail: "Old move failed" }],
    } satisfies typeof queue;
    const scope = { queueEnvironmentId: "source", queueGeneration: 1, saved };
    expect(threadRunOnStatus({ ...scope, queue: retiredQueue, placement })).toMatchObject({
      phase: "cancelling",
      title: "Reopening source…",
      destination: {
        kind: "environment",
        environmentId: EnvironmentId.make("source"),
        projectId: ProjectId.make("original-project"),
      },
    });
    expect(
      threadRunOnStatus({
        ...scope,
        queue: retiredQueue,
        placement: { ...placement, activeMove: { ...activeMove, phase: "aborted" } },
      }),
    ).toBeNull();
  });

  it("distinguishes unknown replies, accepted awaiting projection and rejected requests", () => {
    expect(threadRunOnStatus({ queue: null, saved })?.phase).toBe("unknown");
    expect(threadRunOnStatus({ queue: null, saved: { ...saved, accepted: true } })?.phase).toBe(
      "accepted",
    );
    expect(
      threadRunOnStatus({ queue: null, saved: { ...saved, rejection: "Host offline" } }),
    ).toMatchObject({ phase: "rejected", detail: "Host offline" });
    expect(threadRunOnStatus({ queue: null, saved: null })).toBeNull();
  });
});

describe("move target connections", () => {
  it("offers connection checks for unconnected, unknown, and failed connections", () => {
    for (const phase of [undefined, "available", "error"] as const)
      expect(threadRunOnTargetAvailability({ phase }).action).toBe("check");
    expect(threadRunOnTargetAvailability({ phase: "connected" }).action).toBe("select");
  });
  it("disables known offline, connecting, unsupported, and denied targets", () => {
    for (const phase of ["offline", "connecting", "reconnecting", "unsupported"] as const)
      expect(threadRunOnTargetAvailability({ phase }).action).toBeNull();
    for (const failureReason of ["authentication", "permission"] as const)
      expect(threadRunOnTargetAvailability({ phase: "error", failureReason })).toEqual({
        action: null,
        detail: "Access required",
      });
  });
});

describe("thread location notice", () => {
  const idle = {
    opening: false,
    checking: false,
    vmNotReady: false,
    moving: false,
    destination: "elsewhere",
    failed: false,
  } as const;

  it("waits for a VM that is still getting ready without a warning or a button", () => {
    for (const opening of [true, false])
      expect(threadLocationNotice({ ...idle, opening, vmNotReady: true })).toMatchObject({
        title: "Opening thread…",
        warning: false,
        action: null,
      });
  });

  it("reads a thread placed on the machine already on screen as loading, not moved", () => {
    expect(threadLocationNotice({ ...idle, destination: "here" })).toMatchObject({
      title: "Opening thread…",
      warning: false,
    });
    expect(threadLocationNotice(idle).title).toBe("Thread location found");
  });

  it("still reports a real failure to open or to find the thread", () => {
    expect(threadLocationNotice({ ...idle, destination: "here", failed: true })).toMatchObject({
      title: "Can’t open thread",
      warning: true,
    });
    expect(threadLocationNotice({ ...idle, destination: null })).toMatchObject({
      title: "Can’t check thread location",
      warning: true,
    });
  });
});
