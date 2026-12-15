import * as NodeCrypto from "node:crypto";
import { expect } from "@effect/vitest";
import { EventId, ProviderDriverKind } from "@t3tools/contracts";
import type { WorkflowVmDispatchBinding } from "@t3tools/contracts/workflows";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { workflowVmSecretMask } from "../../../../apps/server/src/provider/workflowVmSecretMask.ts";
import { workflowReviewSecretMatcher } from "../../../../apps/server/src/relay/WorkflowVmAttempts.ts";
import { RelaySecretBox } from "../auth/SecretBox.ts";
import { RelayDb } from "../db.ts";
import { updateRepositoryEnvFiles } from "../jobs/RepositoryEnvFiles.ts";
import {
  readWorkflowRunFollowUpConfiguration,
  readWorkflowRunReviewSecrets,
  resolveWorkflowRunAttemptConfiguration,
} from "../jobs/WorkflowRunConfiguration.ts";
import { loseVm, saveDisk } from "./test-card-vm.ts";
import { agentStep } from "./test-settle.ts";
import { enrollCardVm } from "./test-vm.ts";

export const original = "synthetic-installed-token";
export const rotated = "synthetic-new-token";
export const file = (value: string) => ({
  path: "apps/api/.env",
  entries: [{ kind: "secret" as const, name: "NPM_TOKEN", value }],
});

export const rotate = Effect.fnUntraced(function* (expectedRevision: number, value: string) {
  const sql = (yield* RelayDb).$client;
  const box = yield* RelaySecretBox;
  yield* updateRepositoryEnvFiles(
    sql,
    box,
    { organizationId: "org", repositoryId: "repo" },
    {
      expectedRevision,
      mutation: { kind: "saveFile", ...file(value) },
    },
  );
});

export const expectMasks = Effect.fnUntraced(function* (
  binding: WorkflowVmDispatchBinding,
  value: string,
) {
  const sql = (yield* RelayDb).$client;
  const box = yield* RelaySecretBox;
  const commandId = "server:prompt-claim:" + NodeCrypto.randomUUID();
  const attempt = yield* resolveWorkflowRunAttemptConfiguration(sql, box, binding, {
    purpose: "agent",
    commandId,
    attemptId: commandId,
    stepId: agentStep.id,
    stepGeneration: 0,
  });
  expect(attempt.files).toEqual([file(value)]);
  const mask = workflowVmSecretMask(
    attempt.files.flatMap(({ entries }) =>
      entries.filter(({ kind }) => kind === "secret").map(({ value }) => value),
    ),
  );
  const output = mask({
    type: "item.completed",
    threadId: binding.threadId,
    provider: ProviderDriverKind.make("codex"),
    eventId: EventId.make("output"),
    createdAt: "2026-01-01T00:00:00.000Z",
    payload: { itemType: "assistant_message", detail: "Read token " + value },
  });
  expect(output?.payload).toMatchObject({ detail: "Read token [redacted]" });
  const secrets = Redacted.value(yield* readWorkflowRunReviewSecrets(sql, box, binding));
  expect(workflowReviewSecretMatcher(secrets)("+NPM_TOKEN=" + value)).toBe(true);
  expect((yield* readWorkflowRunFollowUpConfiguration(sql, box, binding)).files).toEqual([
    file(value),
  ]);
});

export const restore = Effect.fnUntraced(function* (
  source: WorkflowVmDispatchBinding,
  disk: string,
) {
  const sql = (yield* RelayDb).$client;
  const { threadId } = source;
  const boot = {
    threadId,
    allocationId: NodeCrypto.randomUUID(),
    operationId: NodeCrypto.randomUUID(),
    generation: source.generation + 1,
  };
  yield* sql`INSERT INTO relay_thread_vm_allocations
    (allocation_id, thread_id, organization_id, resource_kind, template_id, state, runtime_protocol, deleted_at)
    VALUES (${boot.allocationId},${threadId},'org','organization_workflow','template','deleted','native-v1',clock_timestamp())`;
  yield* sql`INSERT INTO relay_thread_vm_provisions
    (allocation_id,operation_id,generation,phase,workflow_snapshot)
    SELECT ${boot.allocationId},${boot.operationId},${boot.generation},'created',workflow_snapshot
    FROM relay_thread_vm_provisions WHERE allocation_id=${source.allocationId}`;
  yield* sql`INSERT INTO relay_thread_vm_restores
    (operation_id,saved_disk_operation_id,thread_id,allocation_id,actor_user_id,generation,
     source_generation,target_generation,host_id,source_template_id,source_build_id,
     phase,committed_at,prepared_receipt,bootstrap_receipt)
    VALUES (${boot.operationId},${disk},${threadId},${boot.allocationId},'actor',
      ${source.generation},${source.generation},${boot.generation},'host','template','build',
      'completed',clock_timestamp(),'{"kind":"native-restore-catalog-v1"}',
      ${sql.json({ kind: "native-warm-restore-bootstrap-v1", source, boot })})`;
  return { ...source, ...boot };
});

export const restoreRunningCard = Effect.fnUntraced(function* (source: WorkflowVmDispatchBinding) {
  const sql = (yield* RelayDb).$client;
  yield* saveDisk(source.threadId, source.allocationId);
  yield* loseVm(source.allocationId);
  const target = yield* restore(source, source.allocationId + "-disk");
  const { threadId, allocationId, operationId, generation } = target;
  const computeRef = "sandbox-" + allocationId;
  yield* sql`UPDATE relay_thread_vm_allocations SET state='running',compute_ref=${computeRef},deleted_at=NULL
    WHERE allocation_id=${allocationId}`;
  yield* sql`INSERT INTO relay_thread_vm_capacity(operation_id,allocation_id,host_id,kind,state,compute_ref)
    VALUES (${operationId},${allocationId},'host','create','started',${computeRef})`;
  yield* sql`UPDATE relay_thread_vm_bindings SET revoked_at=clock_timestamp()
    WHERE allocation_id=${source.allocationId}`;
  const environmentId = yield* enrollCardVm(target);
  yield* sql`INSERT INTO relay_thread_vm_setups
      (allocation_id,canonical_key,branch,revision,phase,environment_id,receipt_sha256)
    SELECT ${allocationId},canonical_key,branch,revision,'ready',${environmentId},receipt_sha256
      FROM relay_thread_vm_setups WHERE allocation_id=${source.allocationId}`;
  yield* sql`INSERT INTO relay_thread_vm_codex_auth
      (allocation_id,environment_id,generation,thread_id,organization_id,mode,connection_id,
       acknowledged_connection_id)
    VALUES (${allocationId},${environmentId},${generation},${threadId},'org','organization','codex','codex')`;
  yield* sql`UPDATE relay_thread_placements SET environment_id=${environmentId},generation=${generation}
    WHERE thread_id=${threadId}`;
  return allocationId;
});
