import * as Schema from "effect/Schema";
import { RelayRepositoryId } from "@t3tools/contracts/relay";
import type { WorkflowCheckpoint } from "@t3tools/contracts/workflows";
import type { WorkflowScope } from "./workflowSession.ts";

const ResultCheckpoint = Schema.Struct({
  checkpointId: Schema.String,
  turnId: Schema.String,
  checkpointTurnCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type WorkflowResultCheckpoint = typeof ResultCheckpoint.Type;
export interface WorkflowResultOrigin extends WorkflowScope {
  readonly jobId: string;
  readonly threadId: string;
  readonly cardId?: string;
  readonly workflowVmResultReader?: true;
  readonly workflowVmFollowUpGeneration?: number;
  readonly savedDiffCheckpoint?: WorkflowResultCheckpoint;
  readonly reviewCheckpoint?: WorkflowResultCheckpoint;
  readonly reviewVisitId?: string;
}
const Origin = Schema.Struct({
  accountId: Schema.String,
  organizationId: Schema.String,
  repositoryId: Schema.String,
  jobId: Schema.String,
  threadId: Schema.String,
  cardId: Schema.optionalKey(Schema.String),
  workflowVmResultReader: Schema.optionalKey(Schema.Literal(true)),
  workflowVmFollowUpGeneration: Schema.optionalKey(Schema.Int),
  savedDiffCheckpoint: Schema.optionalKey(ResultCheckpoint),
  reviewCheckpoint: Schema.optionalKey(ResultCheckpoint),
  reviewVisitId: Schema.optionalKey(Schema.String),
});
const isOrigin = Schema.is(Origin);

/** A move preserves this job link only for the same account and conversation. */
export function workflowResultOrigin(
  value: unknown,
  accountId: string | null | undefined,
  threadId: string | undefined,
): WorkflowResultOrigin | null {
  if (typeof value !== "object" || value === null || !("workflowOrigin" in value)) return null;
  const origin = value.workflowOrigin;
  return isOrigin(origin) && origin.accountId === accountId && origin.threadId === threadId
    ? { ...origin, repositoryId: RelayRepositoryId.make(origin.repositoryId) }
    : null;
}

/** Repository VM results use workflow:<job>; machine runs keep their :agent
 * suffix and may need private location recovery even when their source is gone.
 */
export function canRecoverPrivateThreadLocation(input: {
  readonly capabilities: { readonly workflowVmResultReader?: boolean } | null | undefined;
  readonly origin?: WorkflowResultOrigin | null | undefined;
  readonly accountId: string | null | undefined;
  readonly threadId: string | null | undefined;
}) {
  if (input.capabilities?.workflowVmResultReader !== undefined)
    return !input.capabilities.workflowVmResultReader;
  const origin = workflowResultOrigin(
    { workflowOrigin: input.origin },
    input.accountId,
    input.threadId ?? undefined,
  );
  if (origin?.workflowVmResultReader) return false;
  return input.capabilities != null || !/^workflow:[^:]+$/.test(input.threadId ?? "");
}

export function workflowResultCheckpoint(
  checkpoint: WorkflowCheckpoint | null | undefined,
): WorkflowResultCheckpoint | undefined {
  if (!checkpoint || checkpoint.kind === "input") return;
  const { checkpointId, turnId, checkpointTurnCount } = checkpoint;
  return { checkpointId, turnId, checkpointTurnCount };
}

export const sameWorkflowResultCheckpoint = (
  left: WorkflowResultCheckpoint,
  right: WorkflowResultCheckpoint,
) =>
  left.checkpointId === right.checkpointId &&
  left.turnId === right.turnId &&
  left.checkpointTurnCount === right.checkpointTurnCount;
