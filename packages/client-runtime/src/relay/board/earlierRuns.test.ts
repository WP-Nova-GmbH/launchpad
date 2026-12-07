import type { RepositoryWorkflowJobSummary, WorkflowJobPage } from "@t3tools/contracts/workflows";
import { describe, expect, it } from "vite-plus/test";
import { createEarlierRuns, type EarlierRunsQuery } from "./earlierRuns.ts";

const run = (
  jobId: string,
  createdAt: string,
  status: RepositoryWorkflowJobSummary["status"] = "done",
): RepositoryWorkflowJobSummary => ({
  jobId,
  repositoryId: "repo",
  workflowId: "workflow",
  runtime: null,
  instruction: `Run ${jobId}`,
  status,
  detail: null,
  createdAt: `2026-11-${createdAt}T10:00:00.000Z`,
  updatedAt: `2026-11-${createdAt}T10:00:00.000Z`,
});

function relay(pages: Record<string, WorkflowJobPage | Error>) {
  const reads: Array<string> = [];
  const readPage = async (query: EarlierRunsQuery) => {
    const key = `${query.view}:${query.cursor ?? ""}`;
    reads.push(key);
    const page = pages[key];
    if (!page) throw new Error(`Unexpected read ${key}`);
    if (page instanceof Error) throw page;
    return page;
  };
  return { reads, readPage };
}

const ids = (runs: ReturnType<typeof createEarlierRuns>) =>
  runs.getSnapshot().jobs.map((job) => job.jobId);

describe("earlier runs", () => {
  it("lists running and finished classic jobs newest first as history pages arrive", async () => {
    const { reads, readPage } = relay({
      "active:": { jobs: [run("old-running", "02", "running")], nextCursor: "more-active" },
      "active:more-active": {
        jobs: [run("new-review", "20", "awaiting_review")],
        nextCursor: null,
      },
      "history:": { jobs: [run("done-18", "18"), run("done-10", "10")], nextCursor: "page-2" },
      "history:page-2": { jobs: [run("done-05", "05"), run("done-01", "01")], nextCursor: null },
    });
    const runs = createEarlierRuns(readPage);

    await runs.loadMore();
    expect(ids(runs)).toEqual(["new-review", "done-18", "done-10"]);
    expect(runs.getSnapshot()).toMatchObject({ hasMore: true, loaded: true, error: null });

    await runs.loadMore();
    expect(ids(runs)).toEqual([
      "new-review",
      "done-18",
      "done-10",
      "done-05",
      "old-running",
      "done-01",
    ]);
    expect(runs.getSnapshot().hasMore).toBe(false);

    await runs.loadMore();
    expect(reads).toEqual(["active:", "active:more-active", "history:", "history:page-2"]);
  });

  it("keeps loaded runs after a failed page and continues from the same cursor", async () => {
    const pages: Record<string, WorkflowJobPage | Error> = {
      "active:": { jobs: [], nextCursor: null },
      "history:": { jobs: [run("done-18", "18")], nextCursor: "page-2" },
      "history:page-2": new Error("offline"),
    };
    const { reads, readPage } = relay(pages);
    const runs = createEarlierRuns(readPage);

    await runs.loadMore();
    await runs.loadMore();
    expect(ids(runs)).toEqual(["done-18"]);
    expect(runs.getSnapshot()).toMatchObject({
      error: "Could not load earlier runs.",
      hasMore: true,
      pending: false,
    });

    pages["history:page-2"] = {
      jobs: [run("done-18", "18"), run("done-03", "03")],
      nextCursor: null,
    };
    await runs.loadMore();
    expect(ids(runs)).toEqual(["done-18", "done-03"]);
    expect(runs.getSnapshot().error).toBeNull();
    expect(reads).toEqual(["active:", "history:", "history:page-2", "history:page-2"]);
  });

  it("shows a job that finished between reads once, as finished", async () => {
    const { readPage } = relay({
      "active:": { jobs: [run("moving", "12", "running")], nextCursor: null },
      "history:": { jobs: [run("moving", "12"), run("done-04", "04")], nextCursor: null },
    });
    const runs = createEarlierRuns(readPage);

    await runs.loadMore();

    expect(runs.getSnapshot().jobs.map(({ jobId, status }) => [jobId, status])).toEqual([
      ["moving", "done"],
      ["done-04", "done"],
    ]);
  });
});
