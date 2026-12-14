import { TrimmedNonEmptyString } from "@t3tools/contracts";
import {
  WorkflowVmModelCatalog,
  type WorkflowVmProviderModelCatalog,
} from "@t3tools/contracts/workflows";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const WORKFLOW_VM_MODEL_PROOF_VERSION = 3;
export const WORKFLOW_VM_ISOLATION_VERSION = 5;
export const WORKFLOW_VM_CLAUDE_ISOLATION_VERSION = 6;

const builtInCatalog = (catalog: WorkflowVmProviderModelCatalog) => {
  const slugs = new Set(catalog.models.map(({ slug }) => slug));
  return (
    slugs.size === catalog.models.length &&
    slugs.size <= 32 &&
    slugs.has(catalog.defaultModel) &&
    catalog.models.every(
      ({ isCustom, slug, name }) => !isCustom && slug.length <= 128 && name.length <= 256,
    )
  );
};

export const WorkflowVmModelProof = Schema.Struct({
  schemaVersion: Schema.Literals([2, 3]),
  templateRef: TrimmedNonEmptyString,
  buildId: TrimmedNonEmptyString,
  catalog: WorkflowVmModelCatalog,
  isolationVersion: Schema.optional(Schema.Int),
}).check(
  Schema.makeFilter(
    ({ schemaVersion, catalog }) =>
      (builtInCatalog(catalog) &&
        (!catalog.claude || (schemaVersion === 3 && builtInCatalog(catalog.claude)))) ||
      "Expected unique built-in VM models including the managed default.",
  ),
);
export type WorkflowVmModelProof = typeof WorkflowVmModelProof.Type;

const decodeProof = Schema.decodeUnknownOption(Schema.fromJsonString(WorkflowVmModelProof));

/** Different builds can complete their smoke checks concurrently without replacing each other's proof. */
export const workflowVmModelProofPath = (selectionPath: string, buildId: string) =>
  `${selectionPath}.workflow-models.${buildId}.json`;

export function verifiedWorkflowVmModelProof(
  content: string,
  templateRef: string,
  buildId: string,
) {
  if (content.length > 64 * 1024) return undefined;
  const proof = Option.getOrUndefined(decodeProof(content));
  return proof?.templateRef === templateRef && proof.buildId === buildId ? proof : undefined;
}

export const runsWorkflowVmExecution = (proof: WorkflowVmModelProof | undefined) =>
  proof?.isolationVersion === WORKFLOW_VM_ISOLATION_VERSION ||
  (proof?.isolationVersion === WORKFLOW_VM_CLAUDE_ISOLATION_VERSION &&
    proof.catalog.claude !== undefined);

export function runnableWorkflowVmModelCatalog({
  catalog,
  isolationVersion = 0,
}: WorkflowVmModelProof): WorkflowVmModelCatalog {
  const { claude, ...codex } = catalog;
  return claude && isolationVersion >= WORKFLOW_VM_CLAUDE_ISOLATION_VERSION ? catalog : codex;
}
