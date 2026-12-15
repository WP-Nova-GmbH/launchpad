import { MessageId, type WorkflowOrigin } from "@t3tools/contracts";
import type {
  RepositoryWorkflow,
  WorkflowControlResult,
  WorkflowStageRoute,
} from "@t3tools/contracts/workflows";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { WorkflowRequest } from "./RepositoryWorkflowRunner.ts";
import { NOW, harness, request, test, workflow } from "./RepositoryWorkflowRunner.test-fixture.ts";
import { capacityFixture, prepareVmWorkflow } from "./RepositoryWorkflowRunner.vm-fixture.ts";
import * as Store from "./WorkflowRunStore.ts";

const boardOrigin: WorkflowOrigin = {
  kind: "board",
  organizationId: "org-1",
  repositoryId: "repo-1",
  workflowId: workflow.workflowId,
  boardId: "board",
  cardId: "card",
  visitId: "visit",
};
const routes: ReadonlyArray<WorkflowStageRoute> = [
  { stageId: "done", name: "Done", description: "Work that is finished.", isDefault: true },
  { stageId: "plan", name: "Plan", description: "", isDefault: false },
];
const planStep = {
  id: "plan",
  kind: "agent",
  title: "Plan",
  instruction: "Plan the change",
  modelSelection: null,
} as const;
const twoAgents: RepositoryWorkflow["definition"]["steps"] = [
  planStep,
  ...workflow.definition.steps,
];

const asBoard = (
  { userId: _userId, ...input }: WorkflowRequest,
  startFields: { routes?: ReadonlyArray<WorkflowStageRoute>; issueKey?: string } = {
    routes,
    issueKey: "ENG-7",
  },
): WorkflowRequest => ({
  ...input,
  origin: boardOrigin,
  control:
    input.control.operation === "start" ? { ...input.control, ...startFields } : input.control,
});

type Progress = NonNullable<WorkflowControlResult["progress"]>;
type CheckpointReply =
  | { readonly operation: "request_changes"; readonly text: string }
  | { readonly operation: "input"; readonly finish: true };

const fence = (info: string, value: unknown) =>
  ["```" + info, JSON.stringify(value), "```"].join("\n");
const routeTo = (route: string, reason = "Ready.") => fence("workflow-route", { route, reason });

const boardFixture = Effect.fnUntraced(function* (
  steps: RepositoryWorkflow["definition"]["steps"],
) {
  const fixture = yield* capacityFixture(steps, (start) => asBoard(start));
  const { h, binding, runner, workflowVm } = fixture;
  const status = asBoard(fixture.status);
  const finishTurn = Effect.fnUntraced(function* (...texts: ReadonlyArray<string>) {
    const turnId = yield* fixture.finalize("completed");
    yield* Ref.update(h.currentThread, (current) => ({
      ...current!,
      messages: [
        ...current!.messages,
        ...texts.map((text, index) => ({
          id: MessageId.make(`assistant:${turnId}:${index}`),
          role: "assistant" as const,
          text,
          turnId,
          streaming: false,
          createdAt: NOW,
          updatedAt: NOW,
        })),
      ],
    }));
    yield* runner.handle(status);
    yield* (yield* SqlClient.SqlClient)`UPDATE workflow_result_outbox SET status='acknowledged'
      WHERE job_id=${binding.jobId} AND json_extract(result_json,'$.turnId')=${turnId}`;
    return (yield* runner.handle(status)).progress!;
  });
  const reply = (progress: Progress, answer: CheckpointReply) =>
    runner.handle({
      ...asBoard({
        ...request(),
        workflowVm,
        control: {
          ...status.control,
          checkpointId: progress.checkpoint!.checkpointId,
          expectedRevision: progress.revision,
          ...answer,
        },
      }),
      requestedBy: "user-1",
    });
  return { ...fixture, status, finishTurn, reply };
});

const stepOf = (progress: Progress, stepId: string) =>
  progress.steps?.find((step) => step.stepId === stepId);

it.effect("refuses a board stage without a workflow VM or its routes", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const { fence, binding, start } = yield* prepareVmWorkflow(h);
      yield* fence.activate(binding);
      const runner = yield* h.newRunner;
      assert.include(yield* runner.handle(asBoard(request())), {
        outcome: "unavailable",
        detail: "Board stages run only on workflow VMs.",
      });
      assert.include(yield* runner.handle(asBoard(start, { issueKey: "ENG-7" })), {
        outcome: "invalid_configuration",
        detail: "A board stage needs its routes.",
      });
      assert.isEmpty(yield* h.starts);
    }),
  ),
);

it.effect("lists the stage's routes only in the last Agent step's prompt", () =>
  test(
    Effect.gen(function* () {
      const { h, finishTurn } = yield* boardFixture(twoAgents);
      const run = yield* (yield* Store.WorkflowRunStore).get("job-1");
      assert.deepEqual(run?.routes, routes);
      assert.equal(run?.issueKey, "ENG-7");
      assert.isNull(run?.userId);
      const [plan] = yield* h.starts;
      assert.include(plan!.message.text, "Plan the change");
      assert.notInclude(plan!.message.text, "workflow-route");
      assert.deepEqual(plan!.workflowOrigin, {
        kind: "automation",
        jobId: "job-1",
        workflowId: workflow.workflowId,
        workflowName: workflow.definition.name,
      });
      assert.isUndefined(plan!.author);
      yield* finishTurn();
      const implement = (yield* h.starts).at(-1)!;
      assert.include(implement.message.text, "Implement the change");
      assert.include(
        implement.message.text,
        "- Done (id: done), the default\n  Work that is finished.\n- Plan (id: plan)",
      );
      assert.include(implement.message.text, '```workflow-route\n{"route":"done"');
      assert.notInclude(implement.message.text, "conversation");
    }),
  ),
);

it.effect.each([
  { skip: { skipWhenNoQuestions: true } as const, says: "When a person ends the conversation" },
  { skip: {}, says: "Add no route block." },
])("tells a last Conversation step whether its route block counts", ({ skip, says }) =>
  test(
    Effect.gen(function* () {
      const conversation = {
        ...planStep,
        conversation: { role: "member" as const, ...skip },
      };
      const { h } = yield* boardFixture([conversation, workflow.definition.steps[1]!]);
      const [prompt] = yield* h.starts;
      assert.include(prompt!.message.text, "```workflow-question");
      assert.include(prompt!.message.text, says);
    }),
  ),
);

it.effect("keeps prompts without routes for runs that are not board stages", () =>
  test(
    Effect.gen(function* () {
      const { h } = yield* capacityFixture();
      const [prompt] = yield* h.starts;
      assert.notInclude(prompt!.message.text, "workflow-route");
      assert.deepEqual(prompt!.author, {
        userId: "user-1",
        displayName: null,
        imageUrl: null,
      });
    }),
  ),
);

it.effect("records the route and note on the last Agent step and replaces them on a re-run", () =>
  test(
    Effect.gen(function* () {
      const { h, runner, status, finishTurn, reply } = yield* boardFixture(twoAgents);
      const planned = yield* finishTurn(`Planned.\n${routeTo("plan")}`);
      assert.deepInclude(stepOf(planned, "plan"), { status: "completed" });
      assert.notProperty(stepOf(planned, "plan"), "route");
      assert.notProperty(stepOf(planned, "plan"), "handoffNote");
      const review = yield* finishTurn("Looking at the parser.", `Added it.\n${routeTo("done")}`);
      assert.equal(review.status, "awaiting_review");
      assert.deepInclude(stepOf(review, "agent"), {
        generation: 0,
        route: { kind: "chosen", stageId: "done", reason: "Ready." },
        handoffNote: "Added it.",
      });
      yield* reply(review, { operation: "request_changes", text: "Cover the edge cases." });
      yield* runner.handle(status);
      assert.include((yield* h.starts).at(-1)!.message.text, "Cover the edge cases.");
      const rerun = yield* finishTurn("Covered them.");
      assert.deepInclude(stepOf(rerun, "agent"), {
        generation: 1,
        route: { kind: "none" },
        handoffNote: "Covered them.",
      });
      assert.notProperty(stepOf(rerun, "plan"), "route");
    }),
  ),
);

it.effect("records the route of a Conversation the agent ends without questions", () =>
  test(
    Effect.gen(function* () {
      const conversation = {
        ...planStep,
        conversation: { role: "member" as const, skipWhenNoQuestions: true as const },
      };
      const { finishTurn } = yield* boardFixture([conversation, workflow.definition.steps[1]!]);
      const finished = fence("workflow-question", { finished: true });
      const progress = yield* finishTurn(`Nothing to ask.\n${finished}\n${routeTo("plan")}`);
      assert.deepInclude(stepOf(progress, "plan"), {
        endedByAgent: { reason: "Nothing to ask." },
        route: { kind: "chosen", stageId: "plan", reason: "Ready." },
        handoffNote: "Nothing to ask.",
      });
    }),
  ),
);

it.effect("records no route for a Conversation a person ends", () =>
  test(
    Effect.gen(function* () {
      const conversation = { ...planStep, conversation: { role: "member" as const } };
      const { finishTurn, reply } = yield* boardFixture([
        conversation,
        workflow.definition.steps[1]!,
      ]);
      const question = fence("workflow-question", {
        question: "Which export formats?",
        options: [{ label: "CSV" }, { label: "CSV and JSON" }],
      });
      const asked = yield* finishTurn(`I read the issue.\n${question}\n${routeTo("plan")}`);
      assert.equal(asked.status, "awaiting_input");
      const finished = yield* reply(asked, { operation: "input", finish: true });
      assert.deepInclude(stepOf(finished.progress!, "plan"), {
        status: "completed",
        route: { kind: "none" },
        handoffNote: "I read the issue.",
      });
    }),
  ),
);
