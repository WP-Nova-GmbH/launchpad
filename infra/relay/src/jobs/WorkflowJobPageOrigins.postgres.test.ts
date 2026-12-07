import { describe, expect, it } from "@effect/vitest";
import type { WorkflowOrigin } from "@t3tools/contracts";
import type { RepositoryWorkflowJob, WorkflowJobPageQuery } from "@t3tools/contracts/workflows";
import * as Effect from "effect/Effect";
import { RelayDb } from "../db.ts";
import { databaseUrl, withDatabase } from "../workflowSources/test-fixture.ts";
import { Workflows } from "./Workflows.ts";

const insertJob = Effect.fnUntraced(function* (
  jobId: string,
  createdAt: string,
  origin: WorkflowOrigin,
) {
  const sql = (yield* RelayDb).$client;
  const record: RepositoryWorkflowJob = {
    jobId,
    repositoryId: "repo",
    workflowId: "workflow",
    runtime: null,
    instruction: `Run ${jobId}`,
    status: "done",
    detail: null,
    workflow: null,
    progress: null,
    origin,
    ...(origin.kind === "manual" ? {} : { requiredProtocol: 10 as const }),
    createdAt,
    updatedAt: createdAt,
  };
  yield* sql`INSERT INTO relay_workflow_jobs (job_id, repository_id, organization_id,
      submitter_user_id, status, record, revision, created_at, checked_at)
    VALUES (${jobId}, 'repo', 'org', ${origin.kind === "manual" ? origin.userId : null}, 'done', ${sql.json(record)}, 1,
      ${createdAt}, ${createdAt})`;
});

const scope = { organizationId: "org", repositoryId: "repo", workflowId: "workflow" } as const;
const seed = Effect.gen(function* () {
  yield* insertJob("manual", "2026-01-01", { kind: "manual", userId: "owner" });
  yield* insertJob("board", "2026-01-02", {
    kind: "board",
    ...scope,
    boardId: "board",
    cardId: "card",
    visitId: "visit",
  });
  yield* insertJob("automation", "2026-01-03", {
    kind: "automation",
    ...scope,
    source: {
      provider: "linear",
      applicationId: "native-app",
      workspaceId: "workspace",
      connectionId: "connection",
      grantId: "grant",
    },
    occurrenceId: "occurrence",
  });
});

const page = (query: WorkflowJobPageQuery) =>
  Effect.gen(function* () {
    return yield* (yield* Workflows).pageJobs("repo", query);
  });
const jobIds = (query: WorkflowJobPageQuery) =>
  page(query).pipe(Effect.map(({ jobs }) => jobs.map(({ jobId }) => jobId)));

describe.skipIf(!databaseUrl)("workflow job pages by origin (PostgreSQL)", () => {
  it.effect("lists classic jobs unless board jobs are asked for", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* seed;

        expect(yield* jobIds({ view: "history" })).toEqual(["automation", "manual"]);
        expect(yield* jobIds({ view: "history", origin: "classic" })).toEqual([
          "automation",
          "manual",
        ]);
        expect(yield* jobIds({ view: "history", origin: "board" })).toEqual(["board"]);
      }),
    ),
  );

  it.effect("pages classic jobs past board jobs and keeps the cursor to its filter", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* seed;
        const first = yield* page({ view: "history", limit: 1 });
        expect(first.jobs.map(({ jobId }) => jobId)).toEqual(["automation"]);
        const cursor = first.nextCursor ?? "";

        expect(yield* jobIds({ view: "history", cursor })).toEqual(["manual"]);
        expect(yield* jobIds({ view: "history", origin: "classic", cursor })).toEqual(["manual"]);
        const refused = yield* Effect.flip(page({ view: "history", origin: "board", cursor }));
        expect(refused._tag).toBe("WorkflowInvalidError");
      }),
    ),
  );
});
