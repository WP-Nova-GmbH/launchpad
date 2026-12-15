import { WorkflowQueueReason } from "@t3tools/contracts/workflows";
import { WorkflowSourceError } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { RelayDb } from "../db.ts";
import type { WorkflowJobRecord } from "../jobs/Workflows.ts";
import * as Store from "../workflowSources/Store.ts";
import * as Issue from "../workflowSources/IssueContext.ts";
import * as Fence from "./Fence.ts";

export class WorkflowQueued extends Schema.TaggedError<WorkflowQueued>()(
  "WorkflowQueued",
  WorkflowQueueReason.fields,
) {}
export const blocked = (code: WorkflowQueueReason["code"], retryAt: number | null = null) =>
  new WorkflowQueued({ code, retryAt });
export type WorkflowSourceBlocker =
  | "source_configuration"
  | "source_reconnect"
  | "source_unavailable"
  | "source_withdrawn";
export const isWorkflowSourceBlocker = (code: string | null): code is WorkflowSourceBlocker =>
  code === "source_configuration" ||
  code === "source_reconnect" ||
  code === "source_unavailable" ||
  code === "source_withdrawn";
const isSourceError = Schema.is(WorkflowSourceError);

/** This reads no provider data and holds authority only for its calling transaction. */
type AdmittedJob = Pick<WorkflowJobRecord, "jobId" | "organizationId" | "repositoryId" | "record">;

const admittedSource = Effect.fnUntraced(function* (row: AdmittedJob, lock: boolean) {
  const origin = row.record.origin;
  const sql = (yield* RelayDb).$client;
  if (origin?.kind === "board") {
    const source = row.record.board?.source;
    if (!source) return yield* blocked("source_withdrawn");
    if (lock) yield* Fence.lock(source.applicationId, source.workspaceId);
    const [active] = yield* sql`SELECT 1 FROM relay_boards b
      JOIN relay_board_cards c ON c.board_id=b.board_id AND c.card_id=${origin.cardId}
      JOIN relay_board_stage_visits v ON v.card_id=c.card_id AND v.visit_id=${origin.visitId}
      WHERE b.board_id=${origin.boardId} AND b.repository_id=${row.repositoryId}
        AND b.organization_id=${row.organizationId} AND b.intake->>'grantId'=${source.grantId}
        AND b.intake->>'workspaceId'=${source.workspaceId}
        AND c.issue_workspace_id=${source.workspaceId} AND c.issue_id=${source.issueId}
        AND c.state='open' AND v.left_at IS NULL AND v.job_ids ->> -1=${row.jobId}
        ${lock ? sql`FOR SHARE OF b, c, v` : sql``}`;
    if (!active) return yield* blocked("source_withdrawn");
    return source;
  }
  if (origin?.kind !== "automation" || !row.record.event)
    return yield* blocked("issue_context_invalid");
  if (lock) yield* Fence.lock(origin.source.applicationId, origin.source.workspaceId);
  const [admission] = yield* sql<{
    grant_generation: number;
    connection_id: string;
    grant_id: string;
  }>`SELECT grant_generation,connection_id,grant_id FROM relay_workflow_admissions WHERE job_id=${row.jobId} AND occurrence_id=${origin.occurrenceId} AND workflow_id=${row.record.workflowId} AND organization_id=${row.organizationId} AND repository_id=${row.repositoryId}`;
  if (
    !admission ||
    admission.connection_id !== origin.source.connectionId ||
    admission.grant_id !== origin.source.grantId
  )
    return yield* blocked("source_withdrawn");
  return { ...origin.source, grantGeneration: admission.grant_generation };
});

export const originalAuthority = Effect.fn("workflowEvents.originalAuthority")(function* (
  row: AdmittedJob,
  lock = false,
) {
  const source = yield* admittedSource(row, lock);
  const bound = yield* Store.authority(row.repositoryId, source.grantId).pipe(
    Effect.catchIf(isSourceError, (error) =>
      Effect.fail(
        blocked(
          error.code === "reconnect_required"
            ? "source_reconnect"
            : error.code === "service_configuration" || error.code === "not_configured"
              ? "source_configuration"
              : error.code === "refresh_in_progress"
                ? "source_unavailable"
                : "source_withdrawn",
          error.retryAt ?? null,
        ),
      ),
    ),
  );
  if (
    bound.connection.connection_id !== source.connectionId ||
    bound.connection.organization_id !== row.organizationId ||
    bound.connection.application_id !== source.applicationId ||
    bound.connection.workspace_id !== source.workspaceId ||
    bound.grant.generation !== source.grantGeneration
  )
    return yield* blocked("source_withdrawn");
  return bound;
});

/** Take the source fence before entering a transaction helper that locks the job. */
export const lockOriginalAuthority = (row: AdmittedJob) => originalAuthority(row, true);

export const readAdmittedIssue = Effect.fnUntraced(function* (
  connection: Store.Connection,
  issueId: string,
) {
  return yield* Issue.readIssue(connection, issueId).pipe(
    Effect.catchTag("IssueContextError", (error) => Effect.fail(blocked(error.code))),
    Effect.catchIf(isSourceError, (error) =>
      Effect.fail(
        blocked(
          error.code === "reconnect_required"
            ? "source_reconnect"
            : error.code === "service_configuration"
              ? "source_configuration"
              : error.code === "rate_limited"
                ? "source_rate_limited"
                : error.code === "forbidden" || error.code === "not_found"
                  ? "issue_unavailable"
                  : error.code === "invalid_input"
                    ? "issue_context_invalid"
                    : "source_unavailable",
          error.retryAt ?? null,
        ),
      ),
    ),
  );
});
