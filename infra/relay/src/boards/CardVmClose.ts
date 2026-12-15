import type { PgClient } from "@effect/sql-pg/PgClient";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import { makeThreadDeletionStore } from "../threads/ThreadDeletionStore.ts";
import { CARD_VM_WAKE_ACTOR } from "../threads/WorkflowVmFollowUpState.ts";
import { cardVmPredatesReset, releaseClosedCardRebuilds } from "./CardVmSql.ts";

type RetiredCardVm = {
  readonly threadId: string;
  readonly jobId: string;
  readonly organizationId: string;
  readonly repositoryId: string;
  readonly generation: number;
  readonly live: boolean;
};

const ADMISSION_BATCH = 20;

const retiredCardVms = (sql: PgClient, hostId: string, after: string, limit: number) =>
  sql<RetiredCardVm>`SELECT t.thread_id AS "threadId",
    t.workflow_job_id AS "jobId",t.organization_id AS "organizationId",
    t.repository_id AS "repositoryId",t.generation,
    EXISTS(SELECT 1 FROM relay_thread_vm_allocations a
      WHERE a.thread_id=t.thread_id AND a.deleted_at IS NULL) AS live
    FROM relay_board_card_vms cv JOIN relay_board_cards card ON card.card_id=cv.card_id
    JOIN relay_thread_placements t ON t.thread_id=cv.thread_id
    WHERE (card.state='closed' OR ${cardVmPredatesReset(sql)}) AND t.operation_id IS NULL AND t.workflow_job_id IS NOT NULL
      AND t.organization_id IS NOT NULL AND t.repository_id IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM relay_thread_deletions d WHERE d.thread_id=t.thread_id)
      AND EXISTS(SELECT 1 FROM relay_thread_vm_allocations a JOIN relay_thread_vm_capacity c USING(allocation_id)
        WHERE a.thread_id=t.thread_id AND c.host_id=${hostId})
      AND (EXISTS(SELECT 1 FROM relay_thread_vm_allocations a
          WHERE a.thread_id=t.thread_id AND a.deleted_at IS NULL)
        OR EXISTS(SELECT 1 FROM relay_thread_vm_backups x JOIN relay_thread_vm_allocations a USING(allocation_id)
          WHERE a.thread_id=t.thread_id AND x.snapshot_id IS NOT NULL AND x.phase<>'retired'))
      AND t.thread_id > ${after}
    ORDER BY t.thread_id LIMIT ${limit}`;

export const admitRetiredCardDeletions = Effect.fnUntraced(function* (
  sql: PgClient,
  hostId: string,
) {
  yield* releaseClosedCardRebuilds(sql);
  const store = makeThreadDeletionStore(sql);
  let admitted = 0;
  let after = "";
  while (admitted < ADMISSION_BATCH) {
    const limit = ADMISSION_BATCH - admitted;
    const candidates = yield* retiredCardVms(sql, hostId, after, limit);
    for (const candidate of candidates) {
      const operationId = yield* (yield* Crypto.Crypto).randomUUIDv4;
      const began = yield* store
        .begin({
          threadId: candidate.threadId,
          operationId,
          ownerUserId: null,
          requesterUserId: CARD_VM_WAKE_ACTOR,
          generation: candidate.generation,
          hostId,
          workflow: {
            jobId: candidate.jobId,
            organizationId: candidate.organizationId,
            repositoryId: candidate.repositoryId,
          },
          retiredCard: true,
          sourceDeleted: !candidate.live,
        })
        .pipe(
          Effect.as(true),
          Effect.catchTag("ThreadDeletionConflict", () => Effect.succeed(false)),
        );
      if (began) admitted += 1;
    }
    const last = candidates.at(-1);
    if (candidates.length < limit || !last) break;
    after = last.threadId;
  }
  return admitted;
});
