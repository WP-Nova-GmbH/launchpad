import type { BoardAttentionCard } from "@t3tools/contracts/boards";
import { describe, expect, it } from "vite-plus/test";
import {
  attentionCardDetail,
  attentionCardTitle,
  attentionReason,
  groupAttentionCards,
  workflowRunsTitle,
} from "./attention.ts";

const repositories = { web: "Web app", api: "API" } as const;
const stages = { todo: 0, implement: 1, review: 2 } as const;

const attentionCard = (
  cardId: string,
  repositoryId: keyof typeof repositories,
  stageId: keyof typeof stages,
  since: string,
): BoardAttentionCard => ({
  cardId,
  repositoryId,
  repositoryName: repositories[repositoryId],
  issueIdentifier: `ENG-${cardId}`,
  title: `Issue ${cardId}`,
  stageId,
  stageName: stageId.charAt(0).toUpperCase() + stageId.slice(1),
  stagePosition: stages[stageId],
  stopReason: null,
  jobStatus: "awaiting_review",
  since,
});

describe("cards that need a person", () => {
  it("groups by repository name, then stage position, with arrivals oldest first", () => {
    const groups = groupAttentionCards([
      attentionCard("1", "web", "review", "2026-12-04T10:05:00.000Z"),
      attentionCard("2", "web", "todo", "2026-12-04T10:01:00.000Z"),
      attentionCard("3", "api", "implement", "2026-12-04T10:02:00.000Z"),
      attentionCard("4", "web", "review", "2026-12-04T09:00:00+00:00"),
      attentionCard("5", "web", "implement", "2026-12-04T10:03:00.000Z"),
      attentionCard("6", "web", "review", "2026-12-04T10:04:00.000Z"),
    ]);
    expect(
      groups.map(({ repositoryName, stages }) => [
        repositoryName,
        stages.map(({ stageName, cards }) => [stageName, cards.map(({ cardId }) => cardId)]),
      ]),
    ).toEqual([
      ["API", [["Implement", ["3"]]]],
      [
        "Web app",
        [
          ["Todo", ["2"]],
          ["Implement", ["5"]],
          ["Review", ["4", "6", "1"]],
        ],
      ],
    ]);
    expect(groupAttentionCards([])).toEqual([]);
  });

  it("names a stop's reason over the job, and what the job waits for otherwise, as the board does", () => {
    const reason = (
      stopReason: BoardAttentionCard["stopReason"],
      jobStatus: BoardAttentionCard["jobStatus"],
    ) => attentionReason({ stopReason, jobStatus });
    expect(reason("job_failed", "failed")).toBe("The stage's job failed");
    expect(reason("job_cancelled", null)).toBe("The stage's job was cancelled");
    expect(reason("route_invalid", "done")).toBe("The agent gave no usable route");
    expect(reason("needs_attention", "awaiting_review")).toBe("Sent back too many times");
    expect(reason(null, "awaiting_review")).toBe("Answer the Review");
    expect(reason(null, "awaiting_input")).toBe("Answer the Input");
    expect(reason(null, "preparing")).toBe("Waiting for you");
    expect(reason(null, null)).toBe("Waiting for you");
  });

  it("leads a card's detail with its reason, then where it is", () => {
    const card = attentionCard("1", "web", "review", "2026-12-04T10:00:00.000Z");
    expect(attentionCardDetail(card)).toBe("Answer the Review · Web app · Review");
    expect(attentionCardDetail({ ...card, stopReason: "route_invalid", repositoryName: "" })).toBe(
      "The agent gave no usable route · Review",
    );
  });

  it("titles a card by whichever of its issue key and title it has", () => {
    expect(attentionCardTitle({ issueIdentifier: "ENG-1", title: "Fix login" })).toBe(
      "ENG-1 · Fix login",
    );
    expect(attentionCardTitle({ issueIdentifier: "ENG-1", title: "" })).toBe("ENG-1");
    expect(attentionCardTitle({ issueIdentifier: "", title: "Fix login" })).toBe("Fix login");
  });
});

describe("workflow runs title", () => {
  it("counts classic runs and cards that need a person once either has loaded", () => {
    const cards = [attentionCard("1", "web", "review", "2026-12-04T10:00:00.000Z")];
    expect(workflowRunsTitle(null, null)).toBe("Workflow Runs");
    expect(workflowRunsTitle(0, { cards, truncated: false })).toBe("Workflow Runs (1)");
    expect(workflowRunsTitle(2, null)).toBe("Workflow Runs (2)");
    expect(workflowRunsTitle(null, { cards, truncated: true })).toBe("Workflow Runs (1+)");
  });
});
