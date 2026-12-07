import type { PgClient } from "@effect/sql-pg/PgClient";
import * as Effect from "effect/Effect";
import type { ClaudeVmPassClaims } from "../auth/ClaudeVmPass.ts";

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
          AND a.organization_id=${claims.organizationId} AND a.state='running' AND a.deleted_at IS NULL`;
      return rows.length === 1;
    }),
  };
}
