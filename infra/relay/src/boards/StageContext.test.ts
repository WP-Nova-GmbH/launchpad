import { describe, expect, it } from "@effect/vitest";
import { STAGE_INSTRUCTION_LIMIT, cardIssueContext, stageInstruction } from "./StageContext.ts";

const note = (stageName: string, length: number, fill = stageName[0] ?? "n") => ({
  stageName,
  note: fill.repeat(length),
});
const longName = (index: number) => `Stage ${index} ${"x".repeat(110)}`;

describe("stage instruction", () => {
  it("is the issue context alone when no stage left a note", () => {
    expect(stageInstruction({ issue: "Issue ENG-1: Fix it", notes: [] })).toBe(
      "Issue ENG-1: Fix it",
    );
  });

  it("preserves the full issue and only spends remaining space on notes", () => {
    for (const length of [16_001, 31_900, 31_999, STAGE_INSTRUCTION_LIMIT]) {
      const issue = "i".repeat(length);
      const text = stageInstruction({ issue, notes: [note(longName(1), 8_000)] });
      expect(text.startsWith(issue)).toBe(true);
      expect(text.length).toBeLessThanOrEqual(STAGE_INSTRUCTION_LIMIT);
    }
  });

  it("leaves valid Unicode when a handoff note is cut through a surrogate pair", () => {
    const text = stageInstruction({
      issue: "i".repeat(28_000),
      notes: [{ stageName: "Code review", note: "✅💡".repeat(2_500) }],
    });
    expect(text.length).toBeLessThanOrEqual(STAGE_INSTRUCTION_LIMIT);
    expect(text).toContain("[Cut to fit the instruction limit.]");
    expect(new TextDecoder().decode(new TextEncoder().encode(text)) === text).toBe(true);
  });

  it("omits a note when the first code point cannot fit and keeps it at the boundary", () => {
    const header = "\n\n## Handoff notes from earlier stages\n\n### Review\n";
    const marker = "\n[Cut to fit the instruction limit.]";
    const issue = "i".repeat(STAGE_INSTRUCTION_LIMIT - header.length - marker.length - 2);
    const notes = [{ stageName: "Review", note: "💡".repeat(100) }];
    expect(stageInstruction({ issue, notes })).toBe(issue + header + "💡" + marker);
    expect(stageInstruction({ issue: issue + "i", notes })).toBe(
      issue +
        "i\n\n## Handoff notes from earlier stages\n\nLeft out to fit the instruction limit: Review.",
    );
  });

  it("keeps every note whole, newest first, under its stage name when they fit", () => {
    const text = stageInstruction({
      issue: "Issue ENG-1: Fix it",
      notes: [
        { stageName: "Review", note: "Two tests fail." },
        { stageName: "Implement", note: "Added the parser." },
      ],
    });
    expect(text).toBe(
      [
        "Issue ENG-1: Fix it",
        "",
        "## Handoff notes from earlier stages",
        "",
        "### Review",
        "Two tests fail.",
        "",
        "### Implement",
        "Added the parser.",
      ].join("\n"),
    );
  });

  it("cuts the first note that does not fit and lists the stages left out", () => {
    const text = stageInstruction({
      issue: "i".repeat(16_000),
      notes: [note("Review", 8_000), note("Implement", 8_000), note("Plan", 8_000)],
    });
    expect(text.length).toBeLessThanOrEqual(STAGE_INSTRUCTION_LIMIT);
    expect(text).toContain(`### Review\n${"R".repeat(8_000)}\n\n### Implement\nIII`);
    expect(text).toContain("[Cut to fit the instruction limit.]");
    expect(text.endsWith("\n\nLeft out to fit the instruction limit: Plan.")).toBe(true);
    expect(text).not.toContain("### Plan");
  });

  it("lists a note that cannot keep any text instead of cutting it", () => {
    const issue = "i".repeat(16_000);
    const listed = "\n\nLeft out to fit the instruction limit: Implement.";
    const fits =
      STAGE_INSTRUCTION_LIMIT -
      issue.length -
      "\n\n## Handoff notes from earlier stages".length -
      "\n\n### Review\n".length -
      listed.length;
    const text = stageInstruction({
      issue,
      notes: [{ stageName: "Review", note: "r".repeat(fits) }, note("Implement", 100)],
    });
    expect(text).toHaveLength(STAGE_INSTRUCTION_LIMIT);
    expect(text).not.toContain("### Implement");
    expect(text.endsWith(listed)).toBe(true);
  });

  it("stays within the limit for the largest board and the longest notes and names", () => {
    const notes = Array.from({ length: 19 }, (_, index) => note(longName(index), 8_000, "n"));
    const text = stageInstruction({ issue: "i".repeat(16_000), notes });
    expect(text.length).toBeLessThanOrEqual(STAGE_INSTRUCTION_LIMIT);
    expect(text).toContain(`Left out to fit the instruction limit: ${longName(2)}`);
    expect(text).toContain(longName(18));
  });

  it("describes a card's issue from its identifier, title and link", () => {
    expect(
      cardIssueContext({
        workspaceId: "workspace",
        issueId: "1",
        identifier: "ENG-1",
        title: "Fix it",
        url: "https://linear.app/team/issue/ENG-1",
      }),
    ).toBe("Issue ENG-1: Fix it\nLink: https://linear.app/team/issue/ENG-1");
  });
});
