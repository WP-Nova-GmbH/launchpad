import { ProviderDriverKind, defaultInstanceIdForDriver } from "@t3tools/contracts";
import {
  WORKFLOW_VM_DEFAULT_CODEX_MODEL,
  type WorkflowDefinition,
  type WorkflowVmModelCatalog,
} from "@t3tools/contracts/workflows";

const codexInstanceId = defaultInstanceIdForDriver(ProviderDriverKind.make("codex"));
const claudeInstanceId = defaultInstanceIdForDriver(ProviderDriverKind.make("claudeAgent"));

/** Git short branch names without ref expressions or checkout history expansion. */
function validBranchName(branch: string) {
  return (
    branch !== "HEAD" &&
    !branch.startsWith("-") &&
    !branch.endsWith(".") &&
    !branch.includes("..") &&
    !branch.includes("@{") &&
    !Array.from(branch).some(
      (char) => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127 || "~^:?*[\\".includes(char),
    ) &&
    branch.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock"))
  );
}

export function vmWorkflowDefinitionIssue(
  baseBranch: string | null,
  steps: WorkflowDefinition["steps"],
  catalog: WorkflowVmModelCatalog | null,
): string | null {
  if (baseBranch !== null && !validBranchName(baseBranch)) return "Enter a valid Git branch name.";
  let stageInstanceId: string | null = null;
  for (const step of steps) {
    if (step.kind !== "agent") continue;
    const stepInstanceId = step.modelSelection?.instanceId ?? codexInstanceId;
    if (stageInstanceId !== null && stepInstanceId !== stageInstanceId)
      return "Steps in one stage use one provider.";
    stageInstanceId = stepInstanceId;
    if (!step.modelSelection) {
      if (catalog && !catalog.models.some(({ slug }) => slug === WORKFLOW_VM_DEFAULT_CODEX_MODEL))
        return "The workflow VM build does not support the managed default Codex model.";
      continue;
    }
    const { instanceId, model, options } = step.modelSelection;
    if (instanceId !== codexInstanceId && instanceId !== claudeInstanceId)
      return "Choose a managed Codex or Claude model for this VM workflow.";
    if (!catalog)
      return "This VM build has no verified model catalog. Verify its models or choose the managed default before saving.";
    const providerCatalog = instanceId === claudeInstanceId ? catalog.claude : catalog;
    if (!providerCatalog)
      return "This runner build has no Claude models. Rebuild the runner template.";
    const selected = providerCatalog.models.find((entry) => entry.slug === model);
    if (!selected) return "Choose a model supported by this VM build.";
    const seen = new Set<string>();
    for (const option of options ?? []) {
      const descriptor = selected.capabilities?.optionDescriptors?.find(
        ({ id }) => id === option.id,
      );
      if (
        seen.has(option.id) ||
        !descriptor ||
        (descriptor.type === "boolean"
          ? typeof option.value !== "boolean"
          : !descriptor.options.some(({ id }) => id === option.value))
      ) {
        return "Choose model options supported by this VM build.";
      }
      seen.add(option.id);
    }
  }
  return null;
}
