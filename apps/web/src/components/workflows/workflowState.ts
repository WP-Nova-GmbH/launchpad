import { useAuth } from "@clerk/react";
import { useAtomValue } from "@effect/atom-react";
import { ManagedRelay, ManagedRelayTenancy } from "@t3tools/client-runtime/relay";
import {
  workflowDraftAtom,
  workflowJobReadAtom,
  type WorkflowScope,
} from "@t3tools/client-runtime/relay/workflow-session";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { useCallback } from "react";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { runtime } from "../../lib/runtime";
import {
  CloudPublicConfigMissingError,
  resolveRelayClerkTokenOptions,
} from "../../cloud/publicConfig";

export const WORKFLOW_REVIEW_ANCHOR = "workflow-review";

export class WorkflowRequestNotSentError extends Error {}

type Client = ManagedRelayTenancy.ManagedRelayTenancyClient["Service"];
const isCloudPublicConfigMissing = Schema.is(CloudPublicConfigMissingError);
export const workflowError = (cause: unknown) =>
  cause instanceof Error ? cause.message : "The request could not be completed.";

export function useWorkflowClient(scope: Pick<WorkflowScope, "accountId">) {
  const { getToken } = useAuth();
  return useCallback(
    async <A>(
      operation: (
        client: Client,
        token: string,
      ) => Effect.Effect<A, ManagedRelay.ManagedRelayClientError>,
    ) => {
      let token;
      try {
        token = await getToken(resolveRelayClerkTokenOptions());
      } catch (cause) {
        throw new WorkflowRequestNotSentError(
          isCloudPublicConfigMissing(cause)
            ? cause.message
            : "Could not sign in to Launchpad Connect. Try again.",
          { cause },
        );
      }
      if (!token || appAtomRegistry.get(workflowDraftAtom).accountId !== scope.accountId)
        throw new WorkflowRequestNotSentError("Sign in to Launchpad Connect to continue.");
      const result = await runtime.runPromiseExit(
        ManagedRelayTenancy.ManagedRelayTenancyClient.pipe(
          Effect.flatMap((client) => operation(client, token)),
        ),
      );
      if (Exit.isFailure(result)) throw Cause.squash(result.cause);
      return result.value;
    },
    [getToken, scope.accountId],
  );
}

export function useWorkflowDrafts() {
  return useAtomValue(workflowDraftAtom);
}
export function useWorkflowJobReads() {
  return useAtomValue(workflowJobReadAtom);
}
