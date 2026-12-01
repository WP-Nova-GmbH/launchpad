import type { RepositoryWorkflowJob } from "@t3tools/contracts/workflows";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { RelayDb } from "../db.ts";
import type { WorkflowJobRecord } from "../jobs/Workflows.ts";
import * as Sources from "../workflowSources/Sources.ts";
import { originalAuthority } from "./OriginalAuthority.ts";

const maxAttempts = 4;
const unavailableWarning = "Couldn’t update the issue status in Linear.";
const overrideWarning = "Couldn’t confirm the issue status after a manual move in Linear.";

const statusReceipt = Schema.Struct({ stateId: Schema.String, updatedAt: Schema.String });
const statusAttempt = Schema.Struct({ stateId: Schema.String, previousUpdatedAt: Schema.String });
const syncState = Schema.Struct({
  attemptRevision: Schema.optional(Schema.Int),
  attempts: Schema.optional(Schema.Int),
  overridden: Schema.optional(Schema.Boolean),
  handledExternalAt: Schema.optional(Schema.String),
  applied: Schema.optional(statusReceipt),
  sending: Schema.optional(statusAttempt),
});
type SyncState = typeof syncState.Type;
type StatusReceipt = typeof statusReceipt.Type;

class StatusWriteSuperseded extends Schema.TaggedError<StatusWriteSuperseded>()(
  "StatusWriteSuperseded",
  {},
) {}

type Job = Pick<WorkflowJobRecord, "jobId" | "organizationId" | "repositoryId" | "record"> & {
  cancelled: boolean;
};
type Lease = { record: unknown; settled_revision: number; due: boolean };

export function desiredLinearStatus(job: RepositoryWorkflowJob, cancelled = false) {
  const mapping = job.workflow?.automation?.statusUpdates;
  const milestone = job.progress?.linearStatus;
  if (
    job.origin?.kind !== "automation" ||
    !job.event ||
    !mapping ||
    !milestone ||
    cancelled ||
    job.status === "cancelling" ||
    job.status === "cancelled" ||
    job.status === "failed" ||
    (job.status === "done" && milestone.phase !== "ready_for_review")
  )
    return null;
  return {
    revision: milestone.revision,
    stateId:
      milestone.phase === "in_progress" ? mapping.inProgressStateId : mapping.readyForReviewStateId,
  };
}

function sameStatus(a: StatusReceipt, b: StatusReceipt) {
  return a.stateId === b.stateId && Date.parse(a.updatedAt) === Date.parse(b.updatedAt);
}

/** Exact receipt, or a signed echo of an attempt whose HTTP reply was lost. */
function isCurrentLaunchpadWrite(
  current: StatusReceipt,
  state: Pick<SyncState, "applied" | "sending">,
  ownEvent: StatusReceipt | undefined,
) {
  return (
    (state.applied !== undefined && sameStatus(current, state.applied)) ||
    (state.sending !== undefined &&
      ownEvent !== undefined &&
      current.stateId === state.sending.stateId &&
      Date.parse(current.updatedAt) > Date.parse(state.sending.previousUpdatedAt) &&
      sameStatus(current, ownEvent))
  );
}

const statusHistory = Effect.fnUntraced(function* ({ record }: Job) {
  const origin = record.origin;
  const event = record.event;
  if (origin?.kind !== "automation" || !event) return {};
  const sql = (yield* RelayDb).$client;
  const changes = yield* sql<StatusReceipt & { isLaunchpad: boolean }>`
    SELECT DISTINCT ON (facts->>'launchpadStatusWrite')
      facts->>'stateId' AS "stateId", facts->>'issueUpdatedAt' AS "updatedAt",
      (facts->>'launchpadStatusWrite')::boolean AS "isLaunchpad"
    FROM relay_workflow_occurrences
    WHERE application_id=${origin.source.applicationId} AND workspace_id=${origin.source.workspaceId}
      AND facts->>'issueId'=${event.issueId} AND facts ? 'launchpadStatusWrite'
      AND occurred_at >= ${event.occurredAt} AND facts->>'issueUpdatedAt' > ${event.issueUpdatedAt}
    ORDER BY facts->>'launchpadStatusWrite', facts->>'issueUpdatedAt' DESC`;
  return {
    external: changes.find((change) => !change.isLaunchpad),
    own: changes.find((change) => change.isLaunchpad),
  };
});

const observedNonStatusEdit = Effect.fnUntraced(function* (
  { record }: Job,
  current: StatusReceipt,
) {
  const { origin, event } = record;
  if (origin?.kind !== "automation" || !event) return false;
  const sql = (yield* RelayDb).$client;
  const [observed] = yield* sql`SELECT 1 FROM relay_workflow_occurrences
    WHERE application_id=${origin.source.applicationId} AND workspace_id=${origin.source.workspaceId}
      AND occurred_at >= ${event.occurredAt}
      AND facts->>'issueId'=${event.issueId} AND facts->>'stateId'=${current.stateId}
      AND facts->>'issueUpdatedAt'=${DateTime.formatIso(DateTime.makeUnsafe(current.updatedAt))}
      AND NOT (facts ? 'launchpadStatusWrite') LIMIT 1`;
  return observed !== undefined;
});

const readJob = Effect.fnUntraced(function* (jobId: string) {
  const sql = (yield* RelayDb).$client;
  const [job] = yield* sql<Job>`SELECT job_id AS "jobId", organization_id AS "organizationId",
    repository_id AS "repositoryId", record,
    COALESCE(pending_control#>>'{response,operation}'='cancel',false) AS cancelled
    FROM relay_workflow_jobs WHERE job_id=${jobId}`;
  return job;
});

const syncJob = Effect.fn("workflowEvents.syncLinearIssueStatus")(function* (jobId: string) {
  const sql = (yield* RelayDb).$client;
  const lease = yield* (yield* Crypto.Crypto).randomUUIDv4;
  const [row] =
    yield* sql<Lease>`INSERT INTO relay_workflow_linear_status (job_id,lease,lease_until)
    SELECT job_id,${lease},clock_timestamp() + interval '1 minute' FROM relay_workflow_jobs WHERE job_id=${jobId}
    ON CONFLICT (job_id) DO UPDATE SET lease=excluded.lease,lease_until=excluded.lease_until
    WHERE (relay_workflow_linear_status.lease_until IS NULL OR relay_workflow_linear_status.lease_until < clock_timestamp())
    RETURNING record, settled_revision,
      (next_attempt_at IS NULL OR next_attempt_at <= clock_timestamp()) AS due`;
  if (!row) return;
  const wait = Effect.gen(function* () {
    const job = yield* readJob(jobId);
    const event = job?.record.event;
    if (!job || !event || job.record.origin?.kind !== "automation") return;
    const desired = desiredLinearStatus(job.record, job.cancelled);
    const revision = job.record.progress?.linearStatus?.revision ?? -1;
    let state = yield* Schema.decodeUnknownEffect(syncState)(row.record);
    if (!row.due && state.attemptRevision === revision) return;
    const history = yield* statusHistory(job);
    const external =
      history.external &&
      (state.handledExternalAt === undefined ||
        history.external.updatedAt > state.handledExternalAt)
        ? history.external
        : undefined;
    const reconciliation = external !== undefined && Boolean(state.applied || state.sending);
    const pending =
      !state.overridden && desired !== null && desired.revision > row.settled_revision;
    if (!pending && !reconciliation) return;
    const attempts = (state.attemptRevision === revision ? (state.attempts ?? 0) : 0) + 1;
    let armedWrite = false;
    const settle = (record: SyncState, warning: string | null = null) =>
      sql`UPDATE relay_workflow_linear_status SET record=${sql.json(record)}, warning=${warning},
        settled_revision=GREATEST(settled_revision, ${revision}), next_attempt_at=NULL
        WHERE job_id=${jobId} AND lease=${lease}`;

    if (external && !reconciliation) {
      yield* settle({ overridden: true });
      return;
    }

    const update = Effect.gen(function* () {
      const { connection } = yield* originalAuthority(job);
      const current = yield* Sources.readIssueStatus(connection, event.issueId);
      if (current.teamId !== event.teamId) {
        yield* settle({ overridden: true }, "The Linear issue moved to a different team.");
        return;
      }
      const { own } = history;
      let confirmedWrite: StatusReceipt | undefined = isCurrentLaunchpadWrite(current, state, own)
        ? current
        : undefined;
      // The exact current version can be a signed title or description edit
      // after Launchpad's last status write.
      if (
        !confirmedWrite &&
        external &&
        own &&
        own.stateId === current.stateId &&
        Date.parse(external.updatedAt) < Date.parse(own.updatedAt) &&
        Date.parse(own.updatedAt) < Date.parse(current.updatedAt) &&
        isCurrentLaunchpadWrite(own, state, own) &&
        (yield* observedNonStatusEdit(job, current))
      )
        confirmedWrite = own;
      const knownWrite = confirmedWrite !== undefined;
      if (external && state.sending && !knownWrite && current.stateId === external.stateId)
        return yield* new IssueStatusUnconfirmed();
      if (
        external &&
        (current.stateId === external.stateId ||
          !knownWrite ||
          Date.parse(external.updatedAt) >= Date.parse(current.updatedAt))
      ) {
        const possiblyOverwritten =
          current.stateId !== external.stateId &&
          Date.parse(external.updatedAt) <= Date.parse(current.updatedAt) &&
          (state.sending?.stateId === current.stateId ||
            state.applied?.stateId === current.stateId);
        if (!knownWrite && possiblyOverwritten) return yield* new IssueStatusUnconfirmed();
        yield* settle({ overridden: true }, possiblyOverwritten ? overrideWarning : null);
        return;
      }
      const target = external?.stateId ?? desired?.stateId;
      if (!target) return;
      if (confirmedWrite) state = { ...state, sending: undefined, applied: confirmedWrite };
      // A signed status transition can confirm a lost reply even if a subsequent
      // title or description edit changed the issue-wide version. A corrective
      // write still requires proof that our exact write is current.
      if (
        !external &&
        state.sending &&
        history.own &&
        current.stateId === state.sending.stateId &&
        history.own.stateId === current.stateId &&
        Date.parse(history.own.updatedAt) > Date.parse(state.sending.previousUpdatedAt) &&
        Date.parse(history.own.updatedAt) <= Date.parse(current.updatedAt)
      ) {
        state = { ...state, sending: undefined, applied: history.own };
      }
      const expected = state.applied?.stateId ?? event.stateId;
      if (!external && current.stateId !== expected) {
        if (current.stateId === state.sending?.stateId) {
          return yield* new IssueStatusUnconfirmed();
        }
        // The live issue can move before its webhook arrives.
        yield* settle({ overridden: true });
        return;
      }
      // An interrupted write may still reach Linear. Observe it before sending
      // another status that the old request could later overwrite.
      if (!external && state.sending) return yield* new IssueStatusUnconfirmed();
      if (current.stateId === target) {
        yield* settle(external ? { overridden: true } : { ...state, attempts: undefined });
        return;
      }

      const receipt = yield* Sources.writeIssueStatus(
        connection,
        event.issueId,
        event.teamId,
        target,
        (currentConnection) =>
          Effect.gen(function* () {
            const latest = yield* readJob(jobId);
            if (!latest) return yield* new StatusWriteSuperseded();
            const latestDesired = desiredLinearStatus(latest.record, latest.cancelled);
            if (!external && latestDesired?.revision !== desired?.revision)
              return yield* new StatusWriteSuperseded();
            const authority = yield* originalAuthority(latest);
            if (authority.connection.authorization_epoch !== currentConnection.authorization_epoch)
              return yield* new StatusWriteSuperseded();
            const latestHistory = yield* statusHistory(job);
            if (latestHistory.external?.updatedAt !== external?.updatedAt)
              return yield* new StatusWriteSuperseded();
            state = {
              ...state,
              sending: { stateId: target, previousUpdatedAt: current.updatedAt },
            };
            const armed =
              yield* sql`UPDATE relay_workflow_linear_status SET record=${sql.json(state)}
            WHERE job_id=${jobId} AND lease=${lease} AND lease_until > clock_timestamp()
            RETURNING job_id`;
            if (!armed.length) return yield* new StatusWriteSuperseded();
            armedWrite = true;
          }),
      );
      yield* settle(
        external
          ? { overridden: true, handledExternalAt: external.updatedAt, applied: receipt }
          : { applied: receipt },
      );
    });

    yield* update.pipe(
      Effect.timeout("25 seconds"),
      Effect.catch((error) => {
        if (error._tag === "StatusWriteSuperseded") return Effect.void;
        if (
          armedWrite &&
          error._tag === "WorkflowSourceError" &&
          ["rate_limited", "forbidden", "invalid_input", "reconnect_required"].includes(error.code)
        )
          state = { ...state, sending: undefined };
        const retryable =
          error._tag === "IssueStatusUnconfirmed" ||
          error._tag === "TimeoutError" ||
          (error._tag === "WorkflowSourceError" &&
            ["unavailable", "rate_limited", "refresh_in_progress"].includes(error.code)) ||
          (error._tag === "WorkflowQueued" && error.code === "source_unavailable");
        const reconnect =
          (error._tag === "WorkflowQueued" && error.code === "source_reconnect") ||
          (error._tag === "WorkflowSourceError" && error.code === "reconnect_required");
        const warning = external
          ? overrideWarning
          : reconnect
            ? "Linear needs to be reconnected before it can update issue statuses."
            : unavailableWarning;
        if (!retryable || attempts >= maxAttempts)
          return settle(external ? { overridden: true } : { ...state, attempts }, warning).pipe(
            Effect.asVoid,
          );
        const providerRetryAt = "retryAt" in error ? error.retryAt : undefined;
        const record = { ...state, attemptRevision: revision, attempts };
        return Effect.gen(function* () {
          const now = (yield* DateTime.now).epochMilliseconds;
          const backoff = Math.max(10 * 2 ** attempts, ((providerRetryAt ?? 0) - now) / 1000);
          yield* sql`UPDATE relay_workflow_linear_status SET record=${sql.json(record)},
            next_attempt_at=clock_timestamp() + ${backoff} * interval '1 second'
            WHERE job_id=${jobId} AND lease=${lease}`;
        });
      }),
    );
  });
  yield* wait.pipe(
    Effect.timeout("40 seconds"),
    Effect.ensuring(
      sql`UPDATE relay_workflow_linear_status SET lease=NULL,lease_until=NULL
      WHERE job_id=${jobId} AND lease=${lease}`.pipe(Effect.ignoreCause({ log: true })),
    ),
  );
});

class IssueStatusUnconfirmed extends Schema.TaggedError<IssueStatusUnconfirmed>()(
  "IssueStatusUnconfirmed",
  {},
) {}

export const deliverLinearIssueStatuses = Effect.fn("workflowEvents.deliverLinearIssueStatuses")(
  function* (occurrenceId?: string) {
    const sql = (yield* RelayDb).$client;
    const jobs = yield* sql<{ jobId: string }>`SELECT j.job_id AS "jobId"
      FROM relay_workflow_jobs j LEFT JOIN relay_workflow_linear_status s USING(job_id)
      WHERE j.record#>>'{origin,kind}'='automation'
        AND j.record#>'{workflow,automation,statusUpdates}' IS NOT NULL
        AND j.record#>'{progress,linearStatus}' IS NOT NULL
        AND (${occurrenceId ?? null}::text IS NULL OR j.job_id IN (
          SELECT job_id FROM relay_workflow_admissions WHERE occurrence_id=${occurrenceId ?? null}))
        AND (s.lease_until IS NULL OR s.lease_until < clock_timestamp())
        AND (s.next_attempt_at IS NULL OR s.next_attempt_at <= clock_timestamp()
          OR s.record->>'attemptRevision' IS DISTINCT FROM j.record#>>'{progress,linearStatus,revision}')
        AND (
          (j.status NOT IN ('cancelling','cancelled','failed')
            AND COALESCE(s.record->>'overridden','false')='false'
            AND COALESCE(j.pending_control#>>'{response,operation}','') <> 'cancel'
            AND (j.status <> 'done' OR j.record#>>'{progress,linearStatus,phase}'='ready_for_review')
            AND (j.record#>>'{progress,linearStatus,revision}')::int > COALESCE(s.settled_revision,-1))
          OR ((s.record ? 'applied' OR s.record ? 'sending') AND EXISTS (
            SELECT 1 FROM relay_workflow_occurrences o
            WHERE o.application_id=j.record#>>'{origin,source,applicationId}'
              AND o.workspace_id=j.record#>>'{origin,source,workspaceId}'
              AND o.facts->>'issueId'=j.record#>>'{event,issueId}'
              AND o.occurred_at >= j.record#>>'{event,occurredAt}'
              AND o.facts->>'issueUpdatedAt' > j.record#>>'{event,issueUpdatedAt}'
              AND o.facts->>'issueUpdatedAt' > COALESCE(s.record->>'handledExternalAt','')
              AND o.facts ? 'launchpadStatusWrite' AND o.facts->>'launchpadStatusWrite'='false'))
        ) ORDER BY s.next_attempt_at NULLS FIRST, j.checked_at, j.created_at LIMIT 12`;
    yield* Effect.forEach(
      jobs,
      ({ jobId }) => syncJob(jobId).pipe(Effect.ignoreCause({ log: true })),
      {
        concurrency: 4,
        discard: true,
      },
    );
  },
);
