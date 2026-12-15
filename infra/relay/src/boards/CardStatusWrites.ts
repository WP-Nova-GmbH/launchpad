import type { PgClient } from "@effect/sql-pg/PgClient";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/unstable/sql/SqlError";
import { RelayDb } from "../db.ts";
import type { BoardIntakeRecord } from "../persistence/boardSchema.ts";
import * as Sources from "../workflowSources/Sources.ts";
import * as Store from "../workflowSources/Store.ts";
import { now } from "./BoardStore.ts";

const MAX_ATTEMPTS = 4;
const WRITES_PER_PASS = 12;
const unavailableWarning = "Couldn’t update the issue status in Linear.";
const reconnectWarning = "Linear needs to be reconnected before it can update issue statuses.";
const retryableCodes = new Set(["unavailable", "rate_limited", "refresh_in_progress"]);

class StatusWriteSuperseded extends Schema.TaggedError<StatusWriteSuperseded>()(
  "StatusWriteSuperseded",
  {},
) {}

type DueWrite = { readonly cardId: string; readonly openedAt: string };

type ClaimedWrite = {
  readonly repositoryId: string;
  readonly workspaceId: string;
  readonly issueId: string;
  readonly stateId: string;
  readonly attempts: number;
  readonly intake: BoardIntakeRecord | null;
};

type Outcome = "applied" | "skipped" | "failed";

const dueWrites = (sql: PgClient) => sql<DueWrite>`
  SELECT w.card_id AS "cardId", w.opened_at AS "openedAt"
  FROM relay_board_card_status_writes w
  JOIN relay_board_cards c ON c.card_id=w.card_id AND c.state='open' AND c.opened_at=w.opened_at
  WHERE w.settled_at IS NULL AND (w.lease_until IS NULL OR w.lease_until < clock_timestamp())
    AND (w.next_attempt_at IS NULL OR w.next_attempt_at <= clock_timestamp())
  ORDER BY w.next_attempt_at NULLS FIRST, w.opened_at
  LIMIT ${WRITES_PER_PASS}`;

const claim = (sql: PgClient, write: DueWrite, lease: string) => sql<ClaimedWrite>`
  UPDATE relay_board_card_status_writes w
  SET lease=${lease}, lease_until=clock_timestamp() + interval '1 minute'
  FROM relay_board_cards c JOIN relay_boards b ON b.board_id=c.board_id
  WHERE w.card_id=${write.cardId} AND w.opened_at=${write.openedAt} AND c.card_id=w.card_id
    AND c.state='open' AND c.opened_at=w.opened_at AND w.settled_at IS NULL
    AND (w.lease_until IS NULL OR w.lease_until < clock_timestamp())
    AND (w.next_attempt_at IS NULL OR w.next_attempt_at <= clock_timestamp())
  RETURNING c.repository_id AS "repositoryId", c.issue_workspace_id AS "workspaceId",
    c.issue_id AS "issueId", w.state_id AS "stateId", w.attempts, b.intake`;

const writeStatus = Effect.fnUntraced(function* (
  claimed: ClaimedWrite,
  intake: BoardIntakeRecord,
  arm: Effect.Effect<void, SqlError | StatusWriteSuperseded>,
  settle: (outcome: Outcome, warning?: string) => Effect.Effect<void, SqlError>,
) {
  const sql = (yield* RelayDb).$client;
  const { connection } = yield* sql.withTransaction(
    Store.authority(claimed.repositoryId, intake.grantId),
  );
  if (connection.workspace_id !== claimed.workspaceId) return yield* settle("skipped");
  const current = yield* Sources.readIssueStatus(connection, claimed.issueId);
  if (current.teamId !== intake.teamId)
    return yield* settle("skipped", "The Linear issue moved to a different team.");
  if (current.stateId === claimed.stateId) return yield* settle("applied");
  if (current.stateId !== intake.stateId) return yield* settle("skipped");
  yield* Sources.writeIssueStatus(
    connection,
    claimed.issueId,
    intake.teamId,
    claimed.stateId,
    () => arm,
  );
  return yield* settle("applied");
});

const syncWrite = Effect.fn("CardStatusWrites.sync")(function* (write: DueWrite) {
  const sql = (yield* RelayDb).$client;
  const lease = yield* (yield* Crypto.Crypto).randomUUIDv4;
  const [claimed] = yield* claim(sql, write, lease);
  if (!claimed) return;
  const where = sql`card_id=${write.cardId} AND opened_at=${write.openedAt} AND lease=${lease}`;
  const settle = (outcome: Outcome, warning: string | null = null) =>
    Effect.gen(function* () {
      yield* sql`UPDATE relay_board_card_status_writes SET settled_at=${yield* now},
        outcome=${outcome}, warning=${warning}, sending=false, next_attempt_at=NULL
        WHERE ${where}`;
    });
  const arm = Effect.gen(function* () {
    const armed = yield* sql`UPDATE relay_board_card_status_writes SET sending=true
      WHERE ${where} AND lease_until > clock_timestamp() AND EXISTS (
        SELECT 1 FROM relay_board_cards c WHERE c.card_id=${write.cardId}
          AND c.state='open' AND c.opened_at=${write.openedAt})
      RETURNING card_id`;
    if (armed.length === 0) return yield* new StatusWriteSuperseded();
  });
  const attempt = claimed.intake
    ? writeStatus(claimed, claimed.intake, arm, settle)
    : settle("skipped");
  yield* attempt.pipe(
    Effect.timeout("25 seconds"),
    Effect.catch((error) => {
      if (error._tag === "StatusWriteSuperseded") return Effect.void;
      const attempts = claimed.attempts + 1;
      const sourceError = error._tag === "WorkflowSourceError" ? error : null;
      const retryable =
        error._tag === "TimeoutError" ||
        error._tag === "SqlError" ||
        (sourceError !== null && retryableCodes.has(sourceError.code));
      if (!retryable || attempts >= MAX_ATTEMPTS)
        return settle(
          "failed",
          sourceError?.code === "reconnect_required" ? reconnectWarning : unavailableWarning,
        );
      return Effect.gen(function* () {
        const millis = (yield* DateTime.now).epochMilliseconds;
        const backoff = Math.max(10 * 2 ** attempts, ((sourceError?.retryAt ?? 0) - millis) / 1000);
        yield* sql`UPDATE relay_board_card_status_writes SET attempts=${attempts}, sending=false,
          next_attempt_at=clock_timestamp() + ${backoff} * interval '1 second'
          WHERE ${where}`;
      });
    }),
    Effect.ensuring(
      sql`UPDATE relay_board_card_status_writes SET lease=NULL, lease_until=NULL
        WHERE ${where}`.pipe(Effect.ignoreCause({ log: true })),
    ),
  );
});

export const deliverCardStatusWrites = Effect.fn("CardStatusWrites.deliver")(function* () {
  const writes = yield* dueWrites((yield* RelayDb).$client);
  yield* Effect.forEach(
    writes,
    (write) => syncWrite(write).pipe(Effect.ignoreCause({ log: true })),
    {
      concurrency: 4,
      discard: true,
    },
  );
});
