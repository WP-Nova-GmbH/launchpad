import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { RelaySecretBox } from "../auth/SecretBox.ts";
import { RelayDb } from "../db.ts";
import { refreshWorkflowJob } from "../jobs/WorkflowDispatcher.ts";
import {
  purgeOneReleasedWorkflowConfiguration,
  readWorkflowRunFollowUpConfiguration,
  readWorkflowRunReviewSecrets,
} from "../jobs/WorkflowRunConfiguration.ts";
import {
  expectMasks,
  file,
  original,
  restore,
  rotate,
  rotated,
} from "./test-card-configuration.ts";
import * as StageRuns from "./StageRuns.ts";
import { readCard } from "./test-board.ts";
import {
  cardRun,
  deleteRetiredCardVm,
  finishJob,
  firstStage,
  jobState,
  loseVm,
  moveCardTo,
  nextStage,
  saveDisk,
} from "./test-card-vm.ts";
import { databaseUrl } from "./test-fixture.ts";
import { setupFlow } from "./test-settle.ts";
import { bringUpVm, withVmChain } from "./test-vm.ts";

const decodePayload = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

describe.skipIf(!databaseUrl)("card disk configuration (PostgreSQL)", () => {
  it.effect(
    "keeps the installed values for three stages, including an older attach snapshot",
    () => {
      const run = cardRun();
      return withVmChain(
        Effect.gen(function* () {
          const sql = (yield* RelayDb).$client;
          yield* setupFlow;
          yield* rotate(0, original);
          const { jobId: first } = yield* firstStage("7", "plan");
          yield* finishJob(run, first, "implement");
          yield* rotate(1, rotated);
          const second = yield* nextStage();
          yield* refreshWorkflowJob(second);
          const binding = run.starts.at(-1)!.binding!;
          expect(binding.jobId).toBe(second);
          yield* expectMasks(binding, original);
          const box = yield* RelaySecretBox;
          const [copy] = yield* sql<{ payload: string }>`SELECT sealed_payload AS payload
        FROM relay_workflow_run_configurations WHERE job_id=${second}`;
          const opened = yield* box.open(copy!.payload);
          expect(yield* decodePayload(opened)).toMatchObject({
            jobId: second,
            sourceRevision: 1,
            files: [file(original)],
          });
          const legacy = yield* box.seal(opened.replace(original, rotated));
          yield* sql`UPDATE relay_workflow_run_configurations SET sealed_payload=${legacy} WHERE job_id=${second}`;
          yield* expectMasks(binding, original);
          yield* finishJob(run, second, "review");
          yield* rotate(2, "another-synthetic-secret");
          const third = yield* nextStage();
          yield* refreshWorkflowJob(third);
          expect(run.starts.at(-1)?.binding?.jobId).toBe(third);
          yield* expectMasks(run.starts.at(-1)!.binding!, original);
          expect(yield* purgeOneReleasedWorkflowConfiguration(sql, "host")).toBe(false);
        }),
        run.dispatch,
      );
    },
  );

  it.effect("follows two verified restores and rejects a broken source link", () => {
    const run = cardRun();
    return withVmChain(
      Effect.gen(function* () {
        const sql = (yield* RelayDb).$client;
        const box = yield* RelaySecretBox;
        yield* setupFlow;
        yield* rotate(0, original);
        const { jobId: first } = yield* firstStage("7", "plan");
        yield* finishJob(run, first, "implement");
        yield* rotate(1, rotated);
        const second = yield* nextStage();
        yield* refreshWorkflowJob(second);
        const source = run.starts.at(-1)!.binding!;
        expect(source.jobId).toBe(second);
        yield* sql`UPDATE relay_workflow_run_configurations SET sealed_payload=NULL WHERE job_id=${second}`;
        yield* saveDisk(source.threadId, first);
        const middle = yield* restore(source, first + "-disk");
        const last = yield* restore(middle, first + "-disk");
        const read = readWorkflowRunReviewSecrets(sql, box, last);
        expect(Redacted.value(yield* read)).toEqual([original]);
        expect((yield* readWorkflowRunFollowUpConfiguration(sql, box, last)).files).toEqual([
          file(original),
        ]);
        yield* sql`UPDATE relay_thread_vm_restores SET bootstrap_receipt=
        jsonb_set(bootstrap_receipt,'{source,operationId}','"another-job"')
        WHERE operation_id=${middle.operationId}`;
        expect((yield* Effect.flip(read)).reason).toBe("unavailable");
      }),
      run.dispatch,
    );
  });

  it.effect(
    "holds a stage if the original snapshot is gone instead of reading current settings",
    () => {
      const run = cardRun();
      return withVmChain(
        Effect.gen(function* () {
          const sql = (yield* RelayDb).$client;
          yield* setupFlow;
          yield* rotate(0, original);
          const { jobId: first } = yield* firstStage("7", "plan");
          yield* finishJob(run, first, "implement");
          yield* rotate(1, rotated);
          yield* sql`UPDATE relay_workflow_run_configurations SET sealed_payload=NULL WHERE job_id=${first}`;
          const second = yield* nextStage();
          yield* refreshWorkflowJob(second);
          expect(yield* jobState(second)).toMatchObject({
            status: "queued",
            detail: expect.stringContaining("configuration"),
          });
          expect(run.starts).toHaveLength(1);
        }),
        run.dispatch,
      );
    },
  );

  it.effect("takes current settings on reset even when a prior disk used the same thread", () => {
    const run = cardRun();
    return withVmChain(
      Effect.gen(function* () {
        const { done } = yield* setupFlow;
        yield* rotate(0, original);
        const { card, jobId } = yield* firstStage("7", "review");
        yield* finishJob(run, jobId, done.stageId);
        yield* rotate(1, rotated);
        yield* StageRuns.resetPersonCard({
          cardId: card.cardId,
          expectedRevision: (yield* readCard(card.cardId))!.revision,
          userId: "maintainer",
        });
        yield* moveCardTo(card.cardId, "implement");
        const next = yield* nextStage();
        yield* refreshWorkflowJob(next);
        yield* deleteRetiredCardVm(run.starts[0]!.binding!.threadId);
        yield* refreshWorkflowJob(next);
        yield* bringUpVm(next);
        yield* refreshWorkflowJob(next);
        expect(run.starts.at(-1)?.binding?.allocationId).toBe(next);
        yield* expectMasks(run.starts.at(-1)!.binding!, rotated);
      }),
      run.dispatch,
    );
  });

  it.effect("retains masks through disk retention and purges them after expiry", () => {
    const run = cardRun();
    return withVmChain(
      Effect.gen(function* () {
        const sql = (yield* RelayDb).$client;
        const { done } = yield* setupFlow;
        yield* rotate(0, original);
        const { jobId } = yield* firstStage("7", "review");
        yield* finishJob(run, jobId, done.stageId);
        const binding = run.starts[0]!.binding!;
        yield* saveDisk(binding.threadId, jobId);
        yield* loseVm(jobId);
        const purge = purgeOneReleasedWorkflowConfiguration(sql, "host");
        expect(yield* purge).toBe(false);
        yield* sql`UPDATE relay_thread_vm_backups SET phase='retired' WHERE allocation_id=${jobId}`;
        expect(yield* purge).toBe(false);
        yield* sql`UPDATE relay_thread_vm_saved_disks SET phase='expired' WHERE thread_id=${binding.threadId}`;
        expect(yield* purge).toBe(true);
        const secrets = readWorkflowRunReviewSecrets(sql, yield* RelaySecretBox, binding);
        expect((yield* Effect.flip(secrets)).reason).toBe("unavailable");
      }),
      run.dispatch,
    );
  });
});
