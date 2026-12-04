import { ProviderDriverKind, defaultInstanceIdForDriver } from "@t3tools/contracts";
import {
  WORKFLOW_VM_DEFAULT_CODEX_MODEL,
  WORKFLOW_VM_DEFAULT_CODEX_REASONING_EFFORT,
  workflowCommitSubjectStartIssue,
  type RepositoryWorkflow,
  type RepositoryWorkflowJob,
} from "@t3tools/contracts/workflows";
import * as Effect from "effect/Effect";
import type { ThreadVmRuntimeSettings } from "../threads/ThreadVmRuntimeConfiguration.ts";
import { Workflows } from "./Workflows.ts";
import { vmWorkflowDefinitionIssue } from "./WorkflowTarget.ts";

const managedDefault = () => ({
  instanceId: defaultInstanceIdForDriver(ProviderDriverKind.make("codex")),
  model: WORKFLOW_VM_DEFAULT_CODEX_MODEL,
  options: [{ id: "reasoningEffort", value: WORKFLOW_VM_DEFAULT_CODEX_REASONING_EFFORT }],
});

// Generic project creation leaves its default model unset. Freeze each Agent's
// effective model here so the guest can start with the admitted selection.
const withEffectiveModels = (definition: RepositoryWorkflow): RepositoryWorkflow => ({
  ...definition,
  definition: {
    ...definition.definition,
    steps: definition.definition.steps.map((step) =>
      step.kind === "agent" && step.modelSelection === null
        ? { ...step, modelSelection: managedDefault() }
        : step,
    ),
  },
});

export const readVmRunDefinition = Effect.fnUntraced(function* (
  job: RepositoryWorkflowJob,
  automatic: boolean,
  catalog: ThreadVmRuntimeSettings["workflowModelCatalog"],
) {
  const definition = yield* (yield* Workflows).get(job.workflowId);
  if (
    !definition ||
    (definition.archived && job.origin?.kind === "board") ||
    definition.definition.target.kind !== "vm"
  )
    return { kind: "missing" } as const;
  const subjectIssue =
    !automatic && workflowCommitSubjectStartIssue(definition.definition, job.board?.issueKey);
  if (subjectIssue) return { kind: "rejected", definition, issue: subjectIssue } as const;
  const modelIssue = vmWorkflowDefinitionIssue(
    definition.definition.target.baseBranch,
    definition.definition.steps,
    catalog ?? null,
  );
  if (!catalog || modelIssue)
    return {
      kind: "blocked",
      detail: modelIssue ?? "Verify the workflow VM build before starting this run.",
    } as const;
  const firstAgent = definition.definition.steps.find((step) => step.kind === "agent");
  return {
    kind: "ready",
    definition,
    baseBranch: definition.definition.target.baseBranch,
    workflow: withEffectiveModels(definition),
    publishing: definition.definition.steps.some((step) => step.kind === "action"),
    initialModel: firstAgent?.modelSelection ?? managedDefault(),
  } as const;
});
