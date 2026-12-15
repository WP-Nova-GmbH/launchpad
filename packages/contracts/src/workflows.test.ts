import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { EnvironmentId, ProjectId } from "./baseSchemas.ts";
import {
  WorkflowDefinition,
  RepositoryWorkflowJob,
  WorkflowControl,
  WorkflowAgentMessageQuery,
  WorkflowInvalidError,
  WorkflowJobPageQuery,
  WorkflowRuntime,
  RespondToWorkflowJob,
  WORKFLOW_HANDOFF_NOTE_LIMIT,
  WORKFLOW_MAX_STAGE_ROUTES,
  WORKFLOW_ROUTE_REASON_LIMIT,
  WorkflowStageRoutes,
  WorkflowStepProgress,
  resolveWorkflowCommitSubject,
  workflowAgentPromptId,
  workflowUsesConversationSteps,
  workflowZones,
  type WorkflowStep,
} from "./workflows.ts";
const decodeProgress = Schema.decodeUnknownSync(WorkflowStepProgress);
const isDefinition = Schema.is(WorkflowDefinition);
const isResponse = Schema.is(RespondToWorkflowJob);
const isRuntime = Schema.is(WorkflowRuntime);
const agent: WorkflowStep = {
  id: "implement",
  kind: "agent",
  title: "Implement",
  instruction: "Implement",
  modelSelection: null,
};
const review: WorkflowStep = { id: "review", kind: "review", title: "Review", role: "maintainer" };
const input: WorkflowStep = {
  id: "input",
  kind: "input",
  title: "Input",
  question: "What next?",
  role: "member",
};
const definition = (steps: ReadonlyArray<WorkflowStep>) => ({
  name: "Workflow",
  target: {
    kind: "machine" as const,
    environmentId: EnvironmentId.make("env"),
    projectId: ProjectId.make("project"),
  },
  steps,
});
describe("workflow boundaries", () => {
  it("validates Push commit subjects and expands frozen run metadata", () => {
    const push = { id: "push", kind: "action", title: "Push branch", action: "push" } as const;
    const template = "fix({{issueKey}}): update {{workflowName}}";
    const vmDefinition = (commitSubject: string) => ({
      ...definition([agent, { ...push, commitSubject }]),
      target: { kind: "vm" as const, baseBranch: null },
    });
    expect(isDefinition(vmDefinition(template))).toBe(true);
    expect(isDefinition(vmDefinition("🧪".repeat(100)))).toBe(true);
    expect(isDefinition(definition([agent, { ...push, commitSubject: template }]))).toBe(false);
    for (const invalid of ["fix({{issue}}): update", "first line\nsecond line", "a".repeat(101)])
      expect(isDefinition(vmDefinition(invalid))).toBe(false);
    expect(resolveWorkflowCommitSubject(undefined, "Ship", undefined)).toBe("chore: update Ship");
    expect(resolveWorkflowCommitSubject(template, "Ship", "WP-331")).toBe(
      "fix(WP-331): update Ship",
    );
    expect(resolveWorkflowCommitSubject(template, "Ship", undefined)).toBeNull();
    expect(
      resolveWorkflowCommitSubject("{{workflowName}} {{issueKey}}", "a".repeat(100), "WP-331"),
    ).toBe(`${"a".repeat(100)} WP-331`);
    const decodeControl = Schema.decodeUnknownSync(WorkflowControl);
    expect(
      decodeControl({
        organizationId: "org",
        repositoryId: "repo",
        projectId: "project",
        operation: "start",
        workflow: {
          workflowId: "ship",
          organizationId: "org",
          repositoryId: "repo",
          revision: 1,
          definition: vmDefinition(template),
          archived: false,
          createdAt: "now",
          updatedAt: "now",
        },
        runtime: { kind: "vm", threadId: "thread" },
        issueKey: "WP-331",
      }),
    ).toMatchObject({ issueKey: "WP-331", workflow: { definition: vmDefinition(template) } });
  });

  it("round-trips VM start failures and accepts errors from older relays", () => {
    const decode = Schema.decodeUnknownSync(WorkflowInvalidError);
    const encode = Schema.encodeSync(WorkflowInvalidError);
    const legacy = { _tag: "WorkflowInvalidError", message: "Could not start workflow." };
    for (const error of [
      legacy,
      { ...legacy, vmStartFailure: { kind: "github-access-missing" } },
      {
        ...legacy,
        vmStartFailure: {
          kind: "github-access-missing",
          permission: "contents-read",
          repository: "acme/project",
        },
      },
      {
        ...legacy,
        vmStartFailure: { kind: "base-branch-unavailable", branch: null },
        vmStartFailureRevision: 3,
      },
      { ...legacy, vmStartFailure: { kind: "github-verification-temporary" } },
    ]) {
      expect(encode(decode(error))).toEqual(error);
    }
  });

  it("separates a VM's saved branch intent from a machine execution binding", () => {
    expect(isDefinition({ ...definition([agent]), target: { kind: "vm", baseBranch: null } })).toBe(
      true,
    );
    expect(
      isDefinition({ ...definition([agent]), target: { kind: "vm", baseBranch: "release" } }),
    ).toBe(true);
    expect(
      isDefinition({
        name: "Legacy wire shape",
        environmentId: "env",
        projectId: "project",
        steps: [agent],
      }),
    ).toBe(false);
    expect(isRuntime({ kind: "machine", environmentId: "env" })).toBe(false);
    expect(isRuntime({ kind: "vm", environmentId: "env", projectId: "project" })).toBe(false);
    expect(isRuntime({ kind: "vm", threadId: "thread" })).toBe(true);
  });
  it("accepts repeated kinds with stable IDs, Input first, and an explicit earlier rework target", () => {
    expect(
      isDefinition(
        definition([
          input,
          agent,
          { ...agent, id: "verify" },
          { ...review, reworkStepId: agent.id },
        ]),
      ),
    ).toBe(true);
    expect(isDefinition(definition([agent]))).toBe(true);
  });
  it("rejects duplicate IDs, a Review without a result, and invalid rework targets", () => {
    for (const steps of [
      [agent, agent],
      [review, agent],
      [input],
      [agent, { ...review, reworkStepId: input.id }],
      [agent, { ...review, reworkStepId: "later" }, { ...agent, id: "later" }],
    ])
      expect(isDefinition(definition(steps))).toBe(false);
  });
  it("requires revision-bound nonempty human input and rejects full-access Agents", () => {
    expect(
      isResponse({
        operation: "input",
        checkpointId: "cp",
        expectedRevision: 1,
        text: "",
      }),
    ).toBe(false);
    expect(
      isResponse({
        operation: "request_changes",
        checkpointId: "cp",
        text: "fix",
      }),
    ).toBe(false);
    expect(
      isDefinition({ ...definition([agent]), steps: [{ ...agent, runtimeMode: "full-access" }] }),
    ).toBe(false);
  });
  it("groups adjacent Agents and preserves every human boundary through reordering", () => {
    const second = { ...agent, id: "verify" };
    expect(
      workflowZones([agent, second, input, review, { ...agent, id: "finish" }]).map((zone) =>
        zone.map((step) => step.id),
      ),
    ).toEqual([["implement", "verify"], ["input"], ["review"], ["finish"]]);
    expect(
      workflowZones([agent, input, second, review]).map((zone) => zone.map((step) => step.id)),
    ).toEqual([["implement"], ["input"], ["verify"], ["review"]]);
  });
});

describe("Conversation steps", () => {
  const conversation: WorkflowStep = {
    ...agent,
    id: "plan",
    conversation: { role: "member", skipWhenNoQuestions: true },
  };

  it("give every round its own prompt and keep round 0 unchanged", () => {
    expect(workflowAgentPromptId("job", "plan", 0, false)).toBe("workflow:job:prompt");
    expect(workflowAgentPromptId("job", "plan", 0, false, 0, 0)).toBe("workflow:job:prompt");
    expect(workflowAgentPromptId("job", "plan", 2, true, 0, 3)).toBe(
      "workflow:job:step:plan:2:round:3:prompt",
    );
    expect(workflowAgentPromptId("job", "plan", 2, true, 1, 3)).toBe(
      "workflow:job:step:plan:2:round:3:retry:1:prompt",
    );
  });

  it("form their own human zone between automatic steps", () => {
    expect(isDefinition(definition([conversation, agent, review]))).toBe(true);
    expect(workflowUsesConversationSteps(definition([conversation, agent]))).toBe(true);
    expect(workflowUsesConversationSteps(definition([agent, review]))).toBe(false);
    expect(
      workflowZones([agent, conversation, { ...agent, id: "build" }]).map((zone) =>
        zone.map((step) => step.id),
      ),
    ).toEqual([["implement"], ["plan"], ["build"]]);
  });

  it("accept Done only without answer text", () => {
    const done = { operation: "input", checkpointId: "question", expectedRevision: 4 };
    expect(isResponse({ ...done, finish: true })).toBe(true);
    expect(isResponse({ ...done, text: "Yes" })).toBe(true);
    expect(isResponse(done)).toBe(false);
    expect(isResponse({ ...done, finish: false })).toBe(false);
  });
});

it("requires stable identity and a nonnegative revision for manual workflow controls", () => {
  for (const operation of ["pause", "resume"] as const) {
    expect(isResponse({ operation, controlId: "intent", expectedRevision: 3 })).toBe(true);
    expect(isResponse({ operation, expectedRevision: 3 })).toBe(false);
    expect(isResponse({ operation, controlId: "", expectedRevision: 3 })).toBe(false);
    expect(isResponse({ operation, controlId: "intent", expectedRevision: -1 })).toBe(false);
  }
});

it("validates publishing order and groups actions into automatic zones", () => {
  const push: WorkflowStep = { id: "push", title: "Push branch", kind: "action", action: "push" };
  const pr: WorkflowStep = {
    id: "pr",
    title: "Open PR",
    kind: "action",
    action: "open_pull_request",
  };
  for (const steps of [
    [agent, push, pr],
    [agent, review, push, input, pr],
    [agent, push, pr, { ...review, reworkStepId: agent.id }],
  ])
    expect(isDefinition(definition(steps))).toBe(true);
  for (const steps of [
    [push, agent],
    [agent, pr],
    [agent, push, { ...agent, id: "next" }, pr],
  ])
    expect(isDefinition(definition(steps))).toBe(false);
  expect(
    workflowZones([agent, push, pr, input, review, agent]).map((zone) =>
      zone.map((step) => step.id),
    ),
  ).toEqual([["implement", "push", "pr"], ["input"], ["review"], ["implement"]]);
  expect(isResponse({ operation: "retry_action", actionId: "action", expectedRevision: 7 })).toBe(
    true,
  );
  expect(isResponse({ operation: "retry_action", actionId: "", expectedRevision: 7 })).toBe(false);
  expect(isResponse({ operation: "retry_action", actionId: "action", expectedRevision: -1 })).toBe(
    false,
  );
});

it("validates bounded page sizes and supported list views at the wire boundary", () => {
  const decode = Schema.decodeUnknownSync(WorkflowJobPageQuery);
  expect(decode({ view: "active", limit: "100" }).limit).toBe(100);
  for (const value of [
    { view: "all" },
    { view: "active", limit: "101" },
    { view: "active", limit: "0" },
    { view: "history", limit: "1.5" },
    { view: "active", cursor: "x".repeat(2049) },
  ]) {
    expect(() => decode(value)).toThrow();
  }
});

it("distinguishes older and newer Agent message cursors at the relay boundary", () => {
  const decode = Schema.decodeUnknownSync(WorkflowAgentMessageQuery);
  expect(decode("latest")).toBe("latest");
  expect(decode("21")).toBe(21);
  expect(decode("after:21")).toEqual({ after: 21 });
  expect(decode("2147483647")).toBe(2_147_483_647);
  expect(decode("after:2147483647")).toEqual({ after: 2_147_483_647 });
  expect(() => decode("after:")).toThrow();
  for (const cursor of ["0", "-1", "1.5", "2147483648"]) {
    expect(() => decode(cursor)).toThrow();
    expect(() => decode(`after:${cursor}`)).toThrow();
  }
});

it("still reads Machine and automation job records written before boards", () => {
  const decode = Schema.decodeUnknownSync(RepositoryWorkflowJob);
  const machine = { kind: "machine", environmentId: "env", projectId: "project" };
  const job = decode({
    jobId: "job",
    repositoryId: "repo",
    workflowId: "flow",
    origin: {
      kind: "automation",
      organizationId: "org",
      repositoryId: "repo",
      workflowId: "flow",
      source: {
        provider: "linear",
        applicationId: "app",
        workspaceId: "workspace",
        connectionId: "connection",
        grantId: "grant",
      },
      occurrenceId: "linear:event",
    },
    runtime: machine,
    instruction: "ENG-1: Fix it",
    status: "done",
    detail: null,
    workflow: {
      workflowId: "flow",
      organizationId: "org",
      repositoryId: "repo",
      revision: 2,
      archived: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      automation: { enabled: true, trigger: null },
      definition: { ...definition([agent]), target: machine },
    },
    progress: {
      revision: 3,
      status: "done",
      threadId: "thread",
      detail: null,
      checkpoint: null,
      linearStatus: { phase: "ready_for_review", revision: 2 },
    },
    linearStatusWarning: "Couldn't update the issue status in Linear.",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  expect(job.origin?.kind).toBe("automation");
  expect(job.runtime).toEqual(machine);
  expect(job.workflow?.definition.target).toEqual(machine);
  expect(job.workflow).not.toHaveProperty("automation");
  expect(job.progress).not.toHaveProperty("linearStatus");
  expect(job).not.toHaveProperty("linearStatusWarning");
});

describe("board stage contracts", () => {
  const isProgress = Schema.is(WorkflowStepProgress);
  const step = { stepId: "work", generation: 2, status: "completed" } as const;
  const route = (stageId: string) => ({
    stageId,
    name: stageId,
    description: "",
    isDefault: false,
  });

  it("carry a route outcome and a handoff note within their limits", () => {
    const reason = "r".repeat(WORKFLOW_ROUTE_REASON_LIMIT);
    for (const outcome of [
      { kind: "none" },
      { kind: "invalid", reason: "The route block is not valid JSON." },
      { kind: "chosen", stageId: "review", reason },
    ])
      expect(isProgress({ ...step, route: outcome, handoffNote: "Done." })).toBe(true);
    expect(
      isProgress({ ...step, route: { kind: "chosen", stageId: "review", reason: `${reason}r` } }),
    ).toBe(false);
    expect(isProgress({ ...step, route: { kind: "chosen", stageId: "", reason: "" } })).toBe(false);
    expect(isProgress({ ...step, route: { kind: "maybe" } })).toBe(false);
    expect(isProgress({ ...step, handoffNote: "n".repeat(WORKFLOW_HANDOFF_NOTE_LIMIT) })).toBe(
      true,
    );
    expect(isProgress({ ...step, handoffNote: "n".repeat(WORKFLOW_HANDOFF_NOTE_LIMIT + 1) })).toBe(
      false,
    );
    expect(() => decodeProgress({ ...step, handoffNote: "   " })).toThrow();
  });

  it("need at least one stage route and no more than a board allows", () => {
    const isRoutes = Schema.is(WorkflowStageRoutes);
    const many = (count: number) => Array.from({ length: count }, (_, index) => route(`s${index}`));
    expect(isRoutes(many(1))).toBe(true);
    expect(isRoutes(many(WORKFLOW_MAX_STAGE_ROUTES))).toBe(true);
    expect(isRoutes([])).toBe(false);
    expect(isRoutes(many(WORKFLOW_MAX_STAGE_ROUTES + 1))).toBe(false);
    expect(isRoutes([{ ...route("review"), description: "d".repeat(501) }])).toBe(false);
  });

  it("let an approval name a route", () => {
    const approve = { operation: "approve", checkpointId: "review", expectedRevision: 3 };
    expect(isResponse({ ...approve, routeStageId: "implement" })).toBe(true);
    expect(isResponse({ ...approve, routeStageId: "" })).toBe(false);
  });
});
