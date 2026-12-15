import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import { RelayEnvironmentPrincipal } from "@t3tools/contracts/relay";
import {
  WORKFLOW_VM_PUBLISHING_PROTOCOL,
  type WorkflowVmDispatchBinding,
  type WorkflowVmPublishingAction,
  type WorkflowVmPublishingRequest,
} from "@t3tools/contracts/workflows";
import { cardBranchName, workflowPullMarker } from "@t3tools/shared/workflowStorage";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { RelayDb } from "../db.ts";
import { refreshWorkflowJob } from "../jobs/WorkflowDispatcher.ts";
import {
  handleWorkflowVmPublishing,
  readWorkflowVmPublishing,
} from "../jobs/WorkflowVmPublishing.ts";
import { GithubApp, GithubRequestFailed } from "../tenancy/GithubApp.ts";
import { ThreadArtifactObjectStorage } from "../threads/ThreadArtifactObjects.ts";
import { makeThreadVmFinalSaveStore } from "../threads/ThreadVmFinalSaveStore.ts";
import * as BoardCardReads from "./BoardCardReads.ts";
import * as StageRuns from "./StageRuns.ts";
import { readCard } from "./test-board.ts";
import {
  expectMasks,
  original,
  restoreRunningCard,
  rotate,
  rotated,
} from "./test-card-configuration.ts";
import {
  cancelStageJob,
  cardRun,
  deleteRetiredCardVm,
  finishJob,
  firstStage,
  jobState,
  moveCardTo,
  nextStage,
  savedObjects,
} from "./test-card-vm.ts";
import { databaseUrl } from "./test-fixture.ts";
import { agentStep, restage, setupFlow } from "./test-settle.ts";
import { bringUpVm, type DispatchJob, withVmChain } from "./test-vm.ts";

const parent = "a".repeat(40);
const repository = "example/repository";
const pullUrl = "https://github.com/" + repository + "/pull/17";
const otherUrl = "https://github.com/" + repository + "/pull/18";
const read = { kind: "credential", access: "read" } as const;

const publishingStages = Effect.fnUntraced(function* (...ids: string[]) {
  const { board, stages, done } = yield* setupFlow;
  const steps = [
    agentStep,
    { kind: "action", id: "push", action: "push", title: "Push" },
    { kind: "action", id: "pr", action: "open_pull_request", title: "Open PR" },
  ] as const;
  yield* restage(
    board,
    stages.map((stage) => (ids.includes(stage.stageId) ? { ...stage, steps } : stage)),
  );
  return done;
});

const publishingDispatch =
  (run: ReturnType<typeof cardRun>): DispatchJob =>
  (input) => {
    if (input.workflowControl?.operation === "start")
      expect(input.instruction).toContain("Current requirements");
    return run.dispatch(input).pipe(
      Effect.map((reply) => ({
        ...reply,
        workflowResult: {
          ...reply.workflowResult,
          vmPublishingProtocol: WORKFLOW_VM_PUBLISHING_PROTOCOL,
          actions: ["push", "open_pull_request"] as const,
        },
      })),
    );
  };

const fixture = () => {
  const run = cardRun();
  const dispatch = publishingDispatch(run);
  const state = {
    denied: false,
    closed: false,
    branches: 0,
    sha: "",
    body: "",
    minted: [] as Array<string | undefined>,
    numbers: [] as Array<number | undefined>,
    observedBranches: new Set<string>(),
  };
  const github = Layer.mock(GithubApp)({
    resolveRepositoryBranch: () =>
      Effect.sync(() => {
        state.branches++;
        return { branch: "main", commitSha: parent };
      }),
    gitMetadata: Effect.succeed({
      status: "ready",
      appId: "42",
      appSlug: "bot",
      botUserId: 42,
      name: "bot",
      email: "bot@example.com",
    }),
    mintRepositoryToken: ({ access, installationId, canonicalKey }) =>
      Effect.gen(function* () {
        expect(installationId).toBe("42");
        expect(canonicalKey).toBe("github.com/" + repository);
        state.minted.push(access);
        if (state.denied)
          return yield* new GithubRequestFailed({
            operation: "mint-token",
            status: 403,
            permissionDenied: true,
            cause: "fixture",
          });
        return { token: "fixture-token", expiresAt: "2099-01-01" };
      }),
    observeWorkflowPublication: ({ target }) =>
      Effect.sync(() => {
        state.observedBranches.add(target.branch);
        if (target.kind === "branch") return { kind: "branch", sha: state.sha } as const;
        state.numbers.push(target.number);
        return {
          kind: "pull_request",
          pullRequests: [
            {
              number: 17,
              url: pullUrl,
              body: state.body,
              state: state.closed ? "closed" : "open",
              headRepository: repository,
              headBranch: target.branch,
              headSha: state.sha,
              baseRepository: repository,
              baseBranch: "main",
            },
          ],
        } as const;
      }),
  });
  return { run, state, github, dispatch };
};

const request = (
  binding: WorkflowVmDispatchBinding,
  action: WorkflowVmPublishingAction,
  request: WorkflowVmPublishingRequest["request"],
  generation = binding.generation,
) =>
  handleWorkflowVmPublishing({
    ...binding,
    generation,
    action,
    request,
    vmPublishingProtocol: WORKFLOW_VM_PUBLISHING_PROTOCOL,
  }).pipe(
    Effect.provideService(RelayEnvironmentPrincipal, {
      environmentId: binding.environmentId,
      environmentPublicKey: "workflow-key",
      credentialId: "credential-" + binding.allocationId,
      threadVm: {
        allocationId: binding.allocationId,
        threadId: binding.threadId,
        repositoryId: binding.repositoryId,
        generation: binding.generation,
      },
    }),
    Effect.provide(savedObjects(new Map())),
  );

const pin = Effect.fnUntraced(function* (
  binding: WorkflowVmDispatchBinding,
  oldRemoteSha: string | null,
) {
  const sql = (yield* RelayDb).$client;
  const { jobId, threadId } = binding;
  const publicationId = NodeCrypto.randomUUID();
  yield* sql`INSERT INTO relay_workflow_recovery_records
    (publication_id,job_id,thread_id,revision,manifest_artifact_id,manifest_sha256,manifest_size_bytes,manifest)
    VALUES (${publicationId},${jobId},${threadId},1,${NodeCrypto.randomUUID()},${"a".repeat(64)},1,
      ${sql.json({ binding })})`;
  yield* sql`INSERT INTO relay_workflow_recovery_heads(job_id,publication_id,revision)
    VALUES (${jobId},${publicationId},1)`;
  const turnId = NodeCrypto.randomUUID();
  const checkpointRef = "refs/t3/result";
  const tree = (oldRemoteSha ? "d" : "c").repeat(40);
  const base = oldRemoteSha ?? parent;
  const commit = Buffer.from("tree " + tree + "\nparent " + base + "\n\nSave\n");
  const commitSha = NodeCrypto.createHash("sha1")
    .update("commit " + commit.length + "\0")
    .update(commit)
    .digest("hex");
  yield* sql`INSERT INTO relay_workflow_saved_results
    (result_id,job_id,thread_id,turn_id,revision,result,native_checkpoint_operation_id)
    VALUES (${NodeCrypto.randomUUID()},${jobId},${threadId},${turnId},1,${sql.json({
      stepId: agentStep.id,
      turnId,
      outcome: "completed",
      checkpointRef,
      treeId: tree,
    })},${NodeCrypto.randomUUID()})`;
  const push: WorkflowVmPublishingAction = {
    actionId: "workflow:" + jobId + ":action:push:0",
    stepId: "push",
    stepGeneration: 0,
    operation: "push",
    resultTurnId: turnId,
    checkpointRef,
    tree,
    parent: base,
    commitSha,
    oldRemoteSha,
    pullRequestUrl: null,
  };
  const pull: WorkflowVmPublishingAction = {
    ...push,
    actionId: "workflow:" + jobId + ":action:pr:0",
    stepId: "pr",
    operation: "open_pull_request",
    parent: commitSha,
    oldRemoteSha: commitSha,
  };
  return { push, pull, commit: commit.toString("base64"), commitSha };
});

const selectAction = Effect.fnUntraced(function* (
  binding: WorkflowVmDispatchBinding,
  action: WorkflowVmPublishingAction,
) {
  const sql = (yield* RelayDb).$client;
  const progress = {
    status: "running",
    revision: 1,
    generation: 0,
    threadId: binding.threadId,
    stepId: action.stepId,
    checkpoint: null,
    detail: null,
    actions: [
      {
        actionId: action.actionId,
        stepId: action.stepId,
        generation: 0,
        operation: action.operation,
        state: "running",
        detail: null,
        commitSha: action.commitSha,
        pullRequestUrl: null,
        retryable: false,
      },
    ],
  };
  yield* sql`UPDATE relay_workflow_jobs SET status='running',record=record || ${sql.json({ status: "running", progress })}
    WHERE job_id=${binding.jobId}`;
});

const publishPush = Effect.fnUntraced(function* (
  binding: WorkflowVmDispatchBinding,
  state: ReturnType<typeof fixture>["state"],
) {
  const { commit, commitSha, push, pull } = yield* pin(binding, state.sha || null);
  yield* selectAction(binding, push);
  const before = state.minted.length;
  for (const invalid of [
    request(binding, push, read, binding.generation + 1),
    request(binding, { ...push, operation: "open_pull_request" }, read),
    request(binding, { ...push, stepId: "missing" }, read),
    request(binding, { ...push, resultTurnId: "other-turn" }, read),
  ])
    expect((yield* Effect.flip(invalid))._tag).toBe("RelayTenancyNotFoundError");
  expect(state.minted).toHaveLength(before);
  expect(yield* request(binding, { ...push, commitSha: null }, read)).toMatchObject({
    kind: "credential",
  });
  expect(yield* request(binding, push, { kind: "retain", commit })).toEqual({ kind: "ok" });
  expect(yield* request(binding, push, { kind: "credential", access: "push" })).toMatchObject({
    kind: "credential",
  });
  state.sha = commitSha;
  expect(
    yield* request(binding, push, { kind: "settle", outcome: { commitSha, pullRequestUrl: null } }),
  ).toEqual({ kind: "ok" });
  yield* selectAction(binding, pull);
  return pull;
});

const attach = Effect.fnUntraced(function* (
  run: ReturnType<typeof cardRun>,
  previous: string,
  stage: string,
) {
  yield* finishJob(run, previous, stage);
  const jobId = yield* nextStage();
  yield* refreshWorkflowJob(jobId);
  expect(run.starts.at(-1)?.binding?.jobId).toBe(jobId);
  return run.starts.at(-1)!.binding!;
});

const createPull = Effect.fnUntraced(function* (
  binding: WorkflowVmDispatchBinding,
  state: ReturnType<typeof fixture>["state"],
) {
  const action = yield* publishPush(binding, state);
  const call = (operation: WorkflowVmPublishingRequest["request"]) =>
    request(binding, action, operation);
  expect(yield* call(read)).toMatchObject({ kind: "credential" });
  expect(yield* call({ kind: "can_create_pull" })).toMatchObject({ allowed: true });
  expect(yield* call({ kind: "credential", access: "open_pull_request" })).toMatchObject({
    kind: "credential",
  });
  const commandId = NodeCrypto.randomUUID();
  yield* call({ kind: "arm", commandId, pid: 123, identity: "identity" });
  yield* call({ kind: "stop", commandId });
  expect(yield* call({ kind: "can_create_pull" })).toMatchObject({ allowed: false });
  expect((yield* Effect.flip(call({ kind: "record_pull", url: pullUrl })))._tag).toBe(
    "RelayTenancyNotFoundError",
  );
  state.body = workflowPullMarker(binding);
  return { action, call };
});

const publishPull = Effect.fnUntraced(function* (
  binding: WorkflowVmDispatchBinding,
  state: ReturnType<typeof fixture>["state"],
) {
  const sql = (yield* RelayDb).$client;
  const { action, call } = yield* createPull(binding, state);
  expect(yield* call({ kind: "record_pull", url: pullUrl })).toEqual({ kind: "ok" });
  state.body = "Edited by a reviewer";
  const outcome = { commitSha: state.sha, pullRequestUrl: pullUrl };
  expect(yield* call({ kind: "settle", outcome })).toEqual({ kind: "ok" });
  expect((yield* readWorkflowVmPublishing(sql, binding.jobId, action.actionId))?.outcome).toEqual(
    outcome,
  );
});

const startRestoredPublishingStage = Effect.fnUntraced(function* (run: ReturnType<typeof cardRun>) {
  yield* publishingStages("implement", "review");
  yield* rotate(0, original);
  const { card, jobId } = yield* firstStage("7", "plan");
  yield* finishJob(run, jobId, "implement");
  yield* rotate(1, rotated);
  const allocationId = yield* restoreRunningCard(run.starts[0]!.binding!);
  const next = yield* nextStage();
  yield* refreshWorkflowJob(next);
  const second = run.starts.at(-1)!.binding!;
  expect(second).toMatchObject({ jobId: next, allocationId, generation: 2 });
  yield* expectMasks(second, original);
  return { card, second };
});

const expectRestoredStages = Effect.fnUntraced(function* (third: WorkflowVmDispatchBinding) {
  const sql = (yield* RelayDb).$client;
  const capacity = yield* sql`SELECT c.allocation_id FROM relay_thread_vm_capacity c
    JOIN relay_thread_vm_allocations a USING(allocation_id)
    WHERE a.thread_id=${third.threadId} AND c.state='started'`;
  expect(capacity).toEqual([{ allocation_id: third.allocationId }]);
  const stages =
    yield* sql`SELECT job_id FROM relay_workflow_jobs WHERE record#>>'{runtime,threadId}'=${third.threadId}
    AND record#>>'{issueSnapshot,description}'='Current requirements'`;
  expect(stages).toHaveLength(3);
  yield* expectMasks(third, original);
});

const resetToImplement = Effect.fnUntraced(function* (
  run: ReturnType<typeof cardRun>,
  cardId: string,
  threadId: string,
) {
  yield* StageRuns.resetPersonCard({
    cardId,
    expectedRevision: (yield* readCard(cardId))!.revision,
    userId: "maintainer",
  });
  yield* moveCardTo(cardId, "implement");
  const next = yield* nextStage();
  yield* refreshWorkflowJob(next);
  yield* deleteRetiredCardVm(threadId);
  yield* refreshWorkflowJob(next);
  yield* bringUpVm(next);
  yield* refreshWorkflowJob(next);
  const binding = run.starts.at(-1)!.binding!;
  expect(binding.allocationId).toBe(next);
  return binding;
});

describe.skipIf(!databaseUrl)("publishing across card stages (PostgreSQL)", () => {
  it.effect(
    "keeps a closed PR found after source loss without completing the publishing action",
    () => {
      const { run, github, dispatch, state } = fixture();
      return withVmChain(
        Effect.gen(function* () {
          const sql = (yield* RelayDb).$client;
          yield* publishingStages("review");
          const { jobId, card } = yield* firstStage("7", "review");
          const binding = run.starts[0]!.binding!;
          const { action } = yield* createPull(binding, state);
          state.closed = true;
          const saves = makeThreadVmFinalSaveStore(sql, yield* ThreadArtifactObjectStorage);
          expect(
            yield* saves.reconcileMissingWorkflowSource({
              allocationId: binding.allocationId,
              threadId: binding.threadId,
              hostId: "host",
              generation: binding.generation,
              computeRef: `sandbox-${jobId}`,
              provisionOperationId: jobId,
            }),
          ).toBe(true);
          const cancelled = yield* cancelStageJob(jobId);
          expect(cancelled?.status).toBe("cancelled");
          expect(yield* readWorkflowVmPublishing(sql, jobId, action.actionId)).toMatchObject({
            pullRequestUrl: pullUrl,
            outcome: null,
          });
          const detail = yield* BoardCardReads.readCard("repo", card.cardId);
          expect(detail?.workspace?.pullRequest?.url).toBe(pullUrl);
        }).pipe(Effect.provide(savedObjects(new Map()))),
        dispatch,
        undefined,
        github,
      );
    },
  );

  it.effect("remembers a PR discovered on cancellation before the guest recorded its URL", () => {
    const { run, github, dispatch, state } = fixture();
    return withVmChain(
      Effect.gen(function* () {
        const sql = (yield* RelayDb).$client;
        yield* publishingStages("implement", "review");
        const { card, jobId } = yield* firstStage("7", "review");
        const first = run.starts[0]!.binding!;
        const { action } = yield* createPull(first, state);
        run.reports.set(jobId, { revision: 2, status: "cancelled", executionReleased: true });
        const job = yield* cancelStageJob(jobId);
        expect(job?.publicationOutcome).toMatchObject({
          state: "confirmed",
          pullRequestUrl: pullUrl,
        });
        expect(yield* readWorkflowVmPublishing(sql, jobId, action.actionId)).toMatchObject({
          pullRequestUrl: pullUrl,
          outcome: null,
        });
        state.body = "Edited by a reviewer";
        const detail = BoardCardReads.readCard("repo", card.cardId);
        expect((yield* detail)?.workspace?.pullRequest?.url).toBe(pullUrl);
        yield* sql`UPDATE relay_workflow_vm_publications SET record=record || '{"pullRequestUrl":null}'::jsonb
          WHERE job_id=${jobId} AND action_id=${action.actionId}`;
        expect((yield* detail)?.workspace?.pullRequest?.url).toBe(pullUrl);
        const report = (certainty: string, url: string) =>
          sql`UPDATE relay_workflow_jobs SET record=jsonb_set(record,'{publicationOutcome}',
            ${sql.json({ state: certainty, pullRequestUrl: url, branchUrl: null })})
            WHERE job_id=${jobId}`;
        yield* report("unknown", pullUrl);
        expect((yield* detail)?.workspace?.pullRequest).toBeNull();
        yield* report("confirmed", "https://github.com/other/project/pull/17");
        expect((yield* detail)?.workspace?.pullRequest).toBeNull();
        yield* report("confirmed", pullUrl);
        const binding = yield* resetToImplement(run, card.cardId, first.threadId);
        const pull = yield* publishPush(binding, state);
        expect(yield* request(binding, pull, read)).toMatchObject({ pullRequestUrl: pullUrl });
        expect(yield* request(binding, pull, { kind: "can_create_pull" })).toMatchObject({
          allowed: false,
        });
      }),
      dispatch,
      undefined,
      github,
    );
  });

  it.effect(
    "publishes after an agent-only stage and keeps a recorded PR after edits and a lost reply",
    () => {
      const { run, github, dispatch, state } = fixture();
      return withVmChain(
        Effect.gen(function* () {
          const sql = (yield* RelayDb).$client;
          const { card, second } = yield* startRestoredPublishingStage(run);
          yield* publishPull(second, state);
          expect(state.minted).toContain("workflow-publish");
          const third = yield* attach(run, second.jobId, "review");
          expect(third.allocationId).toBe(second.allocationId);
          yield* expectRestoredStages(third);
          const action = yield* publishPush(third, state);
          const call = (operation: WorkflowVmPublishingRequest["request"]) =>
            request(third, action, operation);
          expect(yield* call(read)).toMatchObject({ kind: "credential", pullRequestUrl: pullUrl });
          expect(yield* call({ kind: "can_create_pull" })).toMatchObject({ allowed: false });
          const reject = (operation: WorkflowVmPublishingRequest["request"]) =>
            Effect.flip(call(operation));
          const before = state.minted.length;
          expect((yield* reject({ kind: "credential", access: "open_pull_request" }))._tag).toBe(
            "RelayTenancyNotFoundError",
          );
          expect(state.minted).toHaveLength(before);
          expect((yield* reject({ kind: "record_pull", url: otherUrl }))._tag).toBe(
            "RelayTenancyNotFoundError",
          );
          expect(
            (yield* reject({
              kind: "settle",
              outcome: { commitSha: state.sha, pullRequestUrl: otherUrl },
            }))._tag,
          ).toBe("RelayTenancyNotFoundError");
          expect(yield* call({ kind: "record_pull", url: pullUrl })).toEqual({ kind: "ok" });
          expect(
            yield* call({
              kind: "settle",
              outcome: { commitSha: state.sha, pullRequestUrl: pullUrl },
            }),
          ).toEqual({ kind: "ok" });
          expect(state.numbers.every((number) => number === 17)).toBe(true);
          expect(state.observedBranches).toEqual(new Set([cardBranchName(card.cardId)]));
          expect(state.branches).toBe(1);
          const detail = BoardCardReads.readCard("repo", card.cardId);
          expect((yield* detail)?.workspace?.pullRequest).toEqual({ number: 17, url: pullUrl });
          yield* sql`UPDATE relay_workflow_vm_publications SET record=jsonb_set(record,'{pullRequestUrl}',to_jsonb(${otherUrl}::text))
        WHERE job_id=${second.jobId} AND record->>'operation'='open_pull_request'`;
          expect((yield* reject(read))._tag).toBe("RelayTenancyNotFoundError");
          expect((yield* detail)?.workspace?.pullRequest).toBeNull();
        }),
        dispatch,
        undefined,
        github,
      );
    },
  );

  it.effect("preserves the PR across a reset and new VM", () => {
    const { run, github, dispatch, state } = fixture();
    return withVmChain(
      Effect.gen(function* () {
        const done = yield* publishingStages("implement", "review");
        const { card, jobId } = yield* firstStage("7", "review");
        const first = run.starts[0]!.binding!;
        yield* publishPull(first, state);
        yield* finishJob(run, jobId, done.stageId);
        const binding = yield* resetToImplement(run, card.cardId, first.threadId);
        const action = yield* publishPush(binding, state);
        expect(yield* request(binding, action, read)).toMatchObject({ pullRequestUrl: pullUrl });
      }),
      dispatch,
      undefined,
      github,
    );
  });

  it.effect("blocks a later stage when the pinned installation lacks write permissions", () => {
    const { run, github, dispatch, state } = fixture();
    return withVmChain(
      Effect.gen(function* () {
        yield* publishingStages("implement");
        const { jobId } = yield* firstStage("7", "plan");
        yield* finishJob(run, jobId, "implement");
        state.denied = true;
        const next = yield* nextStage();
        expect(yield* jobState(next)).toMatchObject({
          status: "queued",
          detail: expect.stringContaining("write access"),
        });
        expect(run.starts).toHaveLength(1);
        expect(state.minted).toEqual(["workflow-publish"]);
        expect(state.branches).toBe(1);
      }),
      dispatch,
      undefined,
      github,
    );
  });

  it.effect("does not grant publishing to a later agent-only stage", () => {
    const { run, github, dispatch, state } = fixture();
    return withVmChain(
      Effect.gen(function* () {
        yield* publishingStages("plan");
        const { jobId } = yield* firstStage("7", "plan");
        const next = yield* attach(run, jobId, "implement");
        const { push } = yield* pin(next, null);
        yield* selectAction(next, push);
        expect((yield* Effect.flip(request(next, push, read)))._tag).toBe(
          "RelayTenancyNotFoundError",
        );
        expect(state.minted).toEqual(["workflow-publish"]);
      }),
      dispatch,
      undefined,
      github,
    );
  });
});
