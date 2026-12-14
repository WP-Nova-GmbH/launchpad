import type { PgClient } from "@effect/sql-pg/PgClient";
import * as Effect from "effect/Effect";
import type { ClaudeVmPassClaims } from "../auth/ClaudeVmPass.ts";
import { workflowVmClaudeJobActiveSql } from "../jobs/WorkflowVmClaude.ts";

export function makeThreadVmClaudePassBindings(sql: PgClient) {
  return {
    isCurrent: Effect.fn("relay.claude_vm_pass.binding_current")(function* (
      claims: ClaudeVmPassClaims,
    ) {
      const rows = yield* sql`SELECT 1 FROM relay_thread_vm_bindings b
        JOIN relay_environment_credentials c ON c.credential_id=b.credential_id
        JOIN relay_thread_vm_allocations a ON a.allocation_id=b.allocation_id
        WHERE b.environment_id=${claims.environmentId} AND b.credential_id=${claims.credentialId}
          AND b.allocation_id=${claims.scope.allocationId} AND b.thread_id=${claims.scope.threadId}
          AND b.repository_id=${claims.scope.repositoryId} AND b.generation=${claims.scope.generation}
          AND b.revoked_at IS NULL AND c.revoked_at IS NULL AND c.environment_id=${claims.environmentId}
          AND a.organization_id=${claims.organizationId} AND a.state='running' AND a.deleted_at IS NULL
          ${
            claims.jobId === undefined
              ? sql``
              : sql`AND EXISTS (SELECT 1 FROM relay_thread_placements t
                JOIN relay_workflow_jobs j ON j.job_id=t.workflow_job_id
                WHERE t.thread_id=b.thread_id AND t.workflow_job_id=${claims.jobId}
                  AND j.organization_id=a.organization_id AND ${workflowVmClaudeJobActiveSql(sql)})`
          }`;
      return rows.length === 1;
    }),
  };
}
