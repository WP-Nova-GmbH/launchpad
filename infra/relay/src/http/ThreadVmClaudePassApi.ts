import { RelayApi } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import { signClaudeVmPass } from "../auth/ClaudeVmPass.ts";
import { appendRelayCredentialResponseHeaders, relayInternalErrorResponse } from "./Api.ts";
import { tenancyNotFound } from "./tenancyErrors.ts";
import {
  requireThreadVmPrincipal,
  withPrivateThreadVmGuest,
  type ThreadVmGuestRequest,
} from "./threadVmGuestScope.ts";

export const mintThreadVmClaudePass = Effect.fn("relay.claude_vm_pass.mint")(
  function* (input: ThreadVmGuestRequest) {
    const principal = yield* requireThreadVmPrincipal(input);
    const credentialId = principal.credentialId;
    if (!credentialId) return yield* tenancyNotFound("thread_not_found");
    const identity = yield* withPrivateThreadVmGuest(
      input,
      principal.threadVm.allocationId,
      Effect.succeed,
    );
    return yield* signClaudeVmPass({
      organizationId: identity.organizationId,
      environmentId: input.environmentId,
      credentialId,
      scope: principal.threadVm,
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
