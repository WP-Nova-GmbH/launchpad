import * as Schema from "effect/Schema";
import { CommandId, IsoDateTime, NonNegativeInt, ProjectId, ThreadId } from "./baseSchemas.ts";
import {
  OrchestrationAggregateKind,
  OrchestrationCommandReceiptStatus,
  ThreadVmMoveEnvironmentFilePaths,
} from "./orchestration.ts";
import { NativeConversationManifest } from "./claudeConversation.ts";
import { ThreadAttachmentManifest } from "./threadVm.ts";

import { ThreadHistoryArchiveManifest } from "./threadHistory.ts";
export { ThreadHistoryArchiveOwner, ThreadHistoryArchiveManifest } from "./threadHistory.ts";

const Hash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
export const WorkspaceFile = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("file"),
    path: Schema.String,
    sha256: Hash,
    size: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
    executable: Schema.Boolean,
  }),
  Schema.Struct({ kind: Schema.Literal("directory"), path: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("symlink"), path: Schema.String, target: Schema.String }),
]);
export type WorkspaceFile = typeof WorkspaceFile.Type;

const WorkspaceHash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const ObjectId = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));
const ObjectDigest = Schema.Struct({
  sha256: WorkspaceHash,
  size: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
});
export const ThreadWorkspaceManifest = Schema.Struct({
  format: Schema.Literals([
    "launchpad-workspace-v1",
    "launchpad-workspace-v2",
    "launchpad-workspace-v3",
    "launchpad-workspace-v4",
  ]),
  threadId: Schema.NonEmptyString,
  objectFormat: Schema.Literals(["sha1", "sha256"]),
  head: ObjectId,
  branch: Schema.NullOr(Schema.NonEmptyString),
  indexTree: ObjectId,
  indexCommit: ObjectId,
  checkpoints: Schema.Array(Schema.Struct({ ref: Schema.NonEmptyString, commit: ObjectId })),
  bundle: ObjectDigest,
  index: ObjectDigest,
  files: Schema.Array(WorkspaceFile),
  environmentFiles: Schema.optionalKey(ThreadVmMoveEnvironmentFilePaths),
  environmentFilesChecked: Schema.optionalKey(Schema.Literal(true)),
  gitBackedPaths: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  baseCommit: Schema.optionalKey(ObjectId),
}).check(
  Schema.makeFilter((manifest) => {
    if ((manifest.format === "launchpad-workspace-v4") !== (manifest.baseCommit !== undefined))
      return false;
    if (manifest.format === "launchpad-workspace-v1")
      return manifest.environmentFiles === undefined && manifest.gitBackedPaths === undefined;
    if (manifest.format === "launchpad-workspace-v2")
      return Boolean(manifest.environmentFiles?.length) && manifest.gitBackedPaths === undefined;
    if (manifest.environmentFiles?.length === 0) return false;
    if (manifest.gitBackedPaths === undefined) return manifest.format === "launchpad-workspace-v4";
    const regular = new Set(
      manifest.files.filter((file) => file.kind === "file").map((file) => file.path),
    );
    for (const file of manifest.environmentFiles ?? []) regular.delete(file);
    return manifest.gitBackedPaths.every((file) => regular.delete(file));
  }),
);
export type ThreadWorkspaceManifest = typeof ThreadWorkspaceManifest.Type;

export const ThreadTransferArchiveManifest = Schema.Struct({
  format: Schema.Literal("launchpad-thread-transfer-v1"),
  history: ThreadHistoryArchiveManifest,
  workspace: ThreadWorkspaceManifest,
  attachments: ThreadAttachmentManifest,
  native: Schema.NullOr(NativeConversationManifest),
});
export type ThreadTransferArchiveManifest = typeof ThreadTransferArchiveManifest.Type;

export const OrchestrationCommandReceipt = Schema.Struct({
  commandId: CommandId,
  aggregateKind: OrchestrationAggregateKind,
  aggregateId: Schema.Union([ProjectId, ThreadId]),
  // Null on legacy receipts; rejected bootstrap commands may never have a thread row.
  projectId: Schema.optional(Schema.NullOr(ProjectId)),
  acceptedAt: IsoDateTime,
  resultSequence: NonNegativeInt,
  status: OrchestrationCommandReceiptStatus,
  error: Schema.NullOr(Schema.String),
});
export type OrchestrationCommandReceipt = typeof OrchestrationCommandReceipt.Type;
