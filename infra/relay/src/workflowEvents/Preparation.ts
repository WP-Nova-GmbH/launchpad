import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  WORKFLOW_PROTOCOL,
  workflowUsesConversationSteps,
  workflowUsesOrganizationSkills,
  WorkflowInvalidError,
  type SaveRepositoryWorkflow,
  type RepositoryWorkflow,
} from "@t3tools/contracts/workflows";
import { WorkflowSourceError, RelayJobId } from "@t3tools/contracts/relay";
import { RelayDb } from "../db.ts";
import { EnvironmentConnector } from "../environments/EnvironmentConnector.ts";
import { validateWorkflowTarget, vmWorkflowAutomationUnavailable } from "../jobs/WorkflowTarget.ts";
import * as Sources from "../workflowSources/Sources.ts";
import * as Store from "../workflowSources/Store.ts";
import * as Fence from "./Fence.ts";
import * as Routing from "./Routing.ts";
import { checkVmAutomationTarget, vmAutomationAvailable } from "./VmAutomation.ts";
const decodeProof = Schema.decodeUnknownOption(Routing.EnableProof);
const isSourceError = Schema.is(WorkflowSourceError);

export const prepare = Effect.fn("workflowEvents.prepareSave")(function* (
  org: string,
  repo: string,
  user: string,
  input: typeof SaveRepositoryWorkflow.Type,
  previous: RepositoryWorkflow | null,
) {
  const next = Routing.automation(
    input.automation === undefined ? previous?.automation : input.automation,
  );
  const enabled = next.enabled && !input.archived;
  const statusKey = Routing.statusUpdatesKey(next);
  const changedStatusUpdates =
    statusKey !== undefined && statusKey !== Routing.statusUpdatesKey(previous?.automation);
  if (!enabled && !changedStatusUpdates) return { userId: user };
  const target = input.definition.target;
  if (enabled && target.kind === "vm" && !(yield* vmAutomationAvailable(org)))
    return yield* vmWorkflowAutomationUnavailable();
  const config = yield* Fence.configuration;
  if (enabled && (!config?.admissionEnabled || config.organizationId !== org))
    return yield* new WorkflowInvalidError({
      message: "Automatic event admission is not enabled on this relay.",
    });
  const trigger = next.trigger;
  if (!trigger)
    return yield* new WorkflowInvalidError({
      message: "Choose a Linear trigger before configuring automatic runs or status updates.",
    });
  const sql = (yield* RelayDb).$client;
  const bound = yield* sql
    .withTransaction(Store.authority(repo, trigger.grantId, user))
    .pipe(
      Effect.catchTag(
        "WorkflowSourceError",
        (error) => new WorkflowInvalidError({ message: error.message }),
      ),
    );
  if (
    bound.connection.connection_id !== trigger.connectionId ||
    bound.connection.organization_id !== org ||
    (enabled && bound.connection.application_id !== config?.applicationId)
  )
    return yield* new WorkflowInvalidError({
      message: "The selected Linear connection is unavailable for automatic runs.",
    });
  if (statusKey && (!bound.connection.can_update_issue_status || !bound.connection.viewer_id))
    return yield* new WorkflowInvalidError({
      message: "Ask an organization admin to enable Linear status updates for this connection.",
    });
  const validateSelection = () =>
    Sources.validateTrigger(bound.connection, trigger, next.statusUpdates).pipe(
      Effect.catchIf(
        isSourceError,
        (error) => new WorkflowInvalidError({ message: error.message }),
      ),
    );
  if (!enabled && statusKey) {
    yield* validateSelection();
    return {
      userId: user,
      statusUpdatesProof: { epoch: bound.connection.authorization_epoch, key: statusKey },
    };
  }
  if (!config?.admissionEnabled)
    return yield* new WorkflowInvalidError({
      message: "Automatic event admission is not enabled on this relay.",
    });
  const canonicalKey =
    target.kind === "vm"
      ? yield* checkVmAutomationTarget(
          sql,
          { organizationId: org, repositoryId: repo },
          target,
          input.definition.steps,
        )
      : yield* validateWorkflowTarget(org, repo, input.definition);
  const proof = {
    epoch: bound.connection.authorization_epoch,
    connectionId: trigger.connectionId,
    generation: config.generation,
    triggerKey: Routing.triggerKey(trigger),
    ...(statusKey ? { statusUpdatesKey: statusKey } : {}),
    targetKey: Routing.targetKey(input.definition),
    canonicalKey,
  };
  const saved = yield* Routing.read(input.workflowId);
  const cached = decodeProof(saved?.target_capability);
  const sameTarget =
    cached._tag === "Some" &&
    cached.value.targetKey === proof.targetKey &&
    cached.value.canonicalKey === proof.canonicalKey;
  const sameActiveSelection =
    previous?.automation?.enabled &&
    cached._tag === "Some" &&
    cached.value.epoch === proof.epoch &&
    cached.value.connectionId === proof.connectionId &&
    cached.value.generation === proof.generation &&
    cached.value.triggerKey === proof.triggerKey &&
    cached.value.statusUpdatesKey === proof.statusUpdatesKey;
  if (!sameActiveSelection) yield* validateSelection();
  if (target.kind === "vm" || sameTarget) return { userId: user, proof };
  const connector = yield* EnvironmentConnector;
  const probeId = yield* (yield* Crypto.Crypto).randomUUIDv4.pipe(
    Effect.mapError(
      () => new WorkflowInvalidError({ message: "Could not validate the environment. Try again." }),
    ),
  );
  const response = yield* connector
    .dispatchJob({
      userId: user,
      workflowOrigin: { kind: "manual", userId: user },
      environmentId: target.environmentId,
      jobId: RelayJobId.make(`probe-${probeId}`),
      repositoryCanonicalKey: canonicalKey,
      baseBranch: "HEAD",
      instruction: "Check workflow automation capability.",
      workflowControl: {
        operation: "status",
        organizationId: org,
        repositoryId: repo,
        projectId: target.projectId,
      },
    })
    .pipe(
      Effect.mapError(
        () =>
          new WorkflowInvalidError({
            message: "Connect this environment to validate automation before enabling it.",
          }),
      ),
    );
  if (
    !response.workflowResult ||
    response.workflowResult.protocol < WORKFLOW_PROTOCOL ||
    (workflowUsesOrganizationSkills(input.definition) &&
      !response.workflowResult.organizationSkillPrompts) ||
    (workflowUsesConversationSteps(input.definition) &&
      !response.workflowResult.conversationSteps) ||
    input.definition.steps.some(
      (s) => s.kind === "action" && !response.workflowResult?.actions?.includes(s.action),
    )
  )
    return yield* new WorkflowInvalidError({
      message: "Update this environment before enabling this workflow's automatic steps.",
    });
  return { userId: user, proof };
});
