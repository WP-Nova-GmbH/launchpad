import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { RelayDb } from "../db.ts";
import * as Boards from "./Boards.ts";
import * as BoardCards from "./BoardCards.ts";
import * as StageRuns from "./StageRuns.ts";
import { clock, issue } from "../workflowEvents/test-fixture.ts";
import * as Store from "../workflowSources/Store.ts";
import { setupBoard } from "./test-board.ts";
import { databaseUrl } from "./test-fixture.ts";
import {
  allowRepository,
  cardCount,
  cardFor,
  deliver,
  intakeSource,
  linearIssue,
  setIntake,
  withIntake,
} from "./test-intake.ts";

const setup = Effect.gen(function* () {
  const board = yield* setupBoard;
  yield* intakeSource;
  yield* setIntake();
  return { ...board, time: yield* clock };
});

const openCardFor = Effect.fnUntraced(function* (issueId: string) {
  const detail = yield* cardFor(issueId);
  if (!detail) throw new Error(`Issue ${issueId} has no card.`);
  return detail.card;
});

const runningJob = Effect.fnUntraced(function* (issueId: string, stageId: string) {
  const card = yield* openCardFor(issueId);
  yield* BoardCards.moveCard({
    cardId: card.cardId,
    expectedRevision: card.revision,
    stageId,
    entry: { by: "person", userId: "maintainer" },
  });
  const { started } = yield* StageRuns.sweep();
  const [jobId] = started;
  if (!jobId) throw new Error("The stage job should start.");
  return jobId;
});

const closingUpdate = (data: Record<string, unknown>) => (time: number) =>
  linearIssue(time + 2, data, { updatedFrom: { stateId: "todo" } });

const trashedAtSameUpdate = (time: number) =>
  linearIssue(time + 2, { trashed: true, updatedAt: Store.iso(time + 1) });

const removed = (time: number, data: Record<string, unknown>) =>
  issue(time, { action: "remove", data });

const jobStatus = Effect.fnUntraced(function* (jobId: string) {
  const sql = (yield* RelayDb).$client;
  const [row] = yield* sql<{ status: string; detail: string }>`
    SELECT status, record->>'detail' AS detail FROM relay_workflow_jobs WHERE job_id=${jobId}`;
  return row;
});

const insertEnabledClassicAutomation = Effect.fnUntraced(function* (time: number) {
  const sql = (yield* RelayDb).$client;
  const createdAt = Store.iso(time - 10_000);
  const record = {
    workflowId: "classic",
    organizationId: "org",
    repositoryId: "repo",
    revision: 1,
    definition: {
      name: "Classic",
      target: { kind: "vm", baseBranch: null },
      steps: [
        { id: "work", kind: "agent", title: "Work", instruction: "Work", modelSelection: null },
      ],
    },
    archived: false,
    automation: {
      enabled: true,
      trigger: {
        provider: "linear",
        connectionId: "connection",
        grantId: "grant",
        teamId: "team",
        labelIds: ["agent"],
        event: "entered_status",
        stateId: "todo",
      },
    },
    createdAt,
    updatedAt: createdAt,
  };
  yield* sql`INSERT INTO relay_repository_workflows (workflow_id, repository_id, revision, record,
      automation_enabled, source_application_id, source_workspace_id, trigger_team_id,
      trigger_event, trigger_grant_id, routing_generation, effective_after, target_capability)
    VALUES ('classic', 'repo', 1, ${sql.json(record)}, true, 'native-app', 'workspace', 'team',
      'entered_status', 'grant', 1, ${createdAt}, ${sql.json({ proven: true })})`;
});

describe.skipIf(!databaseUrl)("card intake from Linear events (PostgreSQL)", () => {
  it.effect("feeds Linear issues to board intake without starting classic workflows", () =>
    withIntake(
      Effect.gen(function* () {
        const { todo, time } = yield* setup;
        yield* insertEnabledClassicAutomation(time);
        yield* deliver(linearIssue(time + 1));
        expect((yield* openCardFor("issue")).stageId).toBe(todo.stageId);
        const sql = (yield* RelayDb).$client;
        expect(
          yield* sql`SELECT
            (SELECT count(*)::int FROM relay_workflow_jobs WHERE record->>'workflowId'='classic') AS jobs,
            (SELECT count(*)::int FROM relay_workflow_admissions) AS admissions`,
        ).toEqual([{ jobs: 0, admissions: 0 }]);
      }),
    ),
  );

  it.effect("creates one card per issue and keeps its issue fields current", () =>
    withIntake(
      Effect.gen(function* () {
        const { todo, time } = yield* setup;
        const created = linearIssue(time + 1, {}, { action: "create", updatedFrom: undefined });
        yield* deliver(created);
        yield* deliver(created);
        const first = yield* cardFor("issue");
        expect(first?.card).toMatchObject({ state: "open", stageId: todo.stageId });
        expect(first?.visits.map((visit) => visit.entry)).toEqual([{ by: "linear" }]);
        expect(yield* cardCount).toBe(1);

        yield* deliver(
          linearIssue(time + 3, { title: "Renamed" }, { updatedFrom: { title: "x" } }),
        );
        const late = Store.iso(time + 2);
        yield* deliver(
          linearIssue(
            time + 4,
            { title: "Stale", updatedAt: late },
            { updatedFrom: { title: "y" } },
          ),
        );
        const renamed = yield* openCardFor("issue");
        expect(renamed.issue.title).toBe("Renamed");
        expect(renamed.revision).toBe(first?.card.revision);
        expect(yield* cardCount).toBe(1);
      }),
    ),
  );

  it.effect("takes an issue by its team, status and labels once intake took effect", () =>
    withIntake(
      Effect.gen(function* () {
        const { time } = yield* setup;
        yield* deliver(linearIssue(time + 1, { id: "a", stateId: "backlog" }));
        yield* deliver(linearIssue(time + 2, { id: "b", labelIds: [] }));
        yield* deliver(linearIssue(time + 3, { id: "c", teamId: "other-team" }));
        yield* deliver(
          linearIssue(time + 4, { id: "d" }, { actor: { id: "launchpad", type: "user" } }),
        );
        yield* setIntake({ effectiveAfter: Store.iso(time + 10) });
        yield* deliver(linearIssue(time + 5, { id: "e" }));
        expect(yield* cardCount).toBe(0);

        yield* deliver(linearIssue(time + 11, { id: "b" }, { updatedFrom: { labelIds: [] } }));
        expect((yield* cardFor("b"))?.card.state).toBe("open");

        yield* setIntake({ enabled: false });
        yield* deliver(linearIssue(time + 12, { id: "f" }));
        yield* setIntake();
        const sql = (yield* RelayDb).$client;
        yield* sql`UPDATE relay_workflow_repository_grants SET revoked=true WHERE grant_id='grant'`;
        yield* deliver(linearIssue(time + 13, { id: "g" }));
        expect(yield* cardCount).toBe(1);
        expect((yield* Boards.read("repo"))?.intake?.needsGrant).toBe(true);
      }),
    ),
  );

  it.effect.each([
    ["it is done", closingUpdate({ stateId: "done", state: { type: "completed" } })],
    ["it is cancelled", closingUpdate({ stateId: "gone", state: { type: "canceled" } })],
    ["it loses the intake label", closingUpdate({ labelIds: [] })],
    ["it is trashed", closingUpdate({ trashed: true })],
    ["it is trashed without a newer updatedAt", trashedAtSameUpdate],
    ["it moves to another team", closingUpdate({ teamId: "other-team" })],
    ["Linear removes it with only its id", (time: number) => removed(time + 2, { id: "issue" })],
    [
      "Linear archives it",
      (time: number) =>
        linearIssue(time + 2, { archivedAt: Store.iso(time + 2) }, { action: "remove" }),
    ],
  ] as const)("closes the card and cancels its job when %s", ([, payload]) =>
    withIntake(
      Effect.gen(function* () {
        const { implement, time } = yield* setup;
        yield* deliver(linearIssue(time + 1));
        const jobId = yield* runningJob("issue", implement.stageId);
        yield* deliver(payload(time));
        const closed = yield* openCardFor("issue");
        expect(closed.state).toBe("closed");
        expect(yield* jobStatus(jobId)).toMatchObject({
          detail: "The Linear issue was closed.",
        });
        expect((yield* jobStatus(jobId))?.status).toMatch(/^cancel/);
        yield* StageRuns.sweep();
        expect(yield* openCardFor("issue")).toMatchObject({ state: "closed", stop: null });
      }),
    ),
  );

  it.effect("ignores a replay of events that share the issue's updatedAt", () =>
    withIntake(
      Effect.gen(function* () {
        const { time } = yield* setup;
        const entered = linearIssue(time + 1);
        const trashed = trashedAtSameUpdate(time);
        yield* deliver(entered);
        yield* deliver(trashed);
        const closed = yield* openCardFor("issue");
        expect(closed.state).toBe("closed");
        yield* deliver(entered);
        yield* deliver(trashed);
        expect(yield* openCardFor("issue")).toMatchObject({
          state: "closed",
          revision: closed.revision,
          closedAt: closed.closedAt,
        });
        expect(yield* cardCount).toBe(1);
      }),
    ),
  );

  it.effect("keeps a late retry from opening a card for an issue that moved on", () =>
    withIntake(
      Effect.gen(function* () {
        const { time } = yield* setup;
        const done = { stateId: "done", state: { type: "completed" } };
        yield* deliver(linearIssue(time + 2, done));
        yield* deliver(linearIssue(time + 1, {}, { webhookTimestamp: time + 3 }));
        yield* deliver(
          linearIssue(time + 2, { id: "b", trashed: true, updatedAt: Store.iso(time + 1) }),
        );
        yield* deliver(linearIssue(time + 1, { id: "b" }, { webhookTimestamp: time + 3 }));
        yield* deliver(removed(time + 2, { id: "c" }));
        yield* deliver(linearIssue(time + 1, { id: "c" }, { webhookTimestamp: time + 3 }));
        expect(yield* cardCount).toBe(0);
        expect((yield* StageRuns.sweep()).started).toEqual([]);
      }),
    ),
  );

  it.effect("closes cards while intake is off and leaves closed cards alone", () =>
    withIntake(
      Effect.gen(function* () {
        const { time } = yield* setup;
        yield* deliver(linearIssue(time + 1));
        yield* setIntake({ enabled: false });
        const done = { stateId: "done", state: { type: "completed" } };
        yield* deliver(linearIssue(time + 2, done));
        const closed = yield* openCardFor("issue");
        expect(closed.state).toBe("closed");
        yield* deliver(linearIssue(time + 3, { ...done, title: "Still done" }));
        expect(yield* openCardFor("issue")).toMatchObject({
          state: "closed",
          revision: closed.revision,
          closedAt: closed.closedAt,
        });
      }),
    ),
  );

  it.effect("reopens the same card in the landing stage with its history", () =>
    withIntake(
      Effect.gen(function* () {
        const { todo, implement, time } = yield* setup;
        yield* deliver(linearIssue(time + 1));
        yield* runningJob("issue", implement.stageId);
        const before = yield* openCardFor("issue");
        yield* deliver(linearIssue(time + 2, { stateId: "done", state: { type: "completed" } }));
        yield* deliver(linearIssue(time + 3, {}, { updatedFrom: { stateId: "done" } }));
        const reopened = yield* cardFor("issue");
        expect(reopened?.card).toMatchObject({
          cardId: before.cardId,
          state: "open",
          stageId: todo.stageId,
          firstAgentStartedAt: null,
        });
        expect(reopened?.visits.map((visit) => visit.stageName)).toEqual([
          "Todo",
          "Implement",
          "Todo",
        ]);
      }),
    ),
  );

  it.effect("gives every matching board its own card", () =>
    withIntake(
      Effect.gen(function* () {
        const { time } = yield* setup;
        yield* Boards.create(
          { organizationId: "org", repositoryId: "repo-2" },
          { kind: "empty" },
          null,
        );
        yield* allowRepository("repo-2", "grant-2");
        yield* setIntake({ grantId: "grant-2", labelIds: [] }, "repo-2");
        yield* deliver(linearIssue(time + 1));
        expect((yield* cardFor("issue"))?.card.state).toBe("open");
        expect((yield* cardFor("issue", "repo-2"))?.card.state).toBe("open");
      }),
    ),
  );
});
