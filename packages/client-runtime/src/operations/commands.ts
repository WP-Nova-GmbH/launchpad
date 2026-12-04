import {
  CommandId,
  ORCHESTRATION_WS_METHODS,
  OrchestrationDispatchCommandError,
  type ClientOrchestrationCommand,
  type OrchestrationGetCommandReceiptInput,
  type OrchestrationGetCommandReceiptResult,
  type ThreadPromptVmPlacement,
} from "@t3tools/contracts";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { authorizeIssueTrackerTurn, decideIssueTrackerWrite } from "../relay/issueTrackerTurn.ts";
import {
  type EnvironmentRpcFailure,
  type EnvironmentRpcSuccess,
  EnvironmentRpcUnavailableError,
  currentSession,
  request,
} from "../rpc/client.ts";

import { ThreadCommandRouting, type RelayCommandSubmission } from "./commandRouting.ts";

type CommandType = ClientOrchestrationCommand["type"];
type CommandOf<T extends CommandType> = Extract<ClientOrchestrationCommand, { readonly type: T }>;
type CommandInput<T extends CommandType> = Omit<
  CommandOf<T>,
  "type" | "commandId" | "createdAt"
> & {
  readonly commandId?: CommandId;
} & ("createdAt" extends keyof CommandOf<T>
    ? {
        readonly createdAt?: CommandOf<T>["createdAt"];
      }
    : {});

export type CreateProjectInput = CommandInput<"project.create">;
export type UpdateProjectInput = CommandInput<"project.meta.update">;
export type DeleteProjectInput = CommandInput<"project.delete">;
export type CreateThreadInput = CommandInput<"thread.create">;
export type DeleteThreadInput = CommandInput<"thread.delete">;
export type ArchiveThreadInput = CommandInput<"thread.archive">;
export type UnarchiveThreadInput = CommandInput<"thread.unarchive">;
export type SettleThreadInput = CommandInput<"thread.settle">;
export type UnsettleThreadInput = CommandInput<"thread.unsettle">;
export type SnoozeThreadInput = CommandInput<"thread.snooze">;
export type UnsnoozeThreadInput = CommandInput<"thread.unsnooze">;
export type PinThreadInput = CommandInput<"thread.pin">;
export type UnpinThreadInput = CommandInput<"thread.unpin">;
export type ReorderPinnedThreadInput = CommandInput<"thread.pin.reorder">;
export type SetThreadAutoSettleInput = CommandInput<"thread.auto-settle.set">;
export type ReorderActiveThreadInput = CommandInput<"thread.active.reorder">;
export type UpdateThreadMetadataInput = CommandInput<"thread.meta.update">;
export type LinkThreadPullRequestInput = CommandInput<"thread.pull-request.link">;
export type UnlinkThreadPullRequestInput = CommandInput<"thread.pull-request.unlink">;
export type SetThreadRuntimeModeInput = CommandInput<"thread.runtime-mode.set">;
export type SetThreadInteractionModeInput = CommandInput<"thread.interaction-mode.set">;
export type EnqueueThreadMoveInput = CommandInput<"thread.move.enqueue"> & {
  /** Withdraw an unconfirmed enqueue using the original command and message IDs. */
  readonly withdrawUnadmitted?: true;
};
export type EditThreadMoveInput = CommandInput<"thread.move.edit">;
export type CancelThreadMoveInput = CommandInput<"thread.move.cancel">;
export type ReorderThreadQueueInput = CommandInput<"thread.queue.reorder">;
export type StartThreadTurnInput = CommandInput<"thread.turn.start"> & {
  /** Client-only owner captured when the prompt was submitted, before uploads or queuing. */
  readonly expectedAccountId?: string | null | undefined;
  readonly expectedVmPlacement?: ThreadPromptVmPlacement | undefined;
};
export type EnqueueThreadPromptInput = CommandInput<"thread.prompt.enqueue"> & {
  readonly expectedAccountId?: string | null | undefined;
};
export type EditThreadPromptInput = CommandInput<"thread.prompt.edit">;
export type RemoveThreadPromptInput = CommandInput<"thread.prompt.remove">;
export type SteerThreadPromptInput = CommandInput<"thread.prompt.steer">;
export type PauseThreadQueueInput = CommandInput<"thread.queue.pause">;
export type ResumeThreadQueueInput = CommandInput<"thread.queue.resume">;
export type ResolveThreadQueueInput = CommandInput<"thread.queue.resolve">;
export type RetryThreadPreparationInput = CommandInput<"thread.preparation.retry">;
export type InterruptThreadTurnInput = CommandInput<"thread.turn.interrupt">;
export type RespondToThreadApprovalInput = CommandInput<"thread.approval.respond">;
export type RespondToThreadUserInputInput = CommandInput<"thread.user-input.respond">;
export type DismissThreadUserInputInput = CommandInput<"thread.user-input.dismiss">;
export type RevertThreadCheckpointInput = CommandInput<"thread.checkpoint.revert"> & {
  readonly restoreFiles?: boolean;
};
export type StopThreadSessionInput = CommandInput<"thread.session.stop">;

export type CommandSubmission =
  | EnvironmentRpcSuccess<typeof ORCHESTRATION_WS_METHODS.dispatchCommand>
  | RelayCommandSubmission;

type DispatchTag = typeof ORCHESTRATION_WS_METHODS.dispatchCommand;
type CommandEffect = Effect.Effect<
  CommandSubmission,
  EnvironmentRpcFailure<DispatchTag> | EnvironmentRpcUnavailableError,
  Crypto.Crypto | EnvironmentSupervisor
>;

function commandId(input: { readonly commandId?: CommandId }) {
  return Effect.gen(function* () {
    if (input.commandId !== undefined) {
      return input.commandId;
    }
    const crypto = yield* Crypto.Crypto;
    return yield* crypto.randomUUIDv4.pipe(Effect.orDie, Effect.map(CommandId.make));
  });
}

function timestampedCommandMetadata(input: {
  readonly commandId?: CommandId;
  readonly createdAt?: string;
}) {
  return Effect.all({
    commandId: commandId(input),
    createdAt:
      input.createdAt === undefined
        ? DateTime.now.pipe(Effect.map(DateTime.formatIso))
        : Effect.succeed(input.createdAt),
  });
}

const dispatch = Effect.fn("EnvironmentCommands.dispatch")(function* (
  command: ClientOrchestrationCommand,
) {
  const routing = yield* ThreadCommandRouting;
  if ("threadId" in command && routing) {
    const supervisor = yield* EnvironmentSupervisor;
    if (routing.isPortable(command.threadId, supervisor.target.environmentId, command.type))
      return yield* routing.dispatch(command, supervisor.target.environmentId);
  }
  return yield* request(ORCHESTRATION_WS_METHODS.dispatchCommand, command);
});

const dispatchPrompt = Effect.fnUntraced(function* (
  command: ClientOrchestrationCommand,
  expectedAccountId?: string | null,
) {
  if (command.type === "thread.prompt.enqueue" && command.expectedVmPlacement) {
    const routing = yield* ThreadCommandRouting;
    const supervisor = yield* EnvironmentSupervisor;
    const environmentId = supervisor.target.environmentId;
    const unavailable = () =>
      new EnvironmentRpcUnavailableError({
        environmentId,
        message: "Connect to an updated private VM before sending this prompt.",
      });
    if (!routing || environmentId !== command.expectedVmPlacement.environmentId)
      return yield* unavailable();
    const session = yield* currentSession();
    const { environment } = yield* session.initialConfig.pipe(Effect.mapError(unavailable));
    if (
      environment.capabilities.privateVmPromptPlacement !== true ||
      environment.threadVm?.threadId !== command.threadId
    )
      return yield* unavailable();
    const authorized = yield* authorizeIssueTrackerTurn(command, expectedAccountId);
    return yield* routing.dispatch(authorized, environmentId);
  }
  return yield* dispatch(yield* authorizeIssueTrackerTurn(command, expectedAccountId));
});

export const createProject: (input: CreateProjectInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.createProject",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({
    ...input,
    type: "project.create",
    commandId: metadata.commandId,
    createdAt: metadata.createdAt,
  });
});

export const updateProject: (input: UpdateProjectInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.updateProject",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "project.meta.update",
    commandId: yield* commandId(input),
  });
});

export const deleteProject: (input: DeleteProjectInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.deleteProject",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "project.delete",
    commandId: yield* commandId(input),
  });
});

export const createThread: (input: CreateThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.createThread",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({
    ...input,
    type: "thread.create",
    commandId: metadata.commandId,
    createdAt: metadata.createdAt,
  });
});

export const deleteThread: (input: DeleteThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.deleteThread",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.delete",
    commandId: yield* commandId(input),
  });
});

export const archiveThread: (input: ArchiveThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.archiveThread",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.archive",
    commandId: yield* commandId(input),
  });
});

export const unarchiveThread: (input: UnarchiveThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.unarchiveThread",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.unarchive",
    commandId: yield* commandId(input),
  });
});

export const settleThread: (input: SettleThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.settleThread",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.settle",
    commandId: yield* commandId(input),
  });
});

export const unsettleThread: (input: UnsettleThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.unsettleThread",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.unsettle",
    commandId: yield* commandId(input),
  });
});

export const snoozeThread: (input: SnoozeThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.snoozeThread",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.snooze",
    commandId: yield* commandId(input),
  });
});

export const unsnoozeThread: (input: UnsnoozeThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.unsnoozeThread",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.unsnooze",
    commandId: yield* commandId(input),
  });
});

export const pinThread: (input: PinThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.pinThread",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.pin",
    commandId: yield* commandId(input),
  });
});

export const unpinThread: (input: UnpinThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.unpinThread",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.unpin",
    commandId: yield* commandId(input),
  });
});

export const setThreadAutoSettle: (input: SetThreadAutoSettleInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.setThreadAutoSettle",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.auto-settle.set",
    commandId: yield* commandId(input),
  });
});

export const reorderPinnedThread: (input: ReorderPinnedThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.reorderPinnedThread",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.pin.reorder",
    commandId: yield* commandId(input),
  });
});

export const reorderActiveThread: (input: ReorderActiveThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.reorderActiveThread",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.active.reorder",
    commandId: yield* commandId(input),
  });
});

export const updateThreadMetadata: (input: UpdateThreadMetadataInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.updateThreadMetadata",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.meta.update",
    commandId: yield* commandId(input),
  });
});

export const linkThreadPullRequest: (input: LinkThreadPullRequestInput) => CommandEffect =
  Effect.fn("EnvironmentCommands.linkThreadPullRequest")(function* (input) {
    return yield* dispatch({
      ...input,
      type: "thread.pull-request.link",
      commandId: yield* commandId(input),
    });
  });

export const unlinkThreadPullRequest: (input: UnlinkThreadPullRequestInput) => CommandEffect =
  Effect.fn("EnvironmentCommands.unlinkThreadPullRequest")(function* (input) {
    return yield* dispatch({
      ...input,
      type: "thread.pull-request.unlink",
      commandId: yield* commandId(input),
    });
  });

export const setThreadRuntimeMode: (input: SetThreadRuntimeModeInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.setThreadRuntimeMode",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({
    ...input,
    type: "thread.runtime-mode.set",
    commandId: metadata.commandId,
    createdAt: metadata.createdAt,
  });
});

export const setThreadInteractionMode: (input: SetThreadInteractionModeInput) => CommandEffect =
  Effect.fn("EnvironmentCommands.setThreadInteractionMode")(function* (input) {
    const metadata = yield* timestampedCommandMetadata(input);
    return yield* dispatch({
      ...input,
      type: "thread.interaction-mode.set",
      commandId: metadata.commandId,
      createdAt: metadata.createdAt,
    });
  });

export const startThreadTurn: (input: StartThreadTurnInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.startThreadTurn",
)(function* ({ expectedAccountId, expectedVmPlacement, ...input }) {
  const metadata = yield* timestampedCommandMetadata(input);
  if (expectedVmPlacement)
    return yield* dispatchPrompt(
      { ...input, type: "thread.prompt.enqueue", expectedVmPlacement, ...metadata },
      expectedAccountId,
    );
  const routing = yield* ThreadCommandRouting;
  const supervisor = yield* EnvironmentSupervisor;
  if (routing?.isPortable(input.threadId, supervisor.target.environmentId))
    return yield* dispatchPrompt(
      { ...input, type: "thread.prompt.enqueue", ...metadata },
      expectedAccountId,
    );
  const session = yield* currentSession();
  const config = yield* session.initialConfig.pipe(
    Effect.mapError(
      () =>
        new EnvironmentRpcUnavailableError({
          environmentId: supervisor.target.environmentId,
          message: "Reconnect before submitting this prompt.",
        }),
    ),
  );
  if (config.environment.capabilities.sharedPromptQueue === true) {
    return yield* dispatchPrompt(
      {
        ...input,
        type: "thread.prompt.enqueue",
        commandId: metadata.commandId,
        createdAt: metadata.createdAt,
      },
      expectedAccountId,
    );
  }
  return yield* dispatchPrompt(
    {
      ...input,
      type: "thread.turn.start",
      commandId: metadata.commandId,
      createdAt: metadata.createdAt,
    },
    expectedAccountId,
  );
});

export const enqueueThreadPrompt: (input: EnqueueThreadPromptInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.enqueueThreadPrompt",
)(function* ({ expectedAccountId, ...input }) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatchPrompt(
    { ...input, type: "thread.prompt.enqueue", ...metadata },
    expectedAccountId,
  );
});

export const editThreadPrompt: (input: EditThreadPromptInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.editThreadPrompt",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatchPrompt({ ...input, type: "thread.prompt.edit", ...metadata });
});

export const removeThreadPrompt: (input: RemoveThreadPromptInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.removeThreadPrompt",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({ ...input, type: "thread.prompt.remove", ...metadata });
});

export const steerThreadPrompt: (input: SteerThreadPromptInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.steerThreadPrompt",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({ ...input, type: "thread.prompt.steer", ...metadata });
});

export const pauseThreadQueue: (input: PauseThreadQueueInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.pauseThreadQueue",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({ ...input, type: "thread.queue.pause", ...metadata });
});

export const resumeThreadQueue: (input: ResumeThreadQueueInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.resumeThreadQueue",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({ ...input, type: "thread.queue.resume", ...metadata });
});

export const resolveThreadQueue: (input: ResolveThreadQueueInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.resolveThreadQueue",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({ ...input, type: "thread.queue.resolve", ...metadata });
});

export const retryThreadPreparation: (input: RetryThreadPreparationInput) => CommandEffect =
  Effect.fn("EnvironmentCommands.retryThreadPreparation")(function* (input) {
    const metadata = yield* timestampedCommandMetadata(input);
    return yield* dispatch({ ...input, type: "thread.preparation.retry", ...metadata });
  });

export const interruptThreadTurn: (input: InterruptThreadTurnInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.interruptThreadTurn",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({
    ...input,
    type: "thread.turn.interrupt",
    commandId: metadata.commandId,
    createdAt: metadata.createdAt,
  });
});

export const respondToThreadApproval: (input: RespondToThreadApprovalInput) => CommandEffect =
  Effect.fn("EnvironmentCommands.respondToThreadApproval")(function* (input) {
    const metadata = yield* timestampedCommandMetadata(input);
    yield* decideIssueTrackerWrite(input.requestId, input.decision);
    return yield* dispatch({
      ...input,
      type: "thread.approval.respond",
      commandId: metadata.commandId,
      createdAt: metadata.createdAt,
    });
  });

export const respondToThreadUserInput: (input: RespondToThreadUserInputInput) => CommandEffect =
  Effect.fn("EnvironmentCommands.respondToThreadUserInput")(function* (input) {
    const metadata = yield* timestampedCommandMetadata(input);
    return yield* dispatch({
      ...input,
      type: "thread.user-input.respond",
      commandId: metadata.commandId,
      createdAt: metadata.createdAt,
    });
  });

export const dismissThreadUserInput: (input: DismissThreadUserInputInput) => CommandEffect =
  Effect.fn("EnvironmentCommands.dismissThreadUserInput")(function* (input) {
    const metadata = yield* timestampedCommandMetadata(input);
    return yield* dispatch({
      ...input,
      type: "thread.user-input.dismiss",
      commandId: metadata.commandId,
      createdAt: metadata.createdAt,
    });
  });

export const revertThreadCheckpoint: (input: RevertThreadCheckpointInput) => CommandEffect =
  Effect.fn("EnvironmentCommands.revertThreadCheckpoint")(function* (input) {
    const metadata = yield* timestampedCommandMetadata(input);
    const { restoreFiles, ...command } = input;
    return yield* dispatch({
      ...command,
      type: restoreFiles === false ? "thread.conversation.revert" : "thread.checkpoint.revert",
      commandId: metadata.commandId,
      createdAt: metadata.createdAt,
    });
  });

export const stopThreadSession: (input: StopThreadSessionInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.stopThreadSession",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({
    ...input,
    type: "thread.session.stop",
    commandId: metadata.commandId,
    createdAt: metadata.createdAt,
  });
});

export const enqueueThreadMove: (input: EnqueueThreadMoveInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.enqueueThreadMove",
)(function* ({ withdrawUnadmitted, ...input }) {
  const metadata = yield* timestampedCommandMetadata(input);
  if (!withdrawUnadmitted)
    return yield* dispatch({ ...input, ...metadata, type: "thread.move.enqueue" });
  if (input.destination.kind !== "vm" || input.commandId === undefined)
    return yield* new OrchestrationDispatchCommandError({
      message: "Withdrawals need the original private VM move ID.",
    });
  return yield* dispatch({
    ...input,
    ...metadata,
    destination: input.destination,
    type: "thread.move.withdraw",
  });
});

export const editThreadMove: (input: EditThreadMoveInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.editThreadMove",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({ ...input, type: "thread.move.edit", ...metadata });
});

export const cancelThreadMove: (input: CancelThreadMoveInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.cancelThreadMove",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({ ...input, type: "thread.move.cancel", ...metadata });
});

export const reorderThreadQueue: (input: ReorderThreadQueueInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.reorderThreadQueue",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({ ...input, type: "thread.queue.reorder", ...metadata });
});

/** Receipt reads follow portable ownership without opening an environment connection. */
export const getThreadCommandReceipt = Effect.fn("EnvironmentCommands.getThreadCommandReceipt")(
  function* (input: typeof OrchestrationGetCommandReceiptInput.Type) {
    const routing = yield* ThreadCommandRouting;
    const supervisor = yield* EnvironmentSupervisor;
    if (routing?.isPortable(input.threadId, supervisor.target.environmentId)) {
      const receipt = yield* routing.receipt(
        input.threadId,
        input.commandId,
        supervisor.target.environmentId,
      );
      return receipt ? { relay: receipt } : { status: "unknown" as const };
    }
    return yield* request(ORCHESTRATION_WS_METHODS.getCommandReceipt, input);
  },
);

/** Durable relay admission transfers ownership of a saved prompt before environment execution. */
export function threadCommandAcceptance(
  receipt: typeof OrchestrationGetCommandReceiptResult.Type | RelayCommandSubmission,
  expectedCommandId?: CommandId,
): typeof OrchestrationGetCommandReceiptResult.Type {
  if (!("relay" in receipt)) return receipt;
  if (expectedCommandId !== undefined && receipt.relay.commandId !== expectedCommandId)
    return { status: "unknown" };
  return receipt.relay.receipt?.status === "rejected"
    ? receipt.relay.receipt
    : { status: "accepted" };
}
