import * as NodeCrypto from "node:crypto";
import { expect } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import type {
  WorkflowControl,
  WorkflowJobProgress,
  WorkflowVmDispatchBinding,
} from "@t3tools/contracts/workflows";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { RelayDb } from "../db.ts";
import { refreshWorkflowJob } from "../jobs/WorkflowDispatcher.ts";
import {
  ThreadArtifactObjectError,
  ThreadArtifactObjectStorage,
} from "../threads/ThreadArtifactObjects.ts";
import { makeThreadDeletionStore } from "../threads/ThreadDeletionStore.ts";
import { makeThreadVmCapacityStore } from "../threads/ThreadVmCapacityStore.ts";
import { makeThreadVmProvisionStore } from "../threads/ThreadVmProvisionStore.ts";
import { admitRetiredCardDeletions } from "./CardVmClose.ts";
import { recordCardResult } from "./CardVmRecord.ts";
import { cardThreadId } from "./CardVmSql.ts";
import { cancelBoardJob } from "./StageJobs.ts";
import * as StageRuns from "./StageRuns.ts";
import { openCard, readCard } from "./test-board.ts";
import { agentStep, move, routeTo } from "./test-settle.ts";
import { bringUpVm, type DispatchJob } from "./test-vm.ts";

type Report = Omit<WorkflowJobProgress, "threadId" | "checkpoint" | "detail"> & {
  readonly detail?: string;
};

export type CardStart = {
  readonly control: WorkflowControl;
  readonly binding: WorkflowVmDispatchBinding | undefined;
};

const busyReply = {
  accepted: false,
  workflowResult: { protocol: 10, outcome: "busy", detail: null, progress: null },
} as const;

const invalidReply = (detail: string) =>
  ({
    accepted: false,
    workflowResult: { protocol: 10, outcome: "invalid_configuration", detail, progress: null },
  }) as const;

export const cardRun = () => {
  const reports = new Map<string, Report>();
  const starts: Array<CardStart> = [];
  const guest: { busy: boolean; refusesStart: string | null } = {
    busy: false,
    refusesStart: null,
  };
  const dispatch = ((input) =>
    Effect.sync(() => {
      const control = input.workflowControl!;
      if (control.operation === "start" && guest.busy) return busyReply;
      if (control.operation === "start" && guest.refusesStart)
        return invalidReply(guest.refusesStart);
      if (control.operation === "start") starts.push({ control, binding: input.workflowVmBinding });
      const threadId = ThreadId.make(
        input.workflowVmBinding?.threadId ?? `workflow:${input.jobId}`,
      );
      const report = reports.get(input.jobId);
      const progress: WorkflowJobProgress | null =
        control.operation === "start"
          ? { revision: 1, status: "preparing", threadId, detail: null, checkpoint: null }
          : report
            ? { ...report, threadId, detail: report.detail ?? null, checkpoint: null }
            : null;
      return {
        accepted: progress !== null,
        workflowResult: {
          protocol: 10,
          outcome: progress ? "accepted" : "missing",
          detail: null,
          progress,
        },
      } as const;
    })) satisfies DispatchJob;
  return { reports, starts, guest, dispatch };
};

export const firstStage = Effect.fnUntraced(function* (issueId: string, stageId: string) {
  const card = yield* move(yield* openCard(issueId), stageId);
  const [jobId] = (yield* StageRuns.sweep()).started;
  if (!jobId) throw new Error("A card entering a stage with steps starts a job.");
  yield* bringUpVm(jobId);
  yield* refreshWorkflowJob(jobId);
  return { card, jobId };
});

export const finishJob = Effect.fnUntraced(function* (
  run: ReturnType<typeof cardRun>,
  jobId: string,
  stageId: string,
) {
  run.reports.set(jobId, {
    revision: 2,
    status: "done",
    executionReleased: true,
    steps: [
      {
        stepId: agentStep.id,
        generation: 0,
        status: "completed",
        route: routeTo(stageId),
        handoffNote: "Done here.",
      },
    ],
  });
  return yield* refreshWorkflowJob(jobId);
});

export const nextStage = Effect.fnUntraced(function* () {
  const [jobId] = (yield* StageRuns.sweep()).started;
  if (!jobId) throw new Error("The card's next stage starts a job.");
  return jobId;
});

export const moveCardTo = Effect.fnUntraced(function* (cardId: string, stageId: string) {
  const card = yield* readCard(cardId);
  if (!card) throw new Error("The card exists.");
  return yield* move(card, stageId);
});

export const jobState = Effect.fnUntraced(function* (jobId: string) {
  const sql = (yield* RelayDb).$client;
  const [row] = yield* sql<{ status: string; detail: string | null; threadId: string | null }>`
    SELECT status, record->>'detail' AS detail, record#>>'{runtime,threadId}' AS "threadId"
    FROM relay_workflow_jobs WHERE job_id=${jobId}`;
  return row;
});

export const placementOf = Effect.fnUntraced(function* (threadId: string) {
  const sql = (yield* RelayDb).$client;
  const [row] = yield* sql<{ jobId: string | null; allocations: number }>`
    SELECT t.workflow_job_id AS "jobId", (SELECT count(*)::int FROM relay_thread_vm_allocations a
      WHERE a.thread_id=t.thread_id AND a.deleted_at IS NULL) AS allocations
    FROM relay_thread_placements t WHERE t.thread_id=${threadId}`;
  return row;
});

export const idleVm = Effect.fnUntraced(function* (allocationId: string) {
  const sql = (yield* RelayDb).$client;
  yield* sql`INSERT INTO relay_thread_vm_policies(organization_id) VALUES ('org') ON CONFLICT DO NOTHING`;
  yield* sql`INSERT INTO relay_thread_vm_activity(allocation_id,activity,observed_at,idle_since)
    VALUES (${allocationId},'idle',clock_timestamp(),clock_timestamp())
    ON CONFLICT (allocation_id) DO UPDATE SET activity='idle',observed_at=clock_timestamp(),
      idle_since=clock_timestamp()`;
});

export const pauseDue = Effect.fnUntraced(function* () {
  const sql = (yield* RelayDb).$client;
  return yield* makeThreadVmCapacityStore(sql).finishedVmDueToPause("host", undefined);
});

export const pauseVm = Effect.fnUntraced(function* (allocationId: string) {
  const sql = (yield* RelayDb).$client;
  yield* sql`UPDATE relay_thread_vm_allocations SET state='paused',native_paused_generation=1
    WHERE allocation_id=${allocationId}`;
  yield* sql`UPDATE relay_thread_vm_capacity SET state='released' WHERE allocation_id=${allocationId}`;
  yield* sql`INSERT INTO relay_thread_vm_pauses(allocation_id,operation_id,generation,phase)
    VALUES (${allocationId},${`${allocationId}-pause`},1,'completed')`;
});

export const loseVm = Effect.fnUntraced(function* (allocationId: string) {
  const sql = (yield* RelayDb).$client;
  yield* sql`UPDATE relay_thread_vm_allocations SET state='deleted',deleted_at=clock_timestamp()
    WHERE allocation_id=${allocationId}`;
  yield* sql`UPDATE relay_thread_vm_capacity SET state='released' WHERE allocation_id=${allocationId}`;
});

export const saveBackup = Effect.fnUntraced(function* (jobId: string) {
  const sql = (yield* RelayDb).$client;
  const backup = `${jobId}-backup`;
  yield* sql`INSERT INTO relay_thread_vm_backups
      (operation_id,allocation_id,generation,compute_ref,snapshot_name,snapshot_id,phase,source_receipt)
    VALUES (${backup},${jobId},1,${`sandbox-${jobId}`},${`launchpad-pause-${backup}`},'snapshot',
      'verified',${sql.json({ workflowCheckpoint: { jobId } })})`;
  return backup;
});

export const saveDisk = Effect.fnUntraced(function* (threadId: string, jobId: string) {
  const sql = (yield* RelayDb).$client;
  const backup = yield* saveBackup(jobId);
  yield* sql`INSERT INTO relay_thread_vm_saved_disks
      (operation_id,thread_id,backup_operation_id,generation,host_id,phase)
    VALUES (${`${jobId}-disk`},${threadId},${backup},1,'host','available')`;
});

export const cancelStageJob = Effect.fnUntraced(function* (jobId: string) {
  const sql = (yield* RelayDb).$client;
  yield* sql.withTransaction(
    cancelBoardJob(sql, jobId, { userId: "maintainer", detail: "The card moved on." }),
  );
  return yield* refreshWorkflowJob(jobId);
});

export const rejectVmCreate = Effect.fnUntraced(function* (threadId: string, allocationId: string) {
  const provisions = makeThreadVmProvisionStore((yield* RelayDb).$client);
  const claim = yield* provisions.claim("create-claim", "host", true);
  if (claim?.allocationId !== allocationId) throw new Error("The rebuilt VM waits to be created.");
  yield* provisions.beginCreate({
    allocationId,
    claimId: "create-claim",
    templateId: claim.templateId,
  });
  yield* provisions.rejectCreate({
    allocationId,
    operationId: allocationId,
    generation: 1,
    threadId,
    resourceKind: "organization_workflow",
  });
});

export const waitingAllocations = Effect.fnUntraced(function* () {
  const sql = (yield* RelayDb).$client;
  const rows = yield* sql<{ allocationId: string }>`SELECT allocation_id AS "allocationId"
    FROM relay_thread_vm_capacity WHERE state='waiting' ORDER BY position`;
  return rows.map(({ allocationId }) => allocationId);
});

export const releaseSlot = Effect.fnUntraced(function* (allocationId: string) {
  const sql = (yield* RelayDb).$client;
  yield* sql`UPDATE relay_thread_vm_capacity SET state='released'
    WHERE allocation_id=${allocationId} AND state IN ('reserved','started')`;
});

export const completeWake = Effect.fnUntraced(function* (allocationId: string) {
  const sql = (yield* RelayDb).$client;
  yield* sql`UPDATE relay_thread_vm_resumes SET phase='completed' WHERE allocation_id=${allocationId}`;
  yield* sql`UPDATE relay_thread_vm_capacity SET state='started',compute_ref=${`sandbox-${allocationId}`}
    WHERE allocation_id=${allocationId} AND kind='resume' AND state='reserved'`;
  yield* sql`UPDATE relay_thread_vm_allocations SET state='running',native_paused_generation=NULL
    WHERE allocation_id=${allocationId}`;
  yield* sql`UPDATE relay_workflow_vm_follow_ups SET operation_id=NULL,requested_at=NULL,
    open_until=clock_timestamp()+interval '1 minute' WHERE job_id=${allocationId}`;
});

export const pausedInDone = Effect.fnUntraced(function* (
  run: ReturnType<typeof cardRun>,
  issueId: string,
  stages: { readonly implement: string; readonly done: string },
) {
  const first = yield* firstStage(issueId, stages.implement);
  yield* finishJob(run, first.jobId, stages.done);
  yield* StageRuns.sweep();
  yield* pauseVm(first.jobId);
  return first;
});

export const setupOf = Effect.fnUntraced(function* (allocationId: string) {
  const sql = (yield* RelayDb).$client;
  const [row] = yield* sql<{ branch: string; revision: string; commitSha: string | null }>`
    SELECT s.branch, s.revision, p.workflow_snapshot->>'commitSha' AS "commitSha"
    FROM relay_thread_vm_setups s JOIN relay_thread_vm_provisions p USING(allocation_id)
    WHERE s.allocation_id=${allocationId}`;
  return row;
});

export const savePatch = Effect.fnUntraced(function* (
  objects: Map<string, Uint8Array>,
  latest: { readonly cardId: string; readonly jobId: string; readonly patch: string },
) {
  const sql = (yield* RelayDb).$client;
  const threadId = cardThreadId(latest.cardId);
  const bytes = new TextEncoder().encode(latest.patch);
  const resultId = NodeCrypto.randomUUID();
  const artifactId = NodeCrypto.randomUUID();
  const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
  const storageKey = `thread-artifacts/v1/${artifactId}`;
  objects.set(storageKey, bytes);
  yield* sql`INSERT INTO relay_thread_artifacts
      (artifact_id,thread_id,operation_id,kind,storage_key,sha256,size_bytes,state)
    VALUES (${artifactId},${threadId},${resultId},'workspace',${storageKey},${sha256},${bytes.length},'complete')`;
  const result = { resultId, patch: { artifactId, sha256, sizeBytes: bytes.length } };
  yield* sql`INSERT INTO relay_workflow_saved_results
      (result_id,job_id,thread_id,turn_id,revision,result,native_checkpoint_operation_id)
    VALUES (${resultId},${latest.jobId},${threadId},${`turn-${resultId}`},1,${sql.json(result)},'native')`;
  yield* recordCardResult(sql, latest.cardId, threadId, { jobId: latest.jobId, resultId });
  return resultId;
});

export const savedObjects = (objects: Map<string, Uint8Array>) =>
  Layer.mock(ThreadArtifactObjectStorage)({
    verify: () => Effect.undefined,
    read: (key) => {
      const bytes = objects.get(key);
      return bytes
        ? Effect.succeed(Stream.make(bytes))
        : Effect.fail(new ThreadArtifactObjectError({ operation: "missing" }));
    },
  });

export const deleteRetiredCardVm = Effect.fnUntraced(function* (threadId: string) {
  const sql = (yield* RelayDb).$client;
  expect(yield* admitRetiredCardDeletions(sql, "host")).toBe(1);
  yield* sql`UPDATE relay_thread_vm_allocations SET state='deleted',deleted_at=clock_timestamp()
    WHERE thread_id=${threadId}`;
  yield* sql`UPDATE relay_thread_vm_bindings SET deletion_endpoint_removed_at=clock_timestamp()
    WHERE thread_id=${threadId}`;
  yield* sql`UPDATE relay_thread_vm_capacity c SET state='released' FROM relay_thread_vm_allocations a
    WHERE a.allocation_id=c.allocation_id AND a.thread_id=${threadId}`;
  yield* sql`UPDATE relay_thread_vm_backups x SET phase='retired' FROM relay_thread_vm_allocations a
    WHERE a.allocation_id=x.allocation_id AND a.thread_id=${threadId}`;
  const store = makeThreadDeletionStore(sql);
  const claim = (yield* store.claim("host"))!;
  yield* store.clean(claim);
  expect(yield* store.finish(claim)).toBe(true);
});
