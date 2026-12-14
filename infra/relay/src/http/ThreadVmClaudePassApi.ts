import { RelayApi } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import { signClaudeVmPass } from "../auth/ClaudeVmPass.ts";
import { RelayDb } from "../db.ts";
import { workflowVmClaudeJobActiveSql } from "../jobs/WorkflowVmClaude.ts";
import { authorizeWorkflowVmGuest, isWorkflowVmThread } from "../jobs/WorkflowVmBinding.ts";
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
