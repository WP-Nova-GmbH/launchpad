import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import { WORKFLOW_VM_DEFAULT_CODEX_MODEL, type WorkflowStep } from "@t3tools/contracts/workflows";
import { vmWorkflowDefinitionIssue } from "../jobs/WorkflowTarget.ts";

const definition: { readonly steps: ReadonlyArray<WorkflowStep> } = {
  steps: [
    { kind: "agent", id: "agent", title: "Agent", instruction: "Implement", modelSelection: null },
  ],
};

describe("VM workflow definition checks", () => {
  it("accepts literal branches and rejects invalid refs and checkout history syntax", () => {
    for (const branch of [null, "release/1.x", "heads/main", "feat/café"])
      expect(vmWorkflowDefinitionIssue(branch, definition.steps, null)).toBeNull();
    for (const branch of [
      "HEAD",
      "-topic",
      "a b",
      "@{-1}",
      "a..b",
      "a//b",
      "a/.b",
      "a.lock/b",
      "a/b.",
      "a\\b",
    ])
      expect(vmWorkflowDefinitionIssue(branch, definition.steps, null)).toMatch(/branch name/);
  });

  it("accepts only managed models and options verified by the selected VM build", () => {
    const catalog = {
      defaultModel: "codex-verified",
      models: [
        { slug: "codex-verified", name: "Codex verified", isCustom: false, capabilities: null },
      ],
    };
    const steps = (
      model: string,
      instance = "codex",
      options?: [{ id: string; value: string }],
    ) => [
      {
        kind: "agent" as const,
        id: "agent",
        title: "Agent",
        instruction: "Implement",
        modelSelection: {
          instanceId: ProviderInstanceId.make(instance),
          model,
          ...(options ? { options } : {}),
        },
      },
    ];
    expect(vmWorkflowDefinitionIssue(null, steps("codex-verified"), catalog)).toBeNull();
    expect(
      vmWorkflowDefinitionIssue(null, steps("codex-verified", "personal-codex"), catalog),
    ).toMatch(/managed Codex/);
    expect(vmWorkflowDefinitionIssue(null, steps("codex-verified"), null)).toMatch(
      /Verify its models or choose the managed default/,
    );
    expect(vmWorkflowDefinitionIssue(null, steps("codex-other"), catalog)).toMatch(
      /model supported/,
    );
    expect(
      vmWorkflowDefinitionIssue(
        null,
        steps("codex-verified", "codex", [{ id: "effort", value: "high" }]),
        catalog,
      ),
    ).toMatch(/options supported/);
  });

  it("accepts Claude steps only from the build's Claude models, one provider per stage", () => {
    const verified = (slug: string) => ({ slug, name: slug, isCustom: false, capabilities: null });
    const codex = {
      defaultModel: WORKFLOW_VM_DEFAULT_CODEX_MODEL,
      models: [verified(WORKFLOW_VM_DEFAULT_CODEX_MODEL)],
    };
    const catalog = {
      ...codex,
      claude: { defaultModel: "claude-fable-5-1", models: [verified("claude-fable-5-1")] },
    };
    const agent = (id: string, instanceId: string | null, model = "claude-fable-5-1") => ({
      kind: "agent" as const,
      id,
      title: id,
      instruction: "Implement",
      modelSelection: instanceId
        ? { instanceId: ProviderInstanceId.make(instanceId), model }
        : null,
    });
    const claude = agent("claude", "claudeAgent");
    expect(
      vmWorkflowDefinitionIssue(null, [claude, agent("next", "claudeAgent")], catalog),
    ).toBeNull();
    expect(vmWorkflowDefinitionIssue(null, [claude], codex)).toBe(
      "This runner build has no Claude models. Rebuild the runner template.",
    );
    expect(
      vmWorkflowDefinitionIssue(null, [agent("claude", "claudeAgent", "claude-gone")], catalog),
    ).toMatch(/model supported/);
    expect(
      vmWorkflowDefinitionIssue(
        null,
        [
          {
            ...claude,
            modelSelection: {
              ...claude.modelSelection!,
              options: [{ id: "effort", value: "high" }],
            },
          },
        ],
        catalog,
      ),
    ).toMatch(/options supported/);
    for (const mixed of [
      [agent("codex", "codex", WORKFLOW_VM_DEFAULT_CODEX_MODEL), claude],
      [agent("default", null), claude],
      [claude, agent("default", null)],
    ])
      expect(vmWorkflowDefinitionIssue(null, mixed, catalog)).toBe(
        "Steps in one stage use one provider.",
      );
  });

  it("requires a verified catalog to offer Sol for steps using the managed default", () => {
    const astra = { slug: "gpt-6-astra", name: "Astra", isCustom: false, capabilities: null };
    const sol = { slug: "gpt-6.1-sol", name: "Sol", isCustom: false, capabilities: null };
    const catalog = { defaultModel: astra.slug, models: [astra] };
    expect(vmWorkflowDefinitionIssue(null, definition.steps, catalog)).toMatch(
      /does not support the managed default Codex model/,
    );
    expect(
      vmWorkflowDefinitionIssue(null, definition.steps, { ...catalog, models: [astra, sol] }),
    ).toBeNull();
  });
});
