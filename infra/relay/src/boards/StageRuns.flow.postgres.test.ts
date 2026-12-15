import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import type { WorkflowControl, WorkflowJobProgress } from "@t3tools/contracts/workflows";
import * as Effect from "effect/Effect";
import { RelayDb } from "../db.ts";
import { refreshWorkflowJob } from "../jobs/WorkflowDispatcher.ts";
import * as BoardCards from "./BoardCards.ts";
import * as StageRuns from "./StageRuns.ts";
import { openCard, readCard, visitsOf } from "./test-board.ts";
import { databaseUrl } from "./test-fixture.ts";
import { agentStep, currentVisit, move, routeTo, setupFlow } from "./test-settle.ts";
import { vmSettings } from "./test-stage.ts";
import { bringUpVm, type DispatchJob, vmThread, withVmChain } from "./test-vm.ts";

type Report = Omit<WorkflowJobProgress, "threadId" | "checkpoint" | "detail"> & {
  readonly detail?: string;
};

const progressOf = (
  control: WorkflowControl,
  thread: string,
  report: Report | undefined,
): WorkflowJobProgress | null => {
  const threadId = ThreadId.make(thread);
  if (control.operation === "start")
    return { revision: 1, status: "preparing", threadId, detail: null, checkpoint: null };
  return report ? { ...report, threadId, detail: report.detail ?? null, checkpoint: null } : null;
};

const scriptedRunner = (reports: Map<string, Report>, controls: Array<WorkflowControl>) =>
  ((input) =>
    Effect.sync(() => {
      const control = input.workflowControl!;
      controls.push(control);
      const thread = input.workflowVmBinding?.threadId ?? vmThread(input.jobId);
      const progress = progressOf(control, thread, reports.get(input.jobId));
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

const startOnVm = Effect.fnUntraced(function* (attach = false) {
  const { started } = yield* StageRuns.sweep();
  const [jobId] = started;
  if (!jobId || started.length !== 1) throw new Error("One stage job starts.");
  if (attach) yield* refreshWorkflowJob(jobId);
  else yield* bringUpVm(jobId);
  yield* refreshWorkflowJob(jobId);
  return jobId;
});

const instructionOf = Effect.fnUntraced(function* (jobId: string) {
  const sql = (yield* RelayDb).$client;
  const [row] = yield* sql<{ instruction: string }>`
    SELECT record->>'instruction' AS instruction FROM relay_workflow_jobs WHERE job_id=${jobId}`;
  return row?.instruction ?? "";
});

describe.skipIf(!databaseUrl)("a card's trip through stage jobs (PostgreSQL)", () => {
  it.effect(
    "routes Implement to Review with its note, stops on a failed Review, and reruns it",
    () => {
      const reports = new Map<string, Report>();
      const controls: Array<WorkflowControl> = [];
      const report = (jobId: string, value: Report) =>
        Effect.sync(() => reports.set(jobId, value)).pipe(
          Effect.andThen(refreshWorkflowJob(jobId)),
        );
      return withVmChain(
        Effect.gen(function* () {
          yield* setupFlow;
          const card = yield* move(yield* openCard("7"), "implement");
          const implementJob = yield* startOnVm();
          expect(controls.filter(({ operation }) => operation === "start")).toMatchObject([
            { issueKey: "ENG-7", routes: [{ stageId: "review" }, { stageId: "plan" }] },
          ]);
          const finished = yield* report(implementJob, {
            revision: 2,
            status: "done",
            executionReleased: true,
            steps: [
              {
                stepId: agentStep.id,
                generation: 0,
                status: "completed",
                route: routeTo("review", "Ready for review."),
                handoffNote: "Added the parser.",
              },
            ],
          });
          expect(finished?.status).toBe("done");

          const reviewJob = yield* startOnVm(true);
          expect(yield* readCard(card.cardId)).toMatchObject({ stageId: "review", stop: null });
          expect((yield* visitsOf(card.cardId)).slice(-2)).toMatchObject([
            { stageName: "Implement", active: false },
            {
              stageName: "Review",
              active: true,
              entry: { by: "agent", reason: "Ready for review." },
            },
          ]);
          expect(yield* instructionOf(reviewJob)).toContain("Added the parser.");

          yield* report(reviewJob, {
            revision: 2,
            status: "failed",
            executionReleased: true,
            detail: "The tests failed.",
          });
          expect((yield* StageRuns.sweep()).settled).toEqual([reviewJob]);
          const stopped = yield* readCard(card.cardId);
          expect(stopped).toMatchObject({
            stageId: "review",
            stop: { reason: "job_failed", detail: "The tests failed." },
          });

          yield* BoardCards.requestRun(card.cardId, stopped?.revision ?? 0);
          const rerun = yield* startOnVm(true);
          expect(rerun).not.toBe(reviewJob);
          expect(yield* readCard(card.cardId)).toMatchObject({ stageId: "review", stop: null });
          expect(yield* currentVisit(card.cardId)).toMatchObject({ jobId: rerun, jobCount: 2 });
        }),
        scriptedRunner(reports, controls),
        { ...vmSettings, maxRunningVms: 3 },
      );
    },
  );
});
