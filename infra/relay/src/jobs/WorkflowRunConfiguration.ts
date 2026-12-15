import type { PgClient } from "@effect/sql-pg/PgClient";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { RelaySecretBox } from "../auth/SecretBox.ts";
import { readEnvFilesForFreeze } from "./RepositoryEnvFiles.ts";
import { RelayWorkflowVmEnvFiles } from "@t3tools/contracts/relay";
import { WorkflowVmDispatchBinding } from "@t3tools/contracts/workflows";

const identityFields = {
  jobId: Schema.NonEmptyString,
  organizationId: Schema.NonEmptyString,
  repositoryId: Schema.NonEmptyString,
  threadId: Schema.NonEmptyString,
};
const metadataFields = {
  sourceRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  hasSecrets: Schema.Boolean,
};
const identitySchema = Schema.Struct(identityFields);
type RunIdentity = typeof identitySchema.Type;
const metadataSchema = Schema.Struct(metadataFields);
type RunConfigurationMetadata = typeof metadataSchema.Type;
// v1 snapshots held one flat variable list; runs frozen with it become unavailable.
const envelope = Schema.fromJsonString(
  Schema.Struct({
    purpose: Schema.Literal("workflow-run-configuration-v2"),
    ...identityFields,
    ...metadataFields,
    ...RelayWorkflowVmEnvFiles.fields,
  }),
);
const encodeEnvelope = Schema.encodeEffect(envelope);
const decodeEnvelope = Schema.decodeUnknownEffect(envelope);
const encodeAttemptIdentity = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      binding: WorkflowVmDispatchBinding,
      purpose: Schema.Literals(["setup", "agent"]),
      attemptId: Schema.String,
      stepId: Schema.String,
      stepGeneration: Schema.Int,
      commandId: Schema.String,
    }),
  ),
);

export class WorkflowRunConfigurationError extends Schema.TaggedError<WorkflowRunConfigurationError>()(
  "WorkflowRunConfigurationError",
  {
    reason: Schema.Literals([
      "unavailable",
      "missing_disk_configuration",
      "not_allowed",
      "storage",
    ]),
  },
) {
  override get message() {
    switch (this.reason) {
      case "not_allowed":
        return "The submitter no longer has access to this repository.";
      case "storage":
        return "The workflow run configuration could not be stored or read.";
      case "missing_disk_configuration":
        return "The original configuration for this card VM is unavailable. Reset the card to start with current settings.";
      case "unavailable":
        return "No workflow run configuration is available for this preparation.";
    }
  }
}

const unavailable = () => new WorkflowRunConfigurationError({ reason: "unavailable" });
const denied = () => new WorkflowRunConfigurationError({ reason: "not_allowed" });
const isRunConfigurationError = Schema.is(WorkflowRunConfigurationError);
const safeError = (error: unknown) =>
  new WorkflowRunConfigurationError({
    reason: isRunConfigurationError(error) ? error.reason : "storage",
  });

const requireRepository = Effect.fnUntraced(function* (sql: PgClient, identity: RunIdentity) {
  // Also serializes against the first settings write, when there is no config row to lock.
  const [repository] = yield* sql`SELECT repository_id FROM relay_repositories
    WHERE repository_id=${identity.repositoryId} AND organization_id=${identity.organizationId} FOR SHARE`;
  if (!repository) return yield* unavailable();
});

// Snapshots survive repository deletion. Hold the repository through any live disclosure.
const readSnapshot = (sql: PgClient, identity: RunIdentity) =>
  sql<RunConfigurationMetadata & { threadId: string; sealedPayload: string | null }>`
    SELECT c.thread_id AS "threadId", c.source_revision AS "sourceRevision",
      c.has_secrets AS "hasSecrets", c.sealed_payload AS "sealedPayload"
    FROM relay_workflow_run_configurations c
    JOIN relay_repositories r ON r.repository_id=c.repository_id AND r.organization_id=c.organization_id
    WHERE c.job_id=${identity.jobId} AND c.organization_id=${identity.organizationId}
      AND c.repository_id=${identity.repositoryId}
    FOR SHARE OF c FOR KEY SHARE OF r`;

const openSnapshot = Effect.fnUntraced(function* (
  sql: PgClient,
  box: RelaySecretBox["Service"],
  identity: RunIdentity,
) {
  const [snapshot] = yield* readSnapshot(sql, identity);
  if (!snapshot?.sealedPayload || snapshot.threadId !== identity.threadId)
    return yield* unavailable();
  const opened = yield* decodeEnvelope(yield* box.open(snapshot.sealedPayload));
  if (
    opened.jobId !== identity.jobId ||
    opened.organizationId !== identity.organizationId ||
    opened.repositoryId !== identity.repositoryId ||
    opened.threadId !== identity.threadId ||
    opened.sourceRevision !== snapshot.sourceRevision ||
    opened.hasSecrets !== snapshot.hasSecrets ||
    opened.hasSecrets !== secretValues(opened).length > 0
  )
    return yield* unavailable();
  return opened;
});

const openInstalledSnapshot = Effect.fnUntraced(function* (
  sql: PgClient,
  box: RelaySecretBox["Service"],
  binding: WorkflowVmDispatchBinding,
) {
  if (binding.cardId === undefined) return yield* openSnapshot(sql, box, binding);
  const [origin] = yield* sql<{ jobId: string }>`
    WITH RECURSIVE lineage AS (
      SELECT p.allocation_id, p.operation_id, p.generation, p.workflow_snapshot
      FROM relay_thread_vm_provisions p JOIN relay_thread_vm_allocations a USING(allocation_id)
      WHERE p.allocation_id=${binding.allocationId} AND p.operation_id=${binding.operationId}
        AND p.generation=${binding.generation} AND p.workflow_snapshot->>'cardId'=${binding.cardId}
        AND a.organization_id=${binding.organizationId} AND a.thread_id=${binding.threadId}
        AND a.resource_kind='organization_workflow'
      UNION ALL
      SELECT p.allocation_id, p.operation_id, p.generation, p.workflow_snapshot
      FROM lineage l JOIN relay_thread_vm_restores r ON r.allocation_id=l.allocation_id
        AND r.operation_id=l.operation_id AND r.target_generation=l.generation
        AND r.thread_id=${binding.threadId} AND r.phase='completed'
        AND r.bootstrap_receipt->>'kind'='native-warm-restore-bootstrap-v1'
        AND r.bootstrap_receipt#>>'{boot,allocationId}'=l.allocation_id
        AND r.bootstrap_receipt#>>'{boot,operationId}'=l.operation_id
        AND r.bootstrap_receipt#>>'{boot,generation}'=l.generation::text
        AND r.bootstrap_receipt#>>'{boot,threadId}'=r.thread_id
      JOIN relay_thread_vm_provisions p ON p.allocation_id=r.bootstrap_receipt#>>'{source,allocationId}'
        AND p.operation_id=r.bootstrap_receipt#>>'{source,operationId}'
        AND p.generation=r.source_generation AND p.generation<l.generation
        AND p.generation::text=r.bootstrap_receipt#>>'{source,generation}'
        AND r.thread_id=r.bootstrap_receipt#>>'{source,threadId}'
        AND p.workflow_snapshot=l.workflow_snapshot
      JOIN relay_thread_vm_allocations a ON a.allocation_id=p.allocation_id
        AND a.thread_id=r.thread_id AND a.organization_id=${binding.organizationId}
        AND a.resource_kind='organization_workflow'
    )
    SELECT l.allocation_id AS "jobId" FROM lineage l
    JOIN relay_workflow_jobs j ON j.job_id=l.allocation_id AND j.record#>>'{origin,cardId}'=${binding.cardId}
    WHERE l.generation=1 AND l.allocation_id=l.operation_id`;
  if (!origin) return yield* unavailable();
  return yield* openSnapshot(sql, box, { ...binding, jobId: origin.jobId });
});

const configurationForFreeze = Effect.fnUntraced(function* (
  sql: PgClient,
  box: RelaySecretBox["Service"],
  identity: RunIdentity,
  installed: WorkflowVmDispatchBinding | undefined,
) {
  if (installed) {
    if (
      installed.cardId === undefined ||
      installed.threadId !== identity.threadId ||
      installed.organizationId !== identity.organizationId ||
      installed.repositoryId !== identity.repositoryId
    )
      return yield* unavailable();
    return yield* openInstalledSnapshot(sql, box, installed).pipe(
      Effect.catchTag("WorkflowRunConfigurationError", () =>
        Effect.fail(new WorkflowRunConfigurationError({ reason: "missing_disk_configuration" })),
      ),
    );
  }
  const { revision, files, hasSecrets } = yield* readEnvFilesForFreeze(sql, box, identity);
  return { sourceRevision: revision, files, hasSecrets };
});

const secretValues = ({ files }: RelayWorkflowVmEnvFiles) =>
  files.flatMap(({ entries }) =>
    entries.filter(({ kind }) => kind === "secret").map(({ value }) => value),
  );

const requirePreparingJob = Effect.fnUntraced(function* (sql: PgClient, identity: RunIdentity) {
  const [job] = yield* sql`SELECT job_id FROM relay_workflow_jobs WHERE job_id=${identity.jobId}
    AND organization_id=${identity.organizationId} AND repository_id=${identity.repositoryId}
    AND status='preparing' AND record->>'status'='preparing' AND pending_control IS NULL
    AND record#>>'{workflow,definition,target,kind}'='vm' AND record#>>'{runtime,kind}'='vm'
    AND record#>>'{runtime,threadId}'=${identity.threadId} FOR SHARE`;
  if (!job) return yield* unavailable();
});

/** Run the caller's DB-only acceptance in the same transaction as the first freeze. */
export const withFrozenWorkflowRunConfiguration = <E, R>(
  sql: PgClient,
  box: RelaySecretBox["Service"],
  identity: RunIdentity,
  acceptPreparation: Effect.Effect<void, E, R>,
  installed?: WorkflowVmDispatchBinding,
) =>
  sql
    .withTransaction(
      Effect.gen(function* () {
        const { jobId, organizationId, repositoryId, threadId } = identity;
        // The submitter is immutable. Read the hint before taking authority locks,
        // then verify it again when the job row is locked.
        const [hint] = yield* sql<{ userId: string | null }>`
        SELECT submitter_user_id AS "userId" FROM relay_workflow_jobs WHERE job_id=${jobId}
          AND organization_id=${organizationId} AND repository_id=${repositoryId}`;
        if (!hint) return yield* unavailable();
        const [member] = hint.userId
          ? yield* sql<{ role: string }>`SELECT role FROM relay_organization_members
            WHERE user_id=${hint.userId} AND organization_id=${organizationId} FOR SHARE`
          : [];
        const [grant] =
          hint.userId && member && member.role !== "admin"
            ? yield* sql<{ role: string }>`SELECT role FROM relay_repository_access
            WHERE user_id=${hint.userId} AND organization_id=${organizationId}
              AND repository_id=${repositoryId} FOR SHARE`
            : [];
        yield* requireRepository(sql, identity);
        const [job] = yield* sql<{ userId: string | null; queued: boolean }>`
        SELECT submitter_user_id AS "userId", (status='queued' AND record->>'status'='queued'
          AND pending_control IS NULL AND record->'workflow'='null'::jsonb
          AND record->'runtime'='null'::jsonb) AS queued
        FROM relay_workflow_jobs WHERE job_id=${jobId} AND organization_id=${organizationId}
          AND repository_id=${repositoryId} FOR NO KEY UPDATE`;
        if (!job || job.userId !== hint.userId) return yield* unavailable();

        const [prior] = yield* readSnapshot(sql, identity);
        if (prior) {
          if (prior.threadId !== threadId) return yield* unavailable();
          yield* requirePreparingJob(sql, identity);
          return { sourceRevision: prior.sourceRevision, hasSecrets: prior.hasSecrets };
        }
        // An accepted job with missing storage must never pick up live settings on replay.
        if (!job.queued) return yield* unavailable();
        if (job.userId !== null && (!member || (member.role !== "admin" && !grant)))
          return yield* denied();
        const { sourceRevision, files, hasSecrets } = yield* configurationForFreeze(
          sql,
          box,
          identity,
          installed,
        );

        const sealedPayload = yield* box.seal(
          yield* encodeEnvelope({
            purpose: "workflow-run-configuration-v2",
            ...identity,
            sourceRevision,
            hasSecrets,
            files,
          }),
        );
        yield* sql`INSERT INTO relay_workflow_run_configurations
        (job_id,organization_id,repository_id,thread_id,source_revision,has_secrets,sealed_payload)
        VALUES (${jobId},${organizationId},${repositoryId},${threadId},${sourceRevision},${hasSecrets},${sealedPayload})`;
        yield* acceptPreparation;
        yield* requirePreparingJob(sql, identity);
        return { sourceRevision, hasSecrets };
      }),
    )
    .pipe(Effect.mapError(safeError));

/** Keep the authorization marker after the last accessible copy of the workspace is gone. */
export const purgeOneReleasedWorkflowConfiguration = Effect.fnUntraced(function* (
  sql: PgClient,
  hostId: string,
) {
  const rows = yield* sql`WITH candidate AS (
    SELECT c.job_id
    FROM relay_workflow_run_configurations c JOIN relay_workflow_jobs j USING(job_id)
    WHERE c.sealed_payload IS NOT NULL
      AND j.status IN ('done','failed','cancelled') AND j.pending_control IS NULL
      AND j.record#>>'{progress,executionReleased}'='true'
      AND COALESCE(j.record#>'{progress,resultSaving}','null'::jsonb)='null'::jsonb
      AND EXISTS (SELECT 1 FROM relay_thread_vm_allocations a
        JOIN relay_thread_vm_capacity capacity ON capacity.allocation_id=a.allocation_id
        WHERE a.thread_id=c.thread_id AND capacity.host_id=${hostId})
      AND NOT EXISTS (SELECT 1 FROM relay_thread_placements p
        WHERE p.thread_id=c.thread_id AND p.operation_id IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM relay_thread_vm_allocations a
        WHERE a.thread_id=c.thread_id AND (a.deleted_at IS NULL OR EXISTS (
          SELECT 1 FROM relay_thread_vm_backups b WHERE b.allocation_id=a.allocation_id
            AND (b.phase IN ('pending','creating','captured','verifying','cleanup','verified','retiring')
              OR (b.phase='failed' AND (b.capture_started_at IS NOT NULL OR b.snapshot_id IS NOT NULL)))
        )))
      AND NOT EXISTS (SELECT 1 FROM relay_thread_vm_saved_disks d
        WHERE d.thread_id=c.thread_id AND d.phase IN ('available','restoring','expiring'))
      AND NOT EXISTS (SELECT 1 FROM relay_thread_vm_restores r WHERE r.thread_id=c.thread_id
        AND r.phase NOT IN ('completed','aborted'))
    ORDER BY j.created_at, c.job_id LIMIT 1 FOR NO KEY UPDATE OF j, c SKIP LOCKED
  )
  UPDATE relay_workflow_run_configurations c SET sealed_payload=NULL
  FROM candidate WHERE c.job_id=candidate.job_id RETURNING c.job_id`;
  return rows.length > 0;
});

/** Caller owns the live guest and job locks. Attempts never persist plaintext. */
export const resolveWorkflowRunAttemptConfiguration = Effect.fnUntraced(function* (
  sql: PgClient,
  box: RelaySecretBox["Service"],
  binding: WorkflowVmDispatchBinding,
  attempt: {
    purpose: "setup" | "agent";
    attemptId: string;
    stepId: string;
    stepGeneration: number;
    commandId: string;
  },
) {
  const { jobId, organizationId, repositoryId, threadId } = binding;
  if (attempt.attemptId !== attempt.commandId) return yield* denied();
  const setupPrefix = `workflow:${jobId}:`;
  const validCommand =
    attempt.purpose === "setup"
      ? attempt.commandId === `${setupPrefix}start` ||
        (attempt.commandId.startsWith(`${setupPrefix}retry:`) &&
          /^\d{1,16}$/u.test(attempt.commandId.slice(`${setupPrefix}retry:`.length)))
      : /^server:prompt-claim:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(
          attempt.commandId,
        );
  if (!validCommand) return yield* denied();
  const retryRevision =
    attempt.purpose === "setup" && attempt.commandId !== `${setupPrefix}start`
      ? attempt.commandId.slice(`${setupPrefix}retry:`.length)
      : null;
  const [job] = yield* sql`SELECT job_id FROM relay_workflow_jobs j
    WHERE j.job_id=${jobId} AND j.organization_id=${organizationId} AND j.repository_id=${repositoryId}
      AND j.record#>>'{runtime,threadId}'=${threadId} AND j.record->>'startAttempted'='true'
      AND j.status IN ('dispatching','preparing','running','awaiting_review','awaiting_input','paused','waiting_capacity','finishing')
      AND (j.pending_control#>>'{response,operation}') IS DISTINCT FROM 'cancel'
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(j.record#>'{workflow,definition,steps}') step
        WHERE step->>'kind'='agent' AND step->>'id'=${attempt.stepId})
      AND coalesce((j.record#>>'{progress,generation}')::int, 0)<=${attempt.stepGeneration}
      AND ${attempt.stepGeneration}<=coalesce((j.record#>>'{progress,generation}')::int, 0)
        + CASE WHEN j.pending_control#>>'{response,operation}'='request_changes' THEN 1 ELSE 0 END
      ${
        attempt.purpose === "setup"
          ? sql`
        AND ${attempt.stepGeneration}=0
        AND ${attempt.stepId}=(SELECT step->>'id'
          FROM jsonb_array_elements(j.record#>'{workflow,definition,steps}') WITH ORDINALITY AS steps(step,n)
          WHERE step->>'kind'='agent' ORDER BY n LIMIT 1)
      `
          : sql``
      }
      ${
        retryRevision === null
          ? sql``
          : sql`
        AND (
          (j.pending_control#>>'{response,operation}'='retry_preparation'
            AND j.pending_control#>>'{response,expectedRevision}'=${retryRevision})
          OR (j.record#>>'{progress,status}'='preparing'
            AND j.record#>>'{progress,revision}'=(${retryRevision}::bigint+1)::text)
          OR EXISTS (SELECT 1 FROM relay_workflow_vm_attempts prior
            WHERE prior.job_id=j.job_id AND prior.attempt_id=${attempt.attemptId})
        )
      `
      }
    FOR SHARE`;
  if (!job) return yield* denied();
  const [placement] = yield* sql`SELECT thread_id FROM relay_thread_placements
    WHERE thread_id=${threadId} AND workflow_job_id=${jobId} AND audience='repository'
      AND organization_id=${organizationId} AND repository_id=${repositoryId}
      AND environment_id=${binding.environmentId} AND generation=${binding.generation}
      AND operation_id IS NULL FOR SHARE`;
  if (!placement) return yield* denied();
  const attemptIdentity = yield* encodeAttemptIdentity({ binding, ...attempt });
  yield* sql`INSERT INTO relay_workflow_vm_attempts(job_id,attempt_id,identity)
    VALUES (${jobId},${attempt.attemptId},${attemptIdentity}::jsonb) ON CONFLICT DO NOTHING`;
  const [registration] = yield* sql`SELECT attempt_id FROM relay_workflow_vm_attempts
    WHERE job_id=${jobId} AND attempt_id=${attempt.attemptId} AND identity=${attemptIdentity}::jsonb FOR SHARE`;
  if (!registration) return yield* denied();
  return yield* readWorkflowRunFollowUpConfiguration(sql, box, binding);
}, Effect.mapError(safeError));

/** Only call after authorizing the current workflow attempt or follow-up actor. */
export const readWorkflowRunFollowUpConfiguration = Effect.fnUntraced(function* (
  sql: PgClient,
  box: RelaySecretBox["Service"],
  binding: WorkflowVmDispatchBinding,
) {
  const { files } = yield* openInstalledSnapshot(sql, box, binding);
  return { files } satisfies RelayWorkflowVmEnvFiles;
}, Effect.mapError(safeError));

/** For the exact live guest's server to check shared patches, including after completion. */
export const readWorkflowRunReviewSecrets = Effect.fnUntraced(function* (
  sql: PgClient,
  box: RelaySecretBox["Service"],
  binding: WorkflowVmDispatchBinding,
) {
  return Redacted.make(secretValues(yield* openInstalledSnapshot(sql, box, binding)));
}, Effect.mapError(safeError));
