import { MessageId } from "@t3tools/contracts";
import {
  WORKFLOW_CONVERSATION_FINISH,
  WORKFLOW_CONVERSATION_ROUND_LIMIT,
  WORKFLOW_RESPONSE_SUMMARY_TEXT_LIMIT,
  type RepositoryWorkflow,
  type WorkflowControlResult,
} from "@t3tools/contracts/workflows";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { OrganizationSkillDelivery } from "../relay/OrganizationSkillDelivery.ts";
import type { WorkflowRequest } from "./RepositoryWorkflowRunner.ts";
import * as Store from "./WorkflowRunStore.ts";
import {
  NOW,
  admitMachineRun,
  control,
  harness,
  request,
  test,
  workflow,
} from "./RepositoryWorkflowRunner.test-fixture.ts";

type Progress = NonNullable<WorkflowControlResult["progress"]>;

const conversationWorkflow = (skipWhenNoQuestions = false): RepositoryWorkflow => ({
  ...workflow,
  definition: {
    ...workflow.definition,
    steps: [
      {
        id: "plan",
        kind: "agent",
        title: "Grill the issue",
        instruction: "Interview the person about the issue",
        modelSelection: null,
        conversation: { role: "member", ...(skipWhenNoQuestions ? { skipWhenNoQuestions } : {}) },
      },
      workflow.definition.steps[0]!,
      { id: "review", kind: "review", title: "Review", role: "maintainer", reworkStepId: "plan" },
    ],
  },
});
const start = (skipWhenNoQuestions = false): WorkflowRequest => ({
  ...request(),
  control: {
    ...request().control,
    operation: "start",
    workflow: conversationWorkflow(skipWhenNoQuestions),
  },
});
const respond = (
  progress: Progress,
  answer: { operation: "input" | "request_changes"; text: string } | { finish: true },
): WorkflowRequest => {
  const binding = {
    ...control("status").control,
    checkpointId: progress.checkpoint!.checkpointId,
    expectedRevision: progress.revision,
  };
  return {
    ...request(),
    control:
      "finish" in answer
        ? { ...binding, operation: "input", finish: true }
        : answer.operation === "input"
          ? { ...binding, operation: "input", text: answer.text }
          : { ...binding, operation: "request_changes", text: answer.text },
  };
};
const finish = { finish: true } as const;
const answer = (text: string) => ({ operation: "input" as const, text });

/** Completes the latest prompt with the agent's messages in that turn. */
const agentSays = Effect.fn(function* (
  h: Effect.Success<typeof harness>,
  ...texts: ReadonlyArray<string>
) {
  yield* h.completeCurrent;
  yield* Ref.update(h.currentThread, (current) => {
    const turnId = current!.latestTurn!.turnId;
    return {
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
    };
  });
});
const questionBlock = (question: string) =>
  [
    "```workflow-question",
    JSON.stringify({ question, options: [{ label: "Yes" }, { label: "No" }], recommended: 1 }),
    "```",
  ].join("\n");
const finishedBlock = ["```workflow-question", '{"finished": true}', "```"].join("\n");

it.effect("asks one question per round and carries on after the closing question", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      yield* admitMachineRun(h, runner, start());
      const first = (yield* h.starts)[0]!;
      assert.include(first.message.text, "Interview the person about the issue");
      assert.include(first.message.text, "workflow-question");
      yield* agentSays(
        h,
        `Archived rows are hidden.\n\n${questionBlock("Include archived rows?")}`,
      );
      const asked = (yield* runner.handle(control("status"))).progress!;
      assert.strictEqual(asked.status, "awaiting_input");
      assert.deepInclude(asked.checkpoint, {
        kind: "input",
        stepId: "plan",
        question: "Include archived rows?",
        details: "Archived rows are hidden.",
        recommended: 1,
        role: "member",
        options: [
          { label: "Yes", description: "" },
          { label: "No", description: "" },
        ],
      });

      // Someone other than the run's starter answers.
      const reply = { ...respond(asked, answer("Exclude archived rows")), requestedBy: "bob" };
      assert.strictEqual((yield* runner.handle(reply)).outcome, "accepted");
      assert.strictEqual((yield* runner.handle(reply)).outcome, "accepted");
      const starts = yield* h.starts;
      assert.lengthOf(starts, 2);
      assert.strictEqual(starts[0]!.author?.userId, "user-1");
      assert.strictEqual(starts[1]!.message.messageId, "workflow:job-1:step:plan:0:round:1:prompt");
      assert.include(starts[1]!.message.text, "Answer:\nExclude archived rows");
      // The provider's shared-thread label tells the agent who answered.
      assert.strictEqual(starts[1]!.author?.userId, "bob");
      assert.notInclude(starts[1]!.message.text, "Interview the person about the issue");
      assert.isUndefined(starts[1]!.bootstrap);

      yield* agentSays(h, `We agreed on CSV only.\n${finishedBlock}`);
      const closing = (yield* runner.handle(control("status"))).progress!;
      assert.strictEqual(closing.round, 1);
      const checkpoint = closing.checkpoint!;
      if (checkpoint.kind !== "input") throw new Error("Expected the closing question");
      assert.strictEqual(checkpoint.checkpointId, "workflow:job-1:checkpoint:plan:0:round:1");
      assert.isTrue(checkpoint.closing);
      assert.strictEqual(checkpoint.question, "Planning looks finished. Carry on to “Implement”?");
      assert.strictEqual(checkpoint.details, "We agreed on CSV only.");
      assert.strictEqual(checkpoint.options![0]!.value, WORKFLOW_CONVERSATION_FINISH);

      assert.strictEqual((yield* runner.handle(respond(closing, finish))).outcome, "accepted");
      assert.strictEqual((yield* runner.handle(respond(closing, finish))).outcome, "accepted");
      assert.lengthOf(yield* h.starts, 3);
      const implement = (yield* h.starts)[2]!;
      assert.include(implement.message.text, "Implement the change");
      // Conversation answers stay in the thread instead of the job context.
      assert.notInclude(implement.message.text, "Exclude archived rows");
      const saved = (yield* (yield* Store.WorkflowRunStore).get("job-1"))!;
      assert.strictEqual(
        saved.sequence!.completed[0]!.checkpoint!.turnId,
        checkpoint.result!.turnId,
      );
      assert.isNull(saved.sequence!.responses.at(-1)!.text);

      yield* h.completeCurrent;
      const review = (yield* runner.handle(control("status"))).progress!;
      assert.strictEqual(review.checkpoint!.stepId, "review");
      yield* runner.handle(
        respond(review, { operation: "request_changes", text: "Ask about email exports" }),
      );
      const rework = (yield* h.starts)[3]!;
      assert.strictEqual(rework.message.messageId, "workflow:job-1:step:plan:1:prompt");
      assert.include(rework.message.text, "Interview the person about the issue");
      assert.include(rework.message.text, "Ask about email exports");
      yield* agentSays(h, questionBlock("Email exports too?"));
      const again = (yield* runner.handle(control("status"))).progress!;
      assert.isUndefined(again.round);
      assert.strictEqual(again.checkpoint!.checkpointId, "workflow:job-1:checkpoint:plan:1");
    }),
  ),
);

it.effect.each([true, false])(
  "lets an agent without questions skip the step only when allowed (%s)",
  (skipWhenNoQuestions) =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner;
        yield* admitMachineRun(h, runner, start(skipWhenNoQuestions));
        yield* agentSays(h, `The issue names the exact label.\n${finishedBlock}`);
        const progress = (yield* runner.handle(control("status"))).progress!;
        if (skipWhenNoQuestions) {
          assert.lengthOf(yield* h.starts, 2);
          assert.deepStrictEqual(progress.steps![0]!.endedByAgent, {
            reason: "The issue names the exact label.",
          });
        } else {
          assert.strictEqual(progress.status, "awaiting_input");
          assert.isTrue(progress.checkpoint!.kind === "input" && progress.checkpoint!.closing);
          assert.lengthOf(yield* h.starts, 1);
        }
      }),
    ),
);

it.effect("shows unstructured replies as free text and limits answers but not ending", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      yield* admitMachineRun(h, runner, start());
      yield* agentSays(h, "What should happen with exports by email?");
      const asked = (yield* runner.handle(control("status"))).progress!;
      assert.deepInclude(asked.checkpoint, {
        question: "Reply to the agent.",
        details: "What should happen with exports by email?",
      });
      assert.notProperty(asked.checkpoint, "options");

      const store = yield* Store.WorkflowRunStore;
      const run = (yield* store.get("job-1"))!;
      yield* store.save({
        ...run,
        sequence: {
          ...run.sequence!,
          responses: Array.from({ length: WORKFLOW_CONVERSATION_ROUND_LIMIT }, (_, index) => ({
            checkpointId: `earlier-${index}`,
            stepId: "plan",
            generation: 0,
            operation: "input" as const,
            userId: "user-1",
            text: `answer ${index}`,
            createdAt: NOW,
          })),
        },
      });
      const limited = (yield* runner.handle(control("status"))).progress!;
      const refused = yield* runner.handle(respond(limited, answer("One more")));
      assert.strictEqual(refused.outcome, "conflict");
      assert.include(refused.detail!, "answer limit");
      assert.strictEqual((yield* runner.handle(respond(limited, finish))).outcome, "accepted");
      assert.include((yield* h.starts)[1]!.message.text, "Implement the change");
    }),
  ),
);

it.effect("refuses ending a plain Input step as if it were a conversation", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      const input = (yield* admitMachineRun(h, runner, {
        ...request(),
        control: {
          ...request().control,
          operation: "start",
          workflow: {
            ...workflow,
            definition: {
              ...workflow.definition,
              steps: [
                { id: "brief", kind: "input", title: "Brief", question: "Goal?", role: "member" },
                ...workflow.definition.steps,
              ],
            },
          },
        },
      })).progress!;
      assert.strictEqual(input.status, "awaiting_input");
      assert.strictEqual((yield* runner.handle(respond(input, finish))).outcome, "conflict");
      assert.lengthOf(yield* h.starts, 0);
    }),
  ),
);

it.effect("reads a question asked before the agent's last message in the turn", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      yield* admitMachineRun(h, runner, start());
      yield* agentSays(
        h,
        "Let me read the export code first.",
        `Archived rows are hidden.\n\n${questionBlock("Include archived rows?")}`,
        "Recorded the hidden rows in CONTEXT.md.",
      );
      const asked = (yield* runner.handle(control("status"))).progress!;
      assert.deepInclude(asked.checkpoint, {
        question: "Include archived rows?",
        details: "Archived rows are hidden.\n\nRecorded the hidden rows in CONTEXT.md.",
        options: [
          { label: "Yes", description: "" },
          { label: "No", description: "" },
        ],
      });
    }),
  ),
);

it.effect("keeps only the latest answer whole in the run record", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      const store = yield* Store.WorkflowRunStore;
      const long = (label: string) =>
        `${label} ${"x".repeat(WORKFLOW_RESPONSE_SUMMARY_TEXT_LIMIT)}`;
      const summary = (label: string) => long(label).slice(0, WORKFLOW_RESPONSE_SUMMARY_TEXT_LIMIT);
      const stored = store
        .get("job-1")
        .pipe(Effect.map((run) => run!.sequence!.responses.map((response) => response.text)));
      yield* admitMachineRun(h, runner, start());
      yield* agentSays(h, questionBlock("Include archived rows?"));
      const first = (yield* runner.handle(control("status"))).progress!;
      yield* runner.handle(respond(first, answer(long("first"))));
      assert.include((yield* h.starts)[1]!.message.text, long("first"));

      yield* agentSays(h, questionBlock("Email exports too?"));
      const second = (yield* runner.handle(control("status"))).progress!;
      const reply = respond(second, answer(long("second")));
      yield* runner.handle(reply);
      // The agent's thread has the earlier answer; a retry of the latest still matches.
      assert.deepStrictEqual(yield* stored, [summary("first"), long("second")]);
      assert.strictEqual((yield* runner.handle(reply)).outcome, "accepted");

      yield* agentSays(h, finishedBlock);
      const closing = (yield* runner.handle(control("status"))).progress!;
      yield* runner.handle(respond(closing, finish));
      assert.deepStrictEqual(yield* stored, [summary("first"), summary("second"), null]);
    }),
  ),
);

it.effect("keeps skills from a rework request for every answer", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner.pipe(
        Effect.provideService(OrganizationSkillDelivery, {
          stage: ({ names }) =>
            Effect.succeed(names.map((name) => ({ name, path: `/pinned/${name}/SKILL.md` }))),
          authorizePaths: () => Effect.void,
          canReadStagedFile: () => Effect.succeed(false),
          release: () => Effect.void,
          releaseThread: () => Effect.void,
        }),
      );
      yield* admitMachineRun(h, runner, start());
      yield* agentSays(h, finishedBlock);
      const closing = (yield* runner.handle(control("status"))).progress!;
      yield* runner.handle(respond(closing, finish));
      yield* h.completeCurrent;
      const review = (yield* runner.handle(control("status"))).progress!;
      const changes = respond(review, { operation: "request_changes", text: "Ask about email" });
      assert(changes.control.operation === "request_changes");
      yield* runner.handle({
        ...changes,
        control: { ...changes.control, organizationSkills: ["exports"] },
      });
      yield* agentSays(h, questionBlock("Email exports too?"));
      const asked = (yield* runner.handle(control("status"))).progress!;
      yield* runner.handle(respond(asked, answer("Yes")));
      assert.deepStrictEqual(
        (yield* h.starts).map((command) =>
          command.message.organizationSkillPaths?.map((skill) => skill.name),
        ),
        [[], [], ["exports"], ["exports"]],
      );
    }),
  ),
);
