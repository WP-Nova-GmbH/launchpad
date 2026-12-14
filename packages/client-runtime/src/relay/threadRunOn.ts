import {
  EnvironmentId,
  ProjectId,
  type ThreadMoveDestination,
  type ThreadPromptQueue,
} from "@t3tools/contracts";
import type { RelayPortableThreadPlacement } from "@t3tools/contracts/relay";
import {
  activeThreadMove,
  threadMoveQueuePresentation,
  threadMoveQueueRows,
} from "./threadMoveQueuePresentation.ts";
import type { ThreadMoveSubmission } from "./threadMoveSubmission.ts";

/** Run on sentences shared by web and mobile. Each client decides when one applies. */
export const threadRunOnText = {
  chooseMachine:
    "Choose a machine to move this thread. It runs after the current turn, ahead of waiting prompts.",
  resolveCurrentMove: "Resolve the current move before choosing another machine.",
  signIn: "Sign in to Launchpad Connect to move this thread.",
  archived: "Unarchive this thread before moving it.",
  reconnect: "Reconnect to this thread’s machine before moving it.",
  checkingMachine: "Checking this thread’s machine…",
  syncingQueue: "Syncing this thread’s queue…",
  providerUnsupported: "Thread moves currently require Codex or Claude.",
  updateMachine: "Update Launchpad on this thread’s machine to support queued moves.",
  vmRepositoryUnavailable:
    "The VM’s repository isn’t available yet. Reconnect to its machine and try again.",
  vmRequiresDefaultProvider: "Private VMs run the default Codex or Claude provider.",
  vmAccountPending:
    "Your Codex account choice for the next VM isn’t confirmed yet. Check it under Codex account… before moving.",
  noRelayInBuild: "Launchpad Connect isn’t available in this build of the app.",
  storageUnreadable:
    "Could not read the last move from this device. Fix storage before sending another.",
  checkFailed: "Could not check whether the move went through.",
  sendUnconfirmed:
    "Could not confirm the move was received. Check again, or send it again to the same destination.",
  rejected: "The move was rejected.",
  accountChanged: "Your account changed. Reopen this thread to check the move.",
} as const;

/** Describes the Private VM option wherever a thread can be placed in one. */
export function privateVmOptionDetail(machineLabel: string | undefined, driver?: string) {
  const detail = `Its own VM, with a copy of ${machineLabel ? `${machineLabel}’s` : "this"} checkout`;
  return driver === "claudeAgent"
    ? `${detail}. Runs on your organization’s Claude gateway.`
    : detail;
}

/**
 * The card that follows a thread to where it lives now. Waiting on the VM, or on the
 * machine already on screen, reads as loading: neither needs the user to do anything.
 */
export function threadLocationNotice(input: {
  /** Opening the destination right now. */
  readonly opening: boolean;
  /** Reading the thread's location right now. */
  readonly checking: boolean;
  /** The destination VM is still being created, set up or backed up. */
  readonly vmNotReady: boolean;
  readonly moving: boolean;
  /** Where Launchpad Connect places the thread, relative to the machine on screen. */
  readonly destination: "here" | "elsewhere" | null;
  readonly failed: boolean;
}) {
  if (input.vmNotReady)
    return {
      title: "Opening thread…",
      detail: "The VM is still getting this thread ready. It opens on its own.",
      warning: false,
      action: null,
    } as const;
  if (input.opening)
    return {
      title: "Opening thread…",
      detail: "Connecting to the thread’s current location.",
      warning: input.failed,
      action: "Opening…",
    } as const;
  if (input.checking)
    return {
      title: "Checking thread location…",
      detail: "Waiting for the latest thread status.",
      warning: input.failed,
      action: "Checking…",
    } as const;
  if (input.moving)
    return {
      title: "Thread is moving",
      detail: "Check again when the move finishes.",
      warning: input.failed,
      action: "Check status",
    } as const;
  if (input.destination && input.failed)
    return {
      title: "Can’t open thread",
      detail: "Open this thread’s current location to continue.",
      warning: true,
      action: "Retry",
    } as const;
  if (input.destination === "here")
    return {
      title: "Opening thread…",
      detail: "Loading the thread on this machine.",
      warning: false,
      action: "Check again",
    } as const;
  if (input.destination)
    return {
      title: "Thread location found",
      detail: "Open this thread’s current location to continue.",
      warning: false,
      action: "Open thread",
    } as const;
  return {
    title: "Can’t check thread location",
    detail: "We couldn’t verify where this thread is running.",
    warning: true,
    action: "Retry",
  } as const;
}

/** Relay placement owns an admitted move. Before admission the queue controls order and status. */
export function threadRunOnStatus({
  queue,
  saved,
  placement,
  queueEnvironmentId,
  queueGeneration,
}: {
  queue: Pick<ThreadPromptQueue, "entries" | "enabled" | "pauseReason"> | null | undefined;
  saved: ThreadMoveSubmission | null | undefined;
  placement?: RelayPortableThreadPlacement | null | undefined;
  queueEnvironmentId?: string | undefined;
  queueGeneration?: number | undefined;
}) {
  const { entries } = threadMoveQueueRows({
    entries: queue?.entries,
    placement,
    queueEnvironmentId,
    queueGeneration,
  });
  const active = activeThreadMove(placement);
  if (active) {
    const entry = entries.find(
      (entry) => entry.kind === "move" && entry.operationId === active.operationId,
    );
    const status = threadMoveQueuePresentation({
      placement,
      entry: entry?.kind === "move" ? entry : undefined,
    });
    const destination: ThreadMoveDestination =
      active.destinationKind === "vm"
        ? { kind: "vm" }
        : {
            kind: "environment",
            environmentId: EnvironmentId.make(active.destinationEnvironmentId),
            projectId: ProjectId.make(active.destinationProjectId),
          };
    return {
      source: "relay",
      phase: status?.cancelling ? "cancelling" : "moving",
      title: status?.label ?? "Moving thread…",
      detail: status?.detail,
      warning: status?.tone === "attention" || status?.tone === "danger",
      destination,
    } as const;
  }
  const index = entries.findIndex((entry) => entry.kind === "move");
  const move = entries[index];
  if (move?.kind === "move") {
    const common = {
      source: "queue",
      destination: move.destination,
      messageId: move.messageId,
    } as const;
    if (move.state === "cancelling")
      return {
        ...common,
        phase: "cancelling",
        title: "Cancelling move",
        detail: move.detail ?? "Waiting for cancellation to finish.",
        warning: false,
      } as const;
    if (move.state === "moving")
      return {
        ...common,
        phase: "moving",
        title: "Moving",
        detail: move.detail ?? "The conversation, queued prompts and files are moving together.",
        warning: false,
      } as const;
    if (move.state === "blocked")
      return {
        ...common,
        phase: "blocked",
        title: "Move blocked",
        detail: move.detail ?? "Resolve the blocker in the queue to continue.",
        warning: true,
      } as const;
    if (!queue?.enabled || queue.pauseReason !== null)
      return {
        ...common,
        phase: "paused",
        title: "Queue paused",
        detail:
          move.detail ??
          queue?.pauseReason?.detail ??
          "Resume the queue when you are ready to move.",
        warning: true,
      } as const;
    return {
      ...common,
      phase: "queued",
      title: "Move queued",
      detail:
        move.detail ??
        (index === 0
          ? "Moves next, after any current turn finishes. Reorder it in the queue to move later."
          : "Waiting behind earlier queue entries."),
      warning: false,
    } as const;
  }
  if (
    !saved ||
    (placement &&
      (saved.originEnvironmentId !== placement.environmentId ||
        (saved.sourceGeneration !== undefined && saved.sourceGeneration !== placement.generation)))
  )
    return null;
  const common = {
    source: "saved",
    destination: saved.command.destination,
    messageId: saved.command.messageId,
  } as const;
  if (saved.rejection)
    return {
      ...common,
      phase: "rejected",
      title: "Move rejected",
      detail: saved.rejection,
      warning: true,
    } as const;
  if (saved.accepted)
    return {
      ...common,
      phase: "accepted",
      title: "Move accepted",
      detail: "Waiting for the queue to add the move. Don’t choose another destination yet.",
      warning: false,
    } as const;
  return {
    ...common,
    phase: "unknown",
    title: "Checking move",
    detail: threadRunOnText.sendUnconfirmed,
    warning: true,
  } as const;
}

/** An unconnected machine can be checked; confirmed offline or denied hosts cannot be selected. */
export function threadRunOnTargetAvailability(input: {
  readonly phase: import("../connection/presentation.ts").EnvironmentConnectionPhase | undefined;
  readonly failureReason?:
    | import("../connection/model.ts").ConnectionAttemptError["reason"]
    | null
    | undefined;
}) {
  if (input.failureReason === "permission" || input.failureReason === "authentication")
    return { action: null, detail: "Access required" } as const;
  switch (input.phase) {
    case "connected":
      return { action: "select", detail: null } as const;
    case "connecting":
    case "reconnecting":
      return { action: null, detail: "Connecting…" } as const;
    case "offline":
      return { action: null, detail: "Offline" } as const;
    case "unsupported":
      return {
        action: null,
        detail: "Update Launchpad on this machine before moving a thread",
      } as const;
    case "available":
      return { action: "check", detail: "Not connected · Check connection" } as const;
    default:
      return { action: "check", detail: "Connection unknown · Check connection" } as const;
  }
}
