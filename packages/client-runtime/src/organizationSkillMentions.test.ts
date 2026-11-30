import { describe, expect, it } from "vite-plus/test";
import {
  insertOrganizationSkill,
  matchOrganizationSkills,
  organizationSkillTrigger,
  remainingOrganizationSkills,
} from "./organizationSkillMentions.ts";

describe("composing with organization skills", () => {
  it("selects in the middle of an instruction and retains its suffix", () => {
    const text = "Check /rev before publishing";
    expect(insertOrganizationSkill(text, "Check /rev".length, "review")).toEqual({
      text: "Check $org:review before publishing",
      cursor: "Check $org:review".length,
      organizationSkills: ["review"],
    });
    expect(organizationSkillTrigger("Read doc/guide", 14)).toBeNull();
    expect(
      matchOrganizationSkills([{ name: "review", description: "Inspect diffs" }], "diff"),
    ).toHaveLength(1);
  });
  it("replaces a partially selected slash token and keeps the selection limit", () => {
    expect(insertOrganizationSkill("Try /revword then", 8, "review")?.text).toBe(
      "Try $org:review then",
    );
    const names = Array.from({ length: 16 }, (_, i) => "skill-" + i);
    expect(insertOrganizationSkill("/new", 4, "other", names)).toBeNull();
    expect(insertOrganizationSkill("/dup", 4, names[0]!, names)).toBeNull();
  });
  it("keeps one explicit selection per name while leaving typed examples alone", () => {
    const first = insertOrganizationSkill("Quote $review. Use /rev", 23, "review")!;
    expect(first.organizationSkills).toEqual(["review"]);
    const withRepeat = first.text + "/rev";
    expect(
      insertOrganizationSkill(withRepeat, withRepeat.length, "review", first.organizationSkills),
    ).toBeNull();
    expect(remainingOrganizationSkills("Use $org:review ", ["review"], first.text)).toEqual([
      "review",
    ]);
    expect(remainingOrganizationSkills("Quote $review.", ["review"], first.text)).toEqual([]);
    expect(
      remainingOrganizationSkills(
        "Entirely replaced with quoted `$org:review`",
        ["review"],
        first.text,
      ),
    ).toEqual([]);
  });
  it("only keeps explicitly selected complete mentions through edits and retries", () => {
    expect(remainingOrganizationSkills("Issue says $deploy and $org:review", ["review"])).toEqual([
      "review",
    ]);
    expect(remainingOrganizationSkills("Use $org:reviewer", ["review"])).toEqual([]);
    expect(remainingOrganizationSkills("The $org:review", [])).toEqual([]);
    expect(
      remainingOrganizationSkills(
        "Quoted $org:review only",
        ["review"],
        "Quoted $org:review only; apply $org:review",
      ),
    ).toEqual([]);
    expect(remainingOrganizationSkills("Only the quoted $review remains", ["review"])).toEqual([]);
  });
});
