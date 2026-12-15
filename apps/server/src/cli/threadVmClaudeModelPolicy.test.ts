import { describe, expect, it } from "vite-plus/test";
import { BUNDLED_CLAUDE_MODEL_CATALOG } from "../provider/ClaudeModelCatalog.ts";
import { managedClaudeModelPolicy } from "./threadVmClaudeModelPolicy.ts";

const catalogDefault = BUNDLED_CLAUDE_MODEL_CATALOG.models.find(({ model }) => model.isDefault);

describe("managedClaudeModelPolicy", () => {
  it("offers the built-in default to the packaged Claude Code", () => {
    const policy = managedClaudeModelPolicy("2.1.337");
    expect(policy?.defaultModel).toBe(catalogDefault?.model.slug);
    expect(new Set(policy?.models.map(({ slug }) => slug)).size).toBe(policy?.models.length);
    expect(policy?.models.map(({ slug }) => slug)).toContain(policy?.defaultModel);
  });

  it("drops models an older Claude Code cannot run and picks a default it can", () => {
    const policy = managedClaudeModelPolicy("0.0.1");
    const minVersions = new Map(
      BUNDLED_CLAUDE_MODEL_CATALOG.models.map((entry) => [
        entry.model.slug,
        entry.compatibility.minVersion,
      ]),
    );
    expect(policy?.models.length).toBeGreaterThan(0);
    expect(policy?.models.every(({ slug }) => minVersions.get(slug) === undefined)).toBe(true);
    expect(policy?.models.map(({ slug }) => slug)).toContain(policy?.defaultModel);
    expect(policy?.defaultModel).not.toBe(catalogDefault?.model.slug);
  });
});
