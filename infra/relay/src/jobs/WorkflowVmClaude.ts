import type { PgClient } from "@effect/sql-pg/PgClient";
import { ProviderDriverKind, defaultInstanceIdForDriver } from "@t3tools/contracts";
import type { WorkflowDefinition } from "@t3tools/contracts/workflows";
import * as Effect from "effect/Effect";

const claudeInstanceId = defaultInstanceIdForDriver(ProviderDriverKind.make("claudeAgent"));

export const workflowStepsUseClaude = (steps: WorkflowDefinition["steps"]) =>
  steps.some(
    (step) => step.kind === "agent" && step.modelSelection?.instanceId === claudeInstanceId,
  );

export const claudeVmGatewayReady = Effect.fnUntraced(function* (
  sql: PgClient,
  organizationId: string,
  lock = false,
) {
  const rows = yield* sql`SELECT 1 FROM relay_claude_vm_gateways
    WHERE organization_id=${organizationId} AND status<>'disconnected'
    ${lock ? sql`FOR SHARE` : sql``}`;
  return rows.length > 0;
});

export const workflowVmClaudeGatewayReadySql = (sql: PgClient) =>
  sql`(j.record#>>'{vmAdmission,claude}' IS DISTINCT FROM 'true' OR EXISTS (
    SELECT 1 FROM relay_claude_vm_gateways g
    WHERE g.organization_id=j.organization_id AND g.status<>'disconnected'))`;

export const workflowVmClaudeJobActiveSql = (sql: PgClient) =>
  sql`j.record#>>'{vmAdmission,claude}'='true'
    AND (j.status NOT IN ('cancelled','failed') OR (
      j.record#>>'{progress,executionReleased}'='true' AND j.pending_control IS NULL
      AND EXISTS (SELECT 1 FROM relay_workflow_vm_follow_ups f WHERE f.job_id=j.job_id
        AND f.allocation_id=b.allocation_id AND f.generation=b.generation
        AND f.reclaim_operation_id IS NULL)))
    AND (j.pending_control IS NULL OR j.pending_control#>>'{response,operation}' IS DISTINCT FROM 'cancel')`;
