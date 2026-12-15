import type { PgClient } from "@effect/sql-pg/PgClient";
import { RelayApi } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import { signClaudeVmPass, type ClaudeVmPassClaims } from "../auth/ClaudeVmPass.ts";
import { RelayDb } from "../db.ts";
import { workflowVmClaudeJobActiveSql } from "../jobs/WorkflowVmClaude.ts";
import { authorizeWorkflowVmGuest, isWorkflowVmThread } from "../jobs/WorkflowVmBinding.ts";
import { makeThreadVmClaudePassBindings } from "../threads/ThreadVmClaudePassBinding.ts";
import { appendRelayCredentialResponseHeaders, relayInternalErrorResponse } from "./Api.ts";
import { tenancyNotFound } from "./tenancyErrors.ts";
import {
  requireThreadVmPrincipal,
  withPrivateThreadVmGuest,
  type ThreadVmGuestRequest,
} from "./threadVmGuestScope.ts";

const workflowClaudeIdentity = Effect.fnUntraced(function* (input: ThreadVmGuestRequest) {
  const sql = (yield* RelayDb).$client;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const { binding } = yield* authorizeWorkflowVmGuest(input, "enrolled");
      const [active] = yield* sql`SELECT 1 FROM relay_workflow_jobs j
        JOIN relay_thread_vm_bindings b ON b.allocation_id=${binding.allocationId}
          AND b.thread_id=${binding.threadId} AND b.generation=${binding.generation}
          AND b.revoked_at IS NULL
        WHERE j.job_id=${binding.jobId} AND j.organization_id=${binding.organizationId}
          AND ${workflowVmClaudeJobActiveSql(sql)}`;
      if (!active) return yield* tenancyNotFound("thread_not_found");
      return { organizationId: binding.organizationId, jobId: binding.jobId };
    }),
  );
});

export const mintThreadVmClaudePass = Effect.fn("relay.claude_vm_pass.mint")(
  function* (input: ThreadVmGuestRequest) {
    const principal = yield* requireThreadVmPrincipal(input);
    const credentialId = principal.credentialId;
    if (!credentialId) return yield* tenancyNotFound("thread_not_found");
    const identity = (yield* isWorkflowVmThread((yield* RelayDb).$client, input.threadId))
      ? yield* workflowClaudeIdentity(input)
      : yield* withPrivateThreadVmGuest(input, principal.threadVm.allocationId, Effect.succeed);
    return yield* signClaudeVmPass({
      organizationId: identity.organizationId,
      environmentId: input.environmentId,
      credentialId,
      scope: principal.threadVm,
      ...("jobId" in identity ? { jobId: identity.jobId } : {}),
    }).pipe(Effect.orDie);
  },
  Effect.catchTag("SqlError", () => relayInternalErrorResponse("persistence_failed")),
);

const privateOwnerHasAccess = Effect.fnUntraced(function* (
  sql: PgClient,
  claims: ClaudeVmPassClaims,
) {
  const rows = yield* sql`SELECT 1 FROM relay_thread_placements t
    JOIN relay_thread_vm_allocations a ON a.allocation_id=${claims.scope.allocationId}
      AND a.thread_id=t.thread_id AND a.owner_user_id=t.owner_user_id
    JOIN relay_organization_members m
      ON m.organization_id=t.organization_id AND m.user_id=t.owner_user_id
    JOIN relay_repositories r
      ON r.repository_id=t.repository_id AND r.organization_id=t.organization_id
    WHERE t.thread_id=${claims.scope.threadId} AND t.organization_id=${claims.organizationId}
      AND t.audience='private'
      AND (m.role='admin' OR EXISTS (SELECT 1 FROM relay_repository_access g
        WHERE g.repository_id=t.repository_id AND g.organization_id=t.organization_id
          AND g.user_id=t.owner_user_id))`;
  return rows.length === 1;
});

export const makeClaudeVmPassAccess = (sql: PgClient) => {
  const bindings = makeThreadVmClaudePassBindings(sql);
  return {
    isCurrent: (claims: ClaudeVmPassClaims) =>
      bindings
        .isCurrent(claims)
        .pipe(
          Effect.flatMap((current) =>
            current && claims.jobId === undefined
              ? privateOwnerHasAccess(sql, claims)
              : Effect.succeed(current),
          ),
        ),
  };
};

export const threadVmClaudeGatewayApi = HttpApiBuilder.group(
  RelayApi,
  "threadVmClaudeGateway",
  (handlers) =>
    handlers.handle("claudeVmPass", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* appendRelayCredentialResponseHeaders;
        return yield* mintThreadVmClaudePass({ ...params, ...payload });
      }),
    ),
);
