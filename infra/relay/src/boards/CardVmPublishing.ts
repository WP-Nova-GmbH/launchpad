import type { PgClient } from "@effect/sql-pg/PgClient";
import type { WorkflowVmDispatchBinding } from "@t3tools/contracts/workflows";
import {
  LAUNCHPAD_JOB_BRANCH_PREFIX,
  cardBranchName,
  jobBranchName,
} from "@t3tools/shared/workflowStorage";
import * as Effect from "effect/Effect";

type PublishingOwner = Pick<WorkflowVmDispatchBinding, "jobId" | "cardId">;

export function pullRequestNumber(canonicalKey: string, url: string | null) {
  const prefix = `https://${canonicalKey}/pull/`;
  if (!url || url.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) return undefined;
  const number = url.slice(prefix.length);
  return /^[1-9][0-9]*$/u.test(number) && Number.isSafeInteger(Number(number))
    ? Number(number)
    : undefined;
}

export function normalizeWorkflowVmPullRequestUrl(canonicalKey: string, url: string | null) {
  const number = pullRequestNumber(canonicalKey, url);
  return number === undefined ? null : `https://${canonicalKey}/pull/${number}`;
}

export const readCardPullRequest = Effect.fnUntraced(function* (sql: PgClient, cardId: string) {
  const [first, other] = yield* sql<{ url: string; canonicalKey: string }>`
    SELECT DISTINCT lower(receipt.url) AS url, lower(w.record->>'canonicalKey') AS "canonicalKey"
    FROM relay_workflow_vm_publications w
    LEFT JOIN relay_workflow_jobs j ON j.job_id=w.job_id AND j.status='cancelled'
      AND j.record#>>'{origin,cardId}'=w.card_id
      AND j.repository_id=w.record#>>'{binding,repositoryId}'
      AND lower(j.repository_canonical_key)=lower(w.record->>'canonicalKey')
      AND j.record#>>'{publicationOutcome,state}'='confirmed'
    CROSS JOIN LATERAL (VALUES (w.record->>'pullRequestUrl'),
      (w.record#>>'{outcome,pullRequestUrl}'),
      (j.record#>>'{publicationOutcome,pullRequestUrl}')) AS receipt(url)
    WHERE w.card_id=${cardId} AND w.record->>'operation'='open_pull_request'
      AND receipt.url IS NOT NULL LIMIT 2`;
  if (!first) return { url: null, conflict: false };
  const url = normalizeWorkflowVmPullRequestUrl(first.canonicalKey, first.url);
  const conflict = other !== undefined || url === null;
  return { url: conflict ? null : url, conflict };
});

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
