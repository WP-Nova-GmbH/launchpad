import type { PgClient } from "@effect/sql-pg/PgClient";
import type { WorkflowVmDispatchBinding } from "@t3tools/contracts/workflows";
import {
  LAUNCHPAD_JOB_BRANCH_PREFIX,
  cardBranchName,
  jobBranchName,
} from "@t3tools/shared/workflowStorage";
import * as Effect from "effect/Effect";

type PublishingOwner = Pick<WorkflowVmDispatchBinding, "jobId" | "cardId">;

export const readCardPublishedHead = Effect.fnUntraced(function* (sql: PgClient, cardId: string) {
  const [row] = yield* sql<{ commitSha: string }>`
    SELECT record #>> '{outcome,commitSha}' AS "commitSha" FROM relay_workflow_vm_publications
    WHERE card_id=${cardId} AND record->>'operation'='push'
      AND record #>> '{outcome,commitSha}' IS NOT NULL ORDER BY ordinal DESC LIMIT 1`;
  return row?.commitSha ?? null;
});

const cardHasPullRequestAttempt = Effect.fnUntraced(function* (
  sql: PgClient,
  cardId: string,
  except: { readonly jobId: string; readonly actionId: string },
) {
  const [row] = yield* sql`SELECT 1 FROM relay_workflow_vm_publications w
    WHERE w.card_id=${cardId} AND w.record->>'operation'='open_pull_request'
      AND NOT (w.job_id=${except.jobId} AND w.action_id=${except.actionId})
      AND (w.record->>'pullRequestUrl' IS NOT NULL OR w.record #>> '{outcome,pullRequestUrl}' IS NOT NULL
        OR EXISTS (SELECT 1 FROM relay_workflow_vm_publish_commands c
          WHERE c.job_id=w.job_id AND c.action_id=w.action_id AND c.authorization_rejected_at IS NULL))
    LIMIT 1`;
  return row !== undefined;
});

export const publishedBranch = (owner: PublishingOwner) =>
  owner.cardId === undefined
    ? jobBranchName(owner.jobId, LAUNCHPAD_JOB_BRANCH_PREFIX)
    : cardBranchName(owner.cardId);

export const cardPullRequestTaken = (sql: PgClient, owner: PublishingOwner, actionId: string) =>
  owner.cardId === undefined
    ? Effect.succeed(false)
    : cardHasPullRequestAttempt(sql, owner.cardId, { jobId: owner.jobId, actionId });
