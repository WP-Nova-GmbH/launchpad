import type { PgClient } from "@effect/sql-pg/PgClient";
import { ThreadMoveProgressReport, ThreadMoveProgressSnapshot } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { ThreadMove } from "./ThreadPlacementStore.ts";
import { makeThreadMoveParticipantStatus } from "./ThreadMoveParticipantStatus.ts";
import { logThreadMoveMilestone } from "./ThreadMoveMilestone.ts";

const decode = Schema.decodeUnknownEffect(Schema.Array(ThreadMoveProgressSnapshot));
const stages = [
  "capturing",
  "packing",
  "uploading",
  "downloading",
  "installing",
  "setup",
  "activating",
];

/** At most two latest snapshots per move; never part of the orchestration event stream. */
export function makeThreadMoveProgressStore(sql: PgClient) {
  const read = Effect.fnUntraced(function* (operationId: string) {
    const rows = yield* sql<{ snapshot: unknown }>`SELECT snapshot FROM relay_thread_move_progress
      WHERE operation_id=${operationId} ORDER BY environment_id`;
    return yield* decode(rows.map((row) => row.snapshot)).pipe(Effect.orDie);
  });
  const report = Effect.fnUntraced(function* (
    move: ThreadMove,
    input: ThreadMoveProgressReport & { environmentId: string; generation: number },
  ) {
    // A final/cancelling journal always wins, including a late request from an old process.
    if (["completed", "aborting", "aborted"].includes(move.phase)) return false;
    const source =
      input.environmentId === move.sourceEnvironmentId &&
      input.generation === move.expectedGeneration;
    const destination =
      input.environmentId === move.destinationEnvironmentId &&
      input.generation === move.expectedGeneration + 1;
    if (!source && !destination) return false;
    if (source && input.waitingForAuth != null) return false;
    if (
      !(yield* makeThreadMoveParticipantStatus(sql).acceptsProgress({
        ...input,
        operationId: move.operationId,
      }))
    )
      return false;
    if (
      (input.totalBytes !== null && input.completedBytes > input.totalBytes) ||
      (input.totalArtifacts !== null && input.completedArtifacts > input.totalArtifacts)
    )
      return false;
    if (
      (source && !["capturing", "packing", "uploading"].includes(input.stage)) ||
      (destination && !["downloading", "installing", "setup", "activating"].includes(input.stage))
    )
      return false;
    const snapshot: ThreadMoveProgressSnapshot = {
      ...input,
      threadId: move.threadId,
      operationId: move.operationId,
      participant: source ? "source" : "destination",
      updatedAt: DateTime.formatIso(yield* DateTime.now),
    };
    const stage = stages.indexOf(input.stage);
    const [written] = yield* sql<{ started: boolean }>`WITH previous AS (
        SELECT attempt,stage FROM relay_thread_move_progress
        WHERE operation_id=${move.operationId} AND environment_id=${input.environmentId})
      INSERT INTO relay_thread_move_progress
      (operation_id,environment_id,generation,attempt,revision,stage,snapshot)
      VALUES (${move.operationId},${input.environmentId},${input.generation},${input.attempt},${input.revision},${stage},${sql.json(snapshot)})
      ON CONFLICT(operation_id,environment_id) DO UPDATE SET
        attempt=excluded.attempt,revision=excluded.revision,stage=excluded.stage,snapshot=excluded.snapshot
      WHERE relay_thread_move_progress.generation=excluded.generation
        AND (excluded.attempt>relay_thread_move_progress.attempt OR
          (excluded.attempt=relay_thread_move_progress.attempt AND excluded.revision>relay_thread_move_progress.revision
            AND excluded.stage>=relay_thread_move_progress.stage
            AND (excluded.stage>relay_thread_move_progress.stage OR
              ((excluded.snapshot->>'completedBytes')::bigint>=(relay_thread_move_progress.snapshot->>'completedBytes')::bigint
                AND (excluded.snapshot->>'completedArtifacts')::bigint>=(relay_thread_move_progress.snapshot->>'completedArtifacts')::bigint))))
      RETURNING NOT EXISTS(SELECT 1 FROM previous p WHERE p.attempt=${input.attempt} AND p.stage=${stage}) AS started`;
    if (!written?.started) return false;
    yield* logThreadMoveMilestone("stage_started", {
      operationId: move.operationId,
      participant: snapshot.participant,
      stage: input.stage,
      attempt: input.attempt,
    });
    return true;
  });
  return { read, report };
}
