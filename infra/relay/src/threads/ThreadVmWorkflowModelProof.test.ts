import { describe, expect, it } from "vite-plus/test";
import {
  runnableWorkflowVmModelCatalog,
  runsWorkflowVmExecution,
  verifiedWorkflowVmModelProof,
} from "./ThreadVmWorkflowModelProof.ts";

const model = (slug: string) => ({ slug, name: slug, isCustom: false, capabilities: null });
const codex = { defaultModel: "gpt-codex", models: [model("gpt-codex")] };
const claude = {
  defaultModel: "claude-fable-5-1",
  models: [model("claude-fable-5-1"), model("claude-opus-5-5")],
};
const read = (proof: Record<string, unknown>) =>
  verifiedWorkflowVmModelProof(
    JSON.stringify({ templateRef: "template", buildId: "build", ...proof }),
    "template",
    "build",
  );

describe("verifiedWorkflowVmModelProof", () => {
  it("reads a v2 proof as a build without Claude models", () => {
    const proof = read({ schemaVersion: 2, catalog: codex, isolationVersion: 6 });
    expect(proof?.catalog).toEqual(codex);
    expect(proof && runnableWorkflowVmModelCatalog(proof).claude).toBeUndefined();
  });

  it("refuses Claude models in a v2 proof", () => {
    expect(read({ schemaVersion: 2, catalog: { ...codex, claude } })).toBeUndefined();
  });

  it("refuses duplicate, custom or default-less Claude catalogs", () => {
    for (const bad of [
      { ...claude, models: [...claude.models, model("claude-opus-5-5")] },
      { ...claude, models: [{ ...model("claude-fable-5-1"), isCustom: true }] },
      { ...claude, defaultModel: "claude-sonnet-5" },
      {
        ...claude,
        models: [
          model("claude-fable-5-1"),
          ...Array.from({ length: 32 }, (_, index) => model(`claude-${index}`)),
        ],
      },
    ])
      expect(read({ schemaVersion: 3, catalog: { ...codex, claude: bad } })).toBeUndefined();
  });

  it("offers Claude models only once the build proves it can run them", () => {
    const proof = (isolationVersion?: number) =>
      read({ schemaVersion: 3, catalog: { ...codex, claude }, isolationVersion })!;
    expect(runnableWorkflowVmModelCatalog(proof(6)).claude).toEqual(claude);
    expect(runnableWorkflowVmModelCatalog(proof(5))).toEqual(codex);
    expect(runnableWorkflowVmModelCatalog(proof())).toEqual(codex);
  });

  it("runs workflows on a Codex proof or a Claude proof that carries Claude models", () => {
    const proof = (isolationVersion: number | undefined, catalog: object) =>
      read({ schemaVersion: 3, catalog, isolationVersion });
    expect(runsWorkflowVmExecution(proof(5, codex))).toBe(true);
    expect(runsWorkflowVmExecution(proof(5, { ...codex, claude }))).toBe(true);
    expect(runsWorkflowVmExecution(proof(6, { ...codex, claude }))).toBe(true);
    expect(runsWorkflowVmExecution(proof(6, codex))).toBe(false);
    expect(runsWorkflowVmExecution(proof(4, codex))).toBe(false);
    expect(runsWorkflowVmExecution(proof(7, { ...codex, claude }))).toBe(false);
    expect(runsWorkflowVmExecution(proof(undefined, codex))).toBe(false);
    expect(runsWorkflowVmExecution(undefined)).toBe(false);
  });
});
