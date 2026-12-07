import { describe, expect, it } from "@effect/vitest";
import type { RepositoryWorkflowJob } from "@t3tools/contracts/workflows";
import { cardBranchName } from "@t3tools/shared/workflowStorage";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { RelayDb } from "../db.ts";
import { refreshWorkflowJob } from "../jobs/WorkflowDispatcher.ts";
import { requireCardConversation } from "../jobs/WorkflowVmFollowUpAccess.ts";
import { ThreadArtifactObjectStorage } from "../threads/ThreadArtifactObjects.ts";
import { makeThreadVmCapacityStore } from "../threads/ThreadVmCapacityStore.ts";
import { openWorkflowVmFollowUp } from "../threads/WorkflowVmFollowUpLifecycle.ts";
import * as BoardCardReads from "./BoardCardReads.ts";
import { cardThreadId } from "./CardVmSql.ts";
import * as StageRuns from "./StageRuns.ts";
import { openCard, setupBoard } from "./test-board.ts";
import {
  cardRun,
  finishJob,
  firstStage,
  idleVm,
  moveCardTo,
  nextStage,
  pauseDue,
  pausedInDone,
  waitingAllocations,
} from "./test-card-vm.ts";
import { databaseUrl } from "./test-fixture.ts";
import { setupFlow } from "./test-settle.ts";
import { withVmChain } from "./test-vm.ts";

const maintainer = "maintainer";
const pullRequestUrl = "https://github.com/example/repository/pull/12";

const stagesOf = Effect.map(setupBoard, ({ implement, done }) => ({
  implement: implement.stageId,
  done: done.stageId,
}));

const grantMaintainer = Effect.fnUntraced(function* () {
  const sql = (yield* RelayDb).$client;
  yield* sql`INSERT INTO relay_organization_members(organization_id,user_id,role,created_at,updated_at)
    VALUES ('org',${maintainer},'member','2026','2026')`;
  yield* sql`INSERT INTO relay_repository_access(repository_id,organization_id,user_id,role,created_at,updated_at)
    VALUES ('repo','org',${maintainer},'developer','2026','2026')`;
});

const openConversation = (jobId: string) =>
  openWorkflowVmFollowUp({
    organizationId: "org",
    repositoryId: "repo",
    jobId,
    userId: maintainer,
  }).pipe(Effect.provide(Layer.mock(ThreadArtifactObjectStorage)({})));

const workspaceOf = (cardId: string) =>
  BoardCardReads.readCard("repo", cardId).pipe(Effect.map((detail) => detail?.workspace));

const jobRecord = Effect.fnUntraced(function* (jobId: string) {
  const sql = (yield* RelayDb).$client;
  const [row] = yield* sql<{ record: RepositoryWorkflowJob }>`SELECT record
    FROM relay_workflow_jobs WHERE job_id=${jobId}`;
  return row?.record;
});

describe.skipIf(!databaseUrl)("a card's conversation (PostgreSQL)", () => {
  it.effect("is open between stages and closes once a stage job is admitted", () => {
    const run = cardRun();
    return withVmChain(
      Effect.gen(function* () {
        const sql = (yield* RelayDb).$client;
        yield* grantMaintainer();
        const stages = yield* stagesOf;
        const { card, jobId } = yield* pausedInDone(run, "1", stages);
        expect((yield* workspaceOf(card.cardId))?.conversationJobId).toBe(jobId);
        yield* requireCardConversation(sql, card.cardId);
        yield* moveCardTo(card.cardId, stages.implement);
        yield* nextStage();
        expect((yield* workspaceOf(card.cardId))?.conversationJobId).toBeNull();
        const refused = yield* Effect.flip(requireCardConversation(sql, card.cardId));
        expect(refused._tag).toBe("RelayTenancyNotFoundError");
        expect(yield* openConversation(jobId)).toMatchObject({ state: "unavailable" });
        expect(
          yield* sql`SELECT actor_user_id AS "actor" FROM relay_workflow_vm_follow_ups
            WHERE job_id=${jobId}`,
        ).toEqual([{ actor: null }]);
      }),
      run.dispatch,
    );
  });

  it.effect("resumes a paused card VM for a person through the VM queue", () => {
    const run = cardRun();
    return withVmChain(
      Effect.gen(function* () {
        const sql = (yield* RelayDb).$client;
        yield* grantMaintainer();
        const { jobId } = yield* pausedInDone(run, "1", yield* stagesOf);
        expect(yield* openConversation(jobId)).toMatchObject({ state: "waiting_capacity" });
        expect(yield* waitingAllocations()).toEqual([jobId]);
        expect(
          yield* sql`SELECT actor_user_id AS "actor" FROM relay_workflow_vm_follow_ups
            WHERE job_id=${jobId} AND operation_id IS NOT NULL`,
        ).toEqual([{ actor: maintainer }]);
        expect(
          yield* makeThreadVmCapacityStore(sql).admitNext("host", { workflowEnabled: true }),
        ).toMatchObject({ allocationId: jobId, kind: "resume" });
      }),
      run.dispatch,
    );
  });

  it.effect("keeps the card VM running while the conversation window is open", () => {
    const run = cardRun();
    return withVmChain(
      Effect.gen(function* () {
        const sql = (yield* RelayDb).$client;
        const stages = yield* stagesOf;
        const { jobId } = yield* firstStage("7", stages.implement);
        yield* finishJob(run, jobId, stages.done);
        yield* StageRuns.sweep();
        yield* idleVm(jobId);
        yield* sql`INSERT INTO relay_workflow_vm_follow_ups
            (job_id,allocation_id,generation,actor_user_id,open_until)
          VALUES (${jobId},${jobId},1,${maintainer},clock_timestamp()+interval '1 minute')`;
        expect(yield* pauseDue()).toBeNull();
        yield* sql`UPDATE relay_workflow_vm_follow_ups
          SET open_until=clock_timestamp()-interval '1 second' WHERE job_id=${jobId}`;
        expect(yield* pauseDue()).toBe(jobId);
      }),
      run.dispatch,
    );
  });

  it.effect("retries a stage start the guest refuses while a conversation turn runs", () => {
    const run = cardRun();
    return withVmChain(
      Effect.gen(function* () {
        const sql = (yield* RelayDb).$client;
        yield* setupFlow;
        const { jobId: first } = yield* firstStage("7", "implement");
        yield* finishJob(run, first, "review");
        run.guest.busy = true;
        const second = yield* nextStage();
        yield* refreshWorkflowJob(second);
        expect(yield* jobRecord(second)).toMatchObject({
          status: "preparing",
          startAttempted: false,
          queueReason: { code: "environment_busy" },
          detail: "Waiting for the card's current conversation turn to finish.",
        });
        run.guest.busy = false;
        const starts = run.starts.length;
        yield* refreshWorkflowJob(second);
        expect(run.starts).toHaveLength(starts);
        yield* sql`UPDATE relay_workflow_jobs SET record=jsonb_set(record,'{queueReason,retryAt}','0')
          WHERE job_id=${second}`;
        yield* refreshWorkflowJob(second);
        expect(run.starts.at(-1)?.binding?.jobId).toBe(second);
        expect(yield* jobRecord(second)).toMatchObject({ startAttempted: true, queueReason: null });
      }),
      run.dispatch,
    );
  });

  it.effect("shows the card's workspace in the card read", () => {
    const run = cardRun();
    return withVmChain(
      Effect.gen(function* () {
        const sql = (yield* RelayDb).$client;
        const stages = yield* stagesOf;
        const waiting = yield* openCard("9");
        expect(yield* workspaceOf(waiting.cardId)).toBeNull();
        const { card, jobId } = yield* firstStage("7", stages.implement);
        const threadId = cardThreadId(card.cardId);
        const branch = cardBranchName(card.cardId);
        expect(yield* workspaceOf(card.cardId)).toEqual({
          threadId,
          branch,
          pullRequest: null,
          conversationJobId: null,
        });
        const pull = { operation: "open_pull_request", outcome: { pullRequestUrl } };
        yield* sql`INSERT INTO relay_workflow_vm_publications(job_id,action_id,record,card_id)
          VALUES (${jobId},'pr',${sql.json(pull)},${card.cardId})`;
        yield* finishJob(run, jobId, stages.done);
        expect(yield* workspaceOf(card.cardId)).toEqual({
          threadId,
          branch,
          pullRequest: { number: 12, url: pullRequestUrl },
          conversationJobId: jobId,
        });
      }),
      run.dispatch,
    );
  });
});
