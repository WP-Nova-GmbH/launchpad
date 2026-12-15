import { describe, expect, it } from "vite-plus/test";
import type { BoardCardJob, CardStop } from "@t3tools/contracts/boards";
import { cardNow } from "./cardNow.ts";
import { card, job, stage } from "./testBoard.ts";

const implement = stage("implement", ["review"]);
const holding = stage("parked");
const failed: CardStop = {
  reason: "job_failed",
  detail: "Tests failed",
  at: "2026-12-14T10:00:00.000Z",
};

const nowFor = (
  status: BoardCardJob["status"] | null,
  overrides: Parameters<typeof card>[2] = {},
  where: Parameters<typeof cardNow>[2] = implement,
) => {
  const subject = card("1", "implement", overrides);
  return cardNow(subject, status ? job(status) : null, where);
};

describe("card now", () => {
  it("asks for the review with the review's own action", () => {
    expect(nowFor("awaiting_review")).toEqual({
      tone: "attention",
      title: "Needs you",
      detail: "Answer the Review",
      since: null,
      action: { kind: "open_review", jobId: "job-awaiting_review" },
    });
  });

  it("asks for input and other attention through the job", () => {
    expect(nowFor("awaiting_input")).toMatchObject({
      tone: "attention",
      detail: "Answer the Input",
      action: { kind: "open_job", jobId: "job-awaiting_input" },
    });
    const flagged = cardNow(card("1", "implement"), job("running", true), implement);
    expect(flagged).toMatchObject({
      tone: "attention",
      detail: "Waiting for you",
      action: { kind: "open_job", jobId: "job-running" },
    });
  });

  it("names the stage a job is running in and offers to watch it", () => {
    for (const status of ["running", "finishing", "paused"] as const)
      expect(nowFor(status)).toMatchObject({
        tone: "active",
        title: "Running in Implement",
        action: { kind: "watch_job", jobId: `job-${status}` },
      });
    expect(cardNow(card("1", "implement"), job("running"), undefined).title).toBe("Running");
  });

  it("waits without an action for a VM or a cancel", () => {
    for (const status of ["queued", "dispatching", "preparing", "waiting_capacity"] as const)
      expect(nowFor(status)).toMatchObject({
        tone: "waiting",
        title: "Waiting for a VM",
        action: null,
      });
    expect(nowFor("cancelling")).toMatchObject({
      tone: "waiting",
      title: "Cancelling",
      action: null,
    });
  });

  it("waits in the stage when no job is live", () => {
    for (const status of [null, "done", "failed", "cancelled"] as const)
      expect(nowFor(status)).toMatchObject({
        tone: "idle",
        title: "Waiting in Implement",
        action: null,
      });
    expect(nowFor(null, {}, holding).title).toBe("Waiting in Parked");
    expect(cardNow(card("1", "implement"), null, undefined).title).toBe("Waiting");
  });

  it("explains a stop and offers Run again only when the stage can run", () => {
    expect(nowFor("failed", { stop: failed })).toEqual({
      tone: "stopped",
      title: "The stage's job failed",
      detail: "Tests failed",
      since: failed.at,
      action: { kind: "run_again" },
    });
    expect(nowFor(null, { stop: failed }, holding).action).toBeNull();
    expect(nowFor("cancelling", { stop: failed }).action).toBeNull();
  });

  it("shows a closed card as closed, and how it comes back, whatever else it carries", () => {
    expect(
      nowFor("awaiting_review", {
        state: "closed",
        stop: failed,
        closedAt: "2026-12-14T11:00:00.000Z",
      }),
    ).toEqual({
      tone: "closed",
      title: "Closed",
      detail:
        "It reopens in the landing stage when its Linear issue matches the board's intake again.",
      since: "2026-12-14T11:00:00.000Z",
      action: null,
    });
  });
});
