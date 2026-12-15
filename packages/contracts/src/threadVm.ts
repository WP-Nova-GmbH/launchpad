import { ThreadHistoryArchiveManifest } from "./threadHistory.ts";
import { ThreadMoveFailureDiagnostic, ThreadMoveProgressSnapshot } from "./threadMoveProgress.ts";
import { NativeConversationManifest } from "./claudeConversation.ts";
import { NativeThreadId } from "./codexConversation.ts";
import { AuthSessionUser } from "./auth.ts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  ChatAttachment,
  OrchestrationEvent,
  ClientOrchestrationCommand,
  ModelSelection,
  ThreadPromptQueue,
} from "./orchestration.ts";
import {
  CommandId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/** Public target scope installed by trusted guest bootstrap before fresh enrollment. */
export const ThreadVmRestoreBoot = Schema.Struct({
  version: Schema.Literal(1),
  operationId: Schema.String.check(
    Schema.isPattern(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u),
  ),
  allocationId: Schema.String.check(
    Schema.isPattern(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u),
  ),
  threadId: TrimmedNonEmptyString,
  generation: PositiveInt,
});
export type ThreadVmRestoreBoot = typeof ThreadVmRestoreBoot.Type;

const ThreadVmRestoreSourceId = Schema.Union([
  ThreadVmRestoreBoot.fields.allocationId,
  Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
]);

export const ThreadVmWarmRestoreSource = Schema.Struct({
  allocationId: ThreadVmRestoreSourceId,
  operationId: ThreadVmRestoreSourceId,
  threadId: ThreadVmRestoreBoot.fields.threadId,
  generation: PositiveInt,
  bootId: Schema.String.check(
    Schema.isPattern(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u),
  ),
  captureOperationId: ThreadVmRestoreBoot.fields.operationId,
  sealEpoch: PositiveInt,
});
export const ThreadVmWarmRestoreBootstrap = Schema.Struct({
  boot: ThreadVmRestoreBoot,
  source: ThreadVmWarmRestoreSource,
});
export type ThreadVmWarmRestoreBootstrap = typeof ThreadVmWarmRestoreBootstrap.Type;
export const ThreadVmWarmRestoreBootstrapReceipt = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("native-warm-restore-bootstrap-v1"),
  ...ThreadVmWarmRestoreBootstrap.fields,
  targetSealEpoch: PositiveInt,
  coordinatorStopped: Schema.Literal(true),
  sealRebound: Schema.Literal(true),
});
export type ThreadVmWarmRestoreBootstrapReceipt = typeof ThreadVmWarmRestoreBootstrapReceipt.Type;

export const ThreadVmPolicy = Schema.Struct({
  maxVmsPerUser: NonNegativeInt,
  pauseAfterIdleMinutes: PositiveInt,
  deleteAfterIdleWeekdays: PositiveInt,
  backupIntervalMinutes: PositiveInt,
  savedDiskRetentionDays: PositiveInt,
  calendarTimeZone: Schema.String.check(
    Schema.makeFilter((value) => Option.isSome(DateTime.zoneMakeNamed(value)), {
      message: "Expected an IANA calendar time zone",
    }),
  ),
});
export type ThreadVmPolicy = typeof ThreadVmPolicy.Type;
export const DEFAULT_THREAD_VM_POLICY: ThreadVmPolicy = {
  maxVmsPerUser: 3,
  pauseAfterIdleMinutes: 30,
  deleteAfterIdleWeekdays: 2,
  backupIntervalMinutes: 15,
  savedDiskRetentionDays: 30,
  calendarTimeZone: "UTC",
};
export const ThreadVmPolicyRecord = Schema.Struct({
  organizationId: TrimmedNonEmptyString,
  revision: PositiveInt,
  policy: ThreadVmPolicy,
});
export type ThreadVmPolicyRecord = typeof ThreadVmPolicyRecord.Type;

export const WorkflowVmPolicyRecord = Schema.Struct({
  organizationId: TrimmedNonEmptyString,
  revision: PositiveInt,
  maxRunningVms: NonNegativeInt.check(Schema.isLessThanOrEqualTo(2_147_483_647)),
});
export type WorkflowVmPolicyRecord = typeof WorkflowVmPolicyRecord.Type;
export const DEFAULT_WORKFLOW_VM_LIMIT = 10;
export const WorkflowVmCapabilities = Schema.Struct({
  configuration: Schema.Boolean,
  execution: Schema.Boolean,
});
export type WorkflowVmCapabilities = typeof WorkflowVmCapabilities.Type;

export const ThreadMoveCancellationBlocker = Schema.Literals([
  "capture_stop_unconfirmed",
  "source_reopen_failed",
  "legacy_cancel_rejected",
]);
export type ThreadMoveCancellationBlocker = typeof ThreadMoveCancellationBlocker.Type;

/** The relay's authoritative move identity and status for client controls. */
export const RelayThreadActiveMove = Schema.Struct({
  operationId: TrimmedNonEmptyString,
  sourceEnvironmentId: TrimmedNonEmptyString,
  sourceGeneration: PositiveInt,
  sourceMessageId: Schema.optionalKey(MessageId),
  sourceKind: Schema.Literals(["vm", "environment"]),
  destinationEnvironmentId: TrimmedNonEmptyString,
  destinationProjectId: TrimmedNonEmptyString,
  destinationKind: Schema.Literals(["vm", "environment"]),
  phase: Schema.Literals([
    "preparing",
    "frozen",
    "ready",
    "committed",
    "completed",
    "aborting",
    "reopening",
    "aborted",
  ]),
  cancellationMode: Schema.Literals(["direct", "legacy"]),
  cancellationBlocker: Schema.optionalKey(ThreadMoveCancellationBlocker),
  provisioningIssue: Schema.optionalKey(
    Schema.Literals(["insufficient_vm_memory", "create_unconfirmed"]),
  ),
  retryRequiredAttempt: Schema.optionalKey(PositiveInt),
  retryRequestedAttempt: Schema.optionalKey(PositiveInt),
});
export type RelayThreadActiveMove = typeof RelayThreadActiveMove.Type;

const threadPlacementFields = {
  threadId: TrimmedNonEmptyString,
  organizationId: TrimmedNonEmptyString,
  repositoryId: TrimmedNonEmptyString,
  generation: PositiveInt,
  operationId: Schema.NullOr(TrimmedNonEmptyString),
  // Missing means unresolved; null identifies a VM-created thread with no original local project.
  originalLocation: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({ environmentId: TrimmedNonEmptyString, projectId: TrimmedNonEmptyString }),
    ),
  ),
  previousLocations: Schema.optionalKey(
    Schema.Array(Schema.Struct({ environmentId: TrimmedNonEmptyString, generation: PositiveInt })),
  ),
  moveProgress: Schema.optional(Schema.Array(ThreadMoveProgressSnapshot)),
  moveFailureDetail: Schema.optional(
    Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(2000))),
  ),
  moveFailures: Schema.optionalKey(
    Schema.Array(ThreadMoveFailureDiagnostic).check(Schema.isMaxLength(2)),
  ),
};

export const RelayPrivateThreadPlacement = Schema.Struct({
  ...threadPlacementFields,
  audience: Schema.optionalKey(Schema.Literal("private")),
  workflowJobId: Schema.optionalKey(Schema.Null),
  ownerUserId: TrimmedNonEmptyString,
  environmentId: TrimmedNonEmptyString,
  projectId: TrimmedNonEmptyString,
  activeMove: Schema.optionalKey(Schema.NullOr(RelayThreadActiveMove)),
  lastCompletedMove: Schema.optionalKey(
    Schema.Struct({
      sourceMessageId: MessageId,
      sourceEnvironmentId: TrimmedNonEmptyString,
      sourceGeneration: PositiveInt,
      destinationEnvironmentId: TrimmedNonEmptyString,
      destinationKind: RelayThreadActiveMove.fields.destinationKind,
    }),
  ),
});
export type RelayPrivateThreadPlacement = typeof RelayPrivateThreadPlacement.Type;
// Existing portable-thread endpoints authorize private assigned threads only.
export const RelayPortableThreadPlacement = RelayPrivateThreadPlacement;
export type RelayPortableThreadPlacement = typeof RelayPortableThreadPlacement.Type;

export const RelayAssignedWorkflowThreadPlacement = Schema.Struct({
  ...threadPlacementFields,
  audience: Schema.Literal("repository"),
  workflowJobId: TrimmedNonEmptyString,
  ownerUserId: Schema.Null,
  environmentId: TrimmedNonEmptyString,
  projectId: TrimmedNonEmptyString,
});
export type RelayAssignedWorkflowThreadPlacement = typeof RelayAssignedWorkflowThreadPlacement.Type;
export const RelayPreparingWorkflowThreadPlacement = Schema.Struct({
  ...threadPlacementFields,
  audience: Schema.Literal("repository"),
  workflowJobId: TrimmedNonEmptyString,
  ownerUserId: Schema.Null,
  environmentId: Schema.Null,
  projectId: Schema.Null,
  generation: Schema.Literal(1),
  operationId: TrimmedNonEmptyString,
  originalLocation: Schema.optionalKey(Schema.Null),
});
export type RelayPreparingWorkflowThreadPlacement =
  typeof RelayPreparingWorkflowThreadPlacement.Type;
export const RelayWorkflowThreadPlacement = Schema.Union([
  RelayPreparingWorkflowThreadPlacement,
  RelayAssignedWorkflowThreadPlacement,
]);
export type RelayWorkflowThreadPlacement = typeof RelayWorkflowThreadPlacement.Type;
export const RelayThreadPlacement = Schema.Union([
  RelayPrivateThreadPlacement,
  RelayWorkflowThreadPlacement,
]);
export type RelayThreadPlacement = typeof RelayThreadPlacement.Type;
export type RelayAssignedThreadPlacement =
  | RelayPrivateThreadPlacement
  | RelayAssignedWorkflowThreadPlacement;

/** A private API result stays distinct from repository workflow metadata. */
export function isPrivateThreadPlacement(
  placement: RelayThreadPlacement,
): placement is RelayPrivateThreadPlacement {
  return placement.audience !== "repository";
}

/** An unassigned preparation record carries no current environment authority. */
export function isAssignedThreadPlacement(
  placement: RelayThreadPlacement,
): placement is RelayAssignedThreadPlacement {
  return placement.environmentId !== null;
}
/** Effective relay features; policy values alone do not enable a worker. */
export const ThreadVmCapabilities = Schema.Struct({
  configured: Schema.Boolean,
  startFromDraft: Schema.optionalKey(Schema.Literal(true)),
  startFromBranch: Schema.optionalKey(Schema.Boolean),
  moveEnvironmentFiles: Schema.optionalKey(Schema.Literal(true)),
  autoPause: Schema.Boolean,
  autoBackup: Schema.Boolean,
  autoDelete: Schema.Boolean,
  replacement: Schema.Boolean,
  restore: Schema.Boolean,
  reset: Schema.Boolean,
  permanentDelete: Schema.Boolean,
  privatePreview: Schema.Boolean,
});
export type ThreadVmCapabilities = typeof ThreadVmCapabilities.Type;
export const RelayPortableThreadVmSummary = Schema.Struct({
  state: Schema.Literals([
    "on_machine",
    "preparing",
    "running",
    "paused",
    "saving",
    "saved",
    "expired",
    "moving",
    "unavailable",
  ]),
  projectName: Schema.NullOr(Schema.String),
  activity: Schema.Literals(["busy", "idle", "unknown"]),
  observedAt: Schema.NullOr(IsoDateTime),
  lastWorkAt: Schema.NullOr(IsoDateTime),
  lastVerifiedBackupAt: Schema.NullOr(IsoDateTime),
  savedDiskExpiresAt: Schema.NullOr(IsoDateTime),
  savedDiskOperationId: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
});
export type RelayPortableThreadVmSummary = typeof RelayPortableThreadVmSummary.Type;
export const RelayThreadVmAllowance = Schema.Struct({
  used: NonNegativeInt,
  limit: NonNegativeInt,
});
export type RelayThreadVmAllowance = typeof RelayThreadVmAllowance.Type;
/** Applied queue state is independent of paginated conversation history. */
export const RelayThreadCurrentQueue = Schema.Struct({
  threadId: TrimmedNonEmptyString,
  generation: PositiveInt,
  cursor: NonNegativeInt,
  // Present only when this exact command's queue event is included in the projection.
  appliedCommandId: Schema.NullOr(CommandId),
  queue: ThreadPromptQueue,
});
export type RelayThreadCurrentQueue = typeof RelayThreadCurrentQueue.Type;
export const RelayPortableThreadSummary = Schema.Struct({
  placement: RelayPortableThreadPlacement,
  title: TrimmedNonEmptyString,
  vm: Schema.optionalKey(RelayPortableThreadVmSummary),
  modelSelection: Schema.NullOr(ModelSelection),
  createdAt: Schema.NullOr(IsoDateTime),
  updatedAt: Schema.NullOr(IsoDateTime),
});
export type RelayPortableThreadSummary = typeof RelayPortableThreadSummary.Type;
export const RelayPortableThreadPage = Schema.Struct({
  entries: Schema.Array(RelayPortableThreadSummary),
  reachedBoundary: Schema.optionalKey(Schema.Boolean),
  allowance: Schema.optionalKey(RelayThreadVmAllowance),
  next: Schema.NullOr(TrimmedNonEmptyString),
});
export type RelayPortableThreadPage = typeof RelayPortableThreadPage.Type;
export const RelayThreadHistoryPage = Schema.Struct({
  entries: Schema.Array(
    Schema.Struct({
      cursor: PositiveInt,
      environmentId: TrimmedNonEmptyString,
      event: OrchestrationEvent,
    }),
  ),
});
export type RelayThreadHistoryPage = typeof RelayThreadHistoryPage.Type;

export const RelayThreadPersistedReceipt = Schema.Union([
  Schema.Struct({ status: Schema.Literal("accepted"), sequence: NonNegativeInt }),
  Schema.Struct({ status: Schema.Literal("rejected"), detail: Schema.optional(Schema.String) }),
]);
export type RelayThreadPersistedReceipt = typeof RelayThreadPersistedReceipt.Type;

export const RelayThreadInboxEntry = Schema.Struct({
  acceptedAt: Schema.optionalKey(IsoDateTime),
  commandId: TrimmedNonEmptyString,
  threadId: TrimmedNonEmptyString,
  position: PositiveInt,
  acceptedGeneration: PositiveInt,
  actor: AuthSessionUser,
  command: ClientOrchestrationCommand,
  receipt: Schema.NullOr(RelayThreadPersistedReceipt),
});
export type RelayThreadInboxEntry = typeof RelayThreadInboxEntry.Type;

/** Pending means durably queued at the relay, not executed by an environment. */
export const RelayThreadCommandReceipt = Schema.Struct({
  commandId: TrimmedNonEmptyString,
  position: PositiveInt,
  receipt: Schema.NullOr(RelayThreadPersistedReceipt),
});
export type RelayThreadCommandReceipt = typeof RelayThreadCommandReceipt.Type;

export const RelayThreadPendingCommandPage = Schema.Struct({
  entries: Schema.Array(RelayThreadCommandReceipt),
  hasMore: Schema.Boolean,
});
export type RelayThreadPendingCommandPage = typeof RelayThreadPendingCommandPage.Type;

/** The relay keeps the chunk objects opaque; the destination verifies this manifest. */
export const ThreadTransferChunkManifest = Schema.Struct({
  format: Schema.Literal("launchpad-thread-chunks-v1"),
  threadId: TrimmedNonEmptyString,
  operationId: TrimmedNonEmptyString,
  sourceEnvironmentId: TrimmedNonEmptyString,
  generation: PositiveInt,
  transferManifestSha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  files: Schema.Array(
    Schema.Struct({
      path: TrimmedNonEmptyString,
      sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
      sizeBytes: NonNegativeInt,
      chunks: Schema.Array(
        Schema.Struct({
          artifactId: Schema.String.check(Schema.isUUID()),
          sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
          sizeBytes: PositiveInt,
        }),
      ),
    }),
  ),
});
export type ThreadTransferChunkManifest = typeof ThreadTransferChunkManifest.Type;

/** Physical objects are shared only by the canonical workspace payload packing policy. */
export const ThreadTransferPackedManifest = Schema.Struct({
  format: Schema.Literal("launchpad-thread-chunks-v2"),
  threadId: TrimmedNonEmptyString,
  operationId: TrimmedNonEmptyString,
  sourceEnvironmentId: TrimmedNonEmptyString,
  generation: PositiveInt,
  transferManifestSha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  objects: Schema.Array(
    Schema.Struct({
      artifactId: Schema.String.check(Schema.isUUID()),
      kind: Schema.Literals(["manifest", "history", "workspace", "attachment", "native"]),
      sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
      sizeBytes: PositiveInt,
    }),
  ),
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String.check(Schema.isNonEmpty()),
      sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
      sizeBytes: NonNegativeInt,
      slices: Schema.Array(
        Schema.Struct({
          artifactId: Schema.String.check(Schema.isUUID()),
          offset: NonNegativeInt,
          length: PositiveInt,
        }),
      ),
    }),
  ),
});
export type ThreadTransferPackedManifest = typeof ThreadTransferPackedManifest.Type;

export const ThreadTransferArtifactManifest = Schema.Union([
  ThreadTransferChunkManifest,
  ThreadTransferPackedManifest,
]);
export type ThreadTransferArtifactManifest = typeof ThreadTransferArtifactManifest.Type;

/** A whole native checkpoint is retained independently of its VM disk. */
export const ThreadNativeCheckpointArchiveManifest = Schema.Struct({
  format: Schema.Literal("launchpad-native-checkpoint-v1"),
  threadId: TrimmedNonEmptyString,
  operationId: Schema.String.check(Schema.isUUID()),
  turnId: TrimmedNonEmptyString,
  captureOperationId: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isUUID()))),
  sourceEnvironmentId: TrimmedNonEmptyString,
  generation: PositiveInt,
  sourceSequence: NonNegativeInt,
  nativeManifestSha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  archiveSha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  native: NativeConversationManifest,
  recoveryHistory: Schema.optionalKey(ThreadHistoryArchiveManifest),
  directories: Schema.Array(Schema.Literals(["files", "native-rollouts", "sidecar"])).check(
    Schema.isMaxLength(2),
  ),
});
export type ThreadNativeCheckpointArchiveManifest =
  typeof ThreadNativeCheckpointArchiveManifest.Type;

/** An immutable publication receipt is useful only while its catalog pin set remains retained. */
export const ThreadNativeCheckpointPublicationReceipt = Schema.Struct({
  threadId: TrimmedNonEmptyString,
  operationId: Schema.String.check(Schema.isUUID()),
  turnId: TrimmedNonEmptyString,
  captureOperationId: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isUUID()))),
  sourceEnvironmentId: TrimmedNonEmptyString,
  generation: PositiveInt,
  sourceSequence: NonNegativeInt,
  nativeThreadId: NativeThreadId,
  recoveryHistory: Schema.optionalKey(Schema.NullOr(ThreadHistoryArchiveManifest)),
  nativeManifestSha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  archiveSha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  manifestArtifactId: Schema.String.check(Schema.isUUID()),
  manifestSha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
});
export type ThreadNativeCheckpointPublicationReceipt =
  typeof ThreadNativeCheckpointPublicationReceipt.Type;

/** Independently retained chat attachments, including queued and historical references. */
export const ThreadAttachmentManifest = Schema.Struct({
  format: Schema.Literal("launchpad-attachments-v1"),
  threadId: Schema.NonEmptyString,
  files: Schema.Array(
    Schema.Struct({
      attachment: ChatAttachment,
      sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
    }),
  ),
});
export type ThreadAttachmentManifest = typeof ThreadAttachmentManifest.Type;
export const THREAD_ATTACHMENT_CHECKPOINT_MAX_FILES = 1024;
export const THREAD_ATTACHMENT_CHECKPOINT_MAX_BYTES = 512 * 1024 * 1024;
export const ThreadAttachmentCheckpointArchiveManifest = Schema.Struct({
  format: Schema.Literal("launchpad-attachment-checkpoint-v1"),
  threadId: TrimmedNonEmptyString,
  operationId: Schema.String.check(Schema.isUUID()),
  turnId: TrimmedNonEmptyString,
  captureOperationId: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isUUID()))),
  sourceEnvironmentId: TrimmedNonEmptyString,
  generation: PositiveInt,
  sourceSequence: NonNegativeInt,
  nativeArchiveSha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  attachmentManifestSha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  attachments: ThreadAttachmentManifest,
});
export type ThreadAttachmentCheckpointArchiveManifest =
  typeof ThreadAttachmentCheckpointArchiveManifest.Type;
export const ThreadAttachmentCheckpointPublicationReceipt = Schema.Struct({
  threadId: TrimmedNonEmptyString,
  operationId: Schema.String.check(Schema.isUUID()),
  turnId: TrimmedNonEmptyString,
  captureOperationId: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isUUID()))),
  sourceEnvironmentId: TrimmedNonEmptyString,
  generation: PositiveInt,
  sourceSequence: NonNegativeInt,
  nativeArchiveSha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  attachmentManifestSha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  manifestArtifactId: Schema.String.check(Schema.isUUID()),
  manifestSha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
});
export type ThreadAttachmentCheckpointPublicationReceipt =
  typeof ThreadAttachmentCheckpointPublicationReceipt.Type;
