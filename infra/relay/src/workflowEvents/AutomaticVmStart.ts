import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import { WorkflowVmDispatchBinding } from "@t3tools/contracts/workflows";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { readStageInstruction } from "../boards/StageContext.ts";
import { RelayDb } from "../db.ts";
import { Workflows, type WorkflowJobRecord } from "../jobs/Workflows.ts";
import { readWorkflowVmBinding } from "../jobs/WorkflowVmBinding.ts";
import {
  blocked,
  originalAuthority,
  lockOriginalAuthority,
  readAdmittedIssue,
} from "./OriginalAuthority.ts";
import * as Fence from "./Fence.ts";

const sameBinding = Schema.toEquivalence(WorkflowVmDispatchBinding);

const beginVmStart = Effect.fn("workflowEvents.beginVmStart")(function* (
  row: WorkflowJobRecord,
  leaseUntil: string,
  binding: WorkflowVmDispatchBinding,
  executionEnabled: boolean,
) {
  const { event, workflow, runtime, vmAdmission, origin, board } = row.record;
  const issueId = origin?.kind === "board" ? board?.source?.issueId : event?.issueId;
  if (!executionEnabled) return yield* blocked("vm_execution_disabled");
  if (
    !issueId ||
    !vmAdmission ||
    workflow?.definition.target.kind !== "vm" ||
    runtime?.kind !== "vm"
  )
    return yield* blocked("target_invalid");
  const sql = (yield* RelayDb).$client;
  const store = yield* Workflows;
  const checkCodex = Effect.fnUntraced(function* (lock: boolean) {
    const codex = yield* store.getWorkflowVmCodexConnection(row.organizationId, lock);
    if (codex && codex.connectionId !== vmAdmission.codexConnectionId)
      return yield* blocked("vm_codex_replaced");
    if (codex?.status !== "connected") return yield* blocked("vm_waiting_codex");
    if (vmAdmission.claude && !(yield* store.getClaudeVmGatewayReady(row.organizationId, lock)))
      return yield* blocked("vm_waiting_claude");
  });
  yield* checkCodex(false);
  const bound = yield* sql.withTransaction(originalAuthority(row));
  const context = yield* readAdmittedIssue(bound.connection, issueId);
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const current = yield* lockOriginalAuthority(row);
      if (current.connection.authorization_epoch !== context.snapshot.authorizationEpoch)
        return yield* blocked("source_unavailable");
      const [job] = yield* sql`SELECT job_id FROM relay_workflow_jobs
        WHERE job_id=${row.jobId} AND revision=${row.revision} AND lease_until=${leaseUntil}
          AND lease_until::timestamptz>clock_timestamp() AND status='preparing' AND pending_control IS NULL
          AND record->>'startAttempted'='false' AND record->'progress'='null'::jsonb
          FOR NO KEY UPDATE`;
      if (!job) return yield* blocked("source_unavailable");
      const vm = yield* readWorkflowVmBinding(sql, binding, "active", true).pipe(
        Effect.catchTag("RelayTenancyNotFoundError", () =>
          Effect.fail(blocked("environment_offline")),
        ),
      );
      if (
        !sameBinding(vm.binding, binding) ||
        vm.snapshot.canonicalKey !== row.repositoryCanonicalKey
      )
        return yield* blocked("target_invalid");
      yield* checkCodex(true);
      const instruction =
        origin?.kind === "board"
          ? yield* readStageInstruction(sql, origin.cardId, context.instruction)
          : context.instruction;
      return yield* store.updateJob(
        row,
        {
          ...row.record,
          issueSnapshot: context.snapshot,
          instruction,
          ...(board ? { board: { ...board, issueKey: context.snapshot.identifier } } : {}),
          offerAuthority: {
            authorizationEpoch: current.connection.authorization_epoch,
            grantGeneration: current.grant.generation,
          },
          startAttempted: true,
          queueReason: null,
          detail: "Starting the workflow in its VM.",
          updatedAt: yield* Fence.timestamp,
        },
        null,
        false,
        leaseUntil,
      );
    }),
  );
});

export class AutomaticVmStarts extends Context.Service<
  AutomaticVmStarts,
  {
    readonly begin: (
      row: WorkflowJobRecord,
      leaseUntil: string,
      binding: WorkflowVmDispatchBinding,
      executionEnabled: boolean,
    ) => Effect.Effect<WorkflowJobRecord, Effect.Error<ReturnType<typeof beginVmStart>>>;
  }
>()("launchpad-relay/workflowEvents/AutomaticVmStart/AutomaticVmStarts") {}
export const layer = Layer.effect(
  AutomaticVmStarts,
  Effect.gen(function* () {
    const context = yield* Effect.context<Effect.Services<ReturnType<typeof beginVmStart>>>();
    return AutomaticVmStarts.of({
      begin: (row, lease, binding, enabled) =>
        beginVmStart(row, lease, binding, enabled).pipe(Effect.provide(context)),
    });
  }),
);
