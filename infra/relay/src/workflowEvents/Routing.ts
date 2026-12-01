import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { and, eq } from "drizzle-orm";
import {
  WorkflowConflictError,
  WorkflowDefinition,
  WorkflowInvalidError,
  type RepositoryWorkflow,
  type SaveRepositoryWorkflow,
  type WorkflowTrigger,
} from "@t3tools/contracts/workflows";
import { stableStringify } from "@t3tools/shared/relaySigning";
import { RelayDb } from "../db.ts";
import { relayRepositoryWorkflows } from "../persistence/schema.ts";
import * as Sources from "../workflowSources/Store.ts";
import * as Fence from "./Fence.ts";
import { lockWorkflowTarget, vmWorkflowAutomationUnavailable } from "../jobs/WorkflowTarget.ts";
import { checkVmAutomationTarget, vmAutomationAvailable } from "./VmAutomation.ts";

export const automation = (value: RepositoryWorkflow["automation"] | null | undefined) => ({
  enabled: value?.enabled ?? false,
  trigger: value?.trigger
    ? { ...value.trigger, labelIds: [...new Set(value.trigger.labelIds)].sort() }
    : null,
  ...(value?.statusUpdates ? { statusUpdates: value.statusUpdates } : {}),
});
export const triggerKey = (trigger: WorkflowTrigger | null) => stableStringify(trigger);
export const statusUpdatesKey = (value: RepositoryWorkflow["automation"] | null | undefined) => {
  if (!value?.statusUpdates) return undefined;
  const { trigger, statusUpdates } = value;
  return stableStringify({
    connectionId: trigger?.connectionId,
    grantId: trigger?.grantId,
    teamId: trigger?.teamId,
    statusUpdates,
  });
};
const sameDefinition = Schema.toEquivalence(WorkflowDefinition);
const sameTarget = Schema.toEquivalence(WorkflowDefinition.fields.target);
export function isAutomationOffOnly(
  input: typeof SaveRepositoryWorkflow.Type,
  previous: RepositoryWorkflow | null,
) {
  return (
    previous?.automation?.enabled === true &&
    input.automation?.enabled === false &&
    input.archived === previous.archived &&
    sameDefinition(input.definition, previous.definition) &&
    triggerKey(automation(input.automation).trigger) ===
      triggerKey(automation(previous.automation).trigger) &&
    statusUpdatesKey(input.automation) === statusUpdatesKey(previous.automation)
  );
}
export const targetKey = (definition: RepositoryWorkflow["definition"]) =>
  stableStringify({
    ...(definition.target.kind === "machine"
      ? { environmentId: definition.target.environmentId, projectId: definition.target.projectId }
      : { target: definition.target }),
    actions: [
      ...new Set(definition.steps.filter((s) => s.kind === "action").map((s) => s.action)),
    ].sort(),
  });
export const EnableProof = Schema.Struct({
  epoch: Schema.Int,
  connectionId: Schema.String,
  generation: Schema.String,
  triggerKey: Schema.String,
  statusUpdatesKey: Schema.optionalKey(Schema.String),
  targetKey: Schema.String,
  canonicalKey: Schema.String,
});
export type EnableProof = typeof EnableProof.Type;
export interface SaveContext {
  readonly userId: string;
  readonly proof?: EnableProof;
  readonly statusUpdatesProof?: { readonly epoch: number; readonly key: string };
}
export interface RoutingRow {
  workflow_id: string;
  revision: number;
  source_application_id: string | null;
  source_workspace_id: string | null;
  routing_generation: number;
  effective_after: string | null;
  target_capability: unknown;
  record: RepositoryWorkflow;
}
export const read = Effect.fn("workflowEvents.readRouting")(function* (id: string) {
  const sql = (yield* RelayDb).$client;
  return (
    (yield* sql<RoutingRow>`SELECT * FROM relay_repository_workflows WHERE workflow_id=${id}`)[0] ??
    null
  );
});
const invalid = (message: string) => new WorkflowInvalidError({ message });
const conflict = () =>
  new WorkflowConflictError({
    message: "This workflow changed. Reload before saving; your draft has been retained.",
  });
export const save = Effect.fn("workflowEvents.saveRouting")(function* (
  record: RepositoryWorkflow,
  input: typeof SaveRepositoryWorkflow.Type,
  previous: RepositoryWorkflow | null,
  context: SaveContext | undefined,
) {
  if (!context) return yield* invalid("An authenticated repository maintainer is required.");
  const config = yield* Fence.configuration;
  const next = automation(record.automation);
  const statusKey = statusUpdatesKey(next);
  const changedStatusUpdates =
    statusKey !== undefined && statusKey !== statusUpdatesKey(previous?.automation);
  const target = record.definition.target;
  if (record.archived) next.enabled = false;
  if (statusKey && !next.trigger)
    return yield* invalid("Choose a Linear trigger before configuring status updates.");
  if (
    next.enabled &&
    target.kind === "vm" &&
    !(yield* vmAutomationAvailable(record.organizationId))
  )
    return yield* vmWorkflowAutomationUnavailable();
  if (
    next.enabled &&
    (!next.trigger || !config?.admissionEnabled || config.organizationId !== record.organizationId)
  )
    return yield* invalid("Automatic event admission is not enabled on this relay.");
  const db = yield* RelayDb;
  const sql = db.$client;
  const hint = yield* read(record.workflowId);
  const grantHint = next.trigger
    ? (yield* sql<Sources.Grant>`SELECT * FROM relay_workflow_repository_grants WHERE grant_id=${next.trigger.grantId}`)[0]
    : null;
  const connectionHint = grantHint ? yield* Sources.connection(grantHint.connection_id) : null;
  const keys = [
    ...(hint?.source_application_id && hint.source_workspace_id
      ? [[hint.source_application_id, hint.source_workspace_id] as const]
      : []),
    ...(connectionHint
      ? [[connectionHint.application_id, connectionHint.workspace_id] as const]
      : []),
  ];
  const unique = [...new Map(keys.map((k) => [stableStringify(k), k])).entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, v]) => v);
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        for (const [app, workspace] of unique) yield* Fence.lock(app, workspace);
        let bound: Effect.Success<ReturnType<typeof Sources.authority>> | null = null;
        if ((next.enabled || changedStatusUpdates) && next.trigger)
          bound = yield* Sources.authority(
            record.repositoryId,
            next.trigger.grantId,
            context.userId,
          );
        else yield* Sources.repositoryAuthority(record.repositoryId, context.userId, true);
        const current =
          (yield* sql<RoutingRow>`SELECT * FROM relay_repository_workflows WHERE workflow_id=${record.workflowId} FOR UPDATE`)[0] ??
          null;
        if (
          (current?.revision ?? 0) !== input.expectedRevision ||
          (current?.record.repositoryId && current.record.repositoryId !== record.repositoryId) ||
          (hint?.source_application_id ?? null) !== (current?.source_application_id ?? null) ||
          (hint?.source_workspace_id ?? null) !== (current?.source_workspace_id ?? null)
        )
          return yield* conflict();
        if (
          next.trigger &&
          (!grantHint ||
            grantHint.organization_id !== record.organizationId ||
            grantHint.repository_id !== record.repositoryId ||
            grantHint.connection_id !== next.trigger.connectionId) &&
          triggerKey(next.trigger) !== triggerKey(previous?.automation?.trigger ?? null)
        )
          return yield* invalid("The source grant does not belong to this repository.");
        const proof = context.proof;
        if (
          statusKey &&
          bound &&
          (!bound.connection.can_update_issue_status ||
            !bound.connection.viewer_id ||
            bound.connection.connection_id !== next.trigger?.connectionId ||
            bound.connection.organization_id !== record.organizationId)
        )
          return yield* invalid(
            "Ask an organization admin to enable Linear status updates for this connection.",
          );
        if (
          changedStatusUpdates &&
          !next.enabled &&
          (!bound ||
            context.statusUpdatesProof?.epoch !== bound.connection.authorization_epoch ||
            context.statusUpdatesProof.key !== statusKey)
        )
          return yield* invalid("Linear status validation changed. Refresh before saving.");
        if (
          next.enabled &&
          bound &&
          (!config ||
            !proof ||
            bound.connection.organization_id !== record.organizationId ||
            bound.connection.application_id !== config.applicationId ||
            bound.connection.connection_id !== next.trigger!.connectionId ||
            proof.epoch !== bound.connection.authorization_epoch ||
            proof.connectionId !== bound.connection.connection_id ||
            proof.generation !== config.generation ||
            proof.triggerKey !== triggerKey(next.trigger) ||
            proof.statusUpdatesKey !== statusKey ||
            proof.targetKey !== targetKey(record.definition))
        )
          return yield* invalid(
            "Source authority or target validation changed. Refresh before enabling.",
          );
        if (next.enabled) {
          const canonicalKey =
            target.kind === "vm"
              ? yield* checkVmAutomationTarget(sql, record, target, record.definition.steps, true)
              : yield* lockWorkflowTarget(
                  record.organizationId,
                  record.repositoryId,
                  record.definition,
                );
          if (canonicalKey !== proof?.canonicalKey)
            return yield* invalid(
              "The target repository binding changed. Refresh before enabling.",
            );
        }
        const old = automation(current?.record.automation);
        const changed =
          next.enabled &&
          (!old.enabled ||
            triggerKey(old.trigger) !== triggerKey(next.trigger) ||
            !current ||
            !sameTarget(current.record.definition.target, target));
        const stamp = yield* Fence.timestamp;
        const saved =
          current && isAutomationOffOnly(input, current.record)
            ? {
                ...current.record,
                revision: record.revision,
                automation: { ...old, enabled: false },
                updatedAt: stamp,
              }
            : { ...record, automation: next, updatedAt: stamp };
        const projection = {
          revision: saved.revision,
          record: saved,
          automationEnabled: next.enabled,
          sourceApplicationId:
            connectionHint?.application_id ??
            (next.trigger ? current?.source_application_id : null) ??
            null,
          sourceWorkspaceId:
            connectionHint?.workspace_id ??
            (next.trigger ? current?.source_workspace_id : null) ??
            null,
          triggerTeamId: next.trigger?.teamId ?? null,
          triggerEvent: next.trigger?.event ?? null,
          triggerGrantId: next.trigger?.grantId ?? null,
          routingGeneration: (current?.routing_generation ?? 0) + (changed ? 1 : 0),
          effectiveAfter: changed ? stamp : (current?.effective_after ?? null),
          targetCapability: next.enabled ? (proof ?? null) : (current?.target_capability ?? null),
        };
        const rows = current
          ? yield* db
              .update(relayRepositoryWorkflows)
              .set(projection)
              .where(
                and(
                  eq(relayRepositoryWorkflows.workflowId, saved.workflowId),
                  eq(relayRepositoryWorkflows.revision, input.expectedRevision),
                ),
              )
              .returning({ id: relayRepositoryWorkflows.workflowId })
          : yield* db
              .insert(relayRepositoryWorkflows)
              .values({
                workflowId: saved.workflowId,
                repositoryId: saved.repositoryId,
                ...projection,
              })
              .onConflictDoNothing()
              .returning({ id: relayRepositoryWorkflows.workflowId });
        if (!rows.length) return yield* conflict();
        return saved;
      }),
    )
    .pipe(Effect.catchTag("WorkflowSourceError", (e) => invalid(e.message)));
});
