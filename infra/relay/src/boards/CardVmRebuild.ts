import type { PgClient } from "@effect/sql-pg/PgClient";
import { sha256 } from "@noble/hashes/sha2";
import { WORKFLOW_RESULT_MAX_BYTES } from "@t3tools/contracts/workflows";
import * as Encoding from "effect/Encoding";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  ThreadArtifactObjectStorage,
  type makeThreadArtifactObjects,
} from "../threads/ThreadArtifactObjects.ts";
import { makeThreadArtifactStore } from "../threads/ThreadArtifactStore.ts";
import { makeThreadArtifactTransfer } from "../threads/ThreadArtifactTransfer.ts";
import { readCardVm } from "./CardVmRecord.ts";
import { cardThreadId } from "./CardVmSql.ts";

class CardVmRebuildWaiting extends Schema.TaggedError<CardVmRebuildWaiting>()(
  "CardVmRebuildWaiting",
  {},
) {}

type SavedPatch = {
  readonly artifactId: string;
  readonly sha256: string;
  readonly sizeBytes: number;
};

const lostObject = new Set(["missing", "missing or wrong size", "checksum"]);

export const reserveCardRebuild = Effect.fnUntraced(function* (
  sql: PgClient,
  cardId: string,
  jobId: string,
  observed: {
    readonly placementJobId: string | null;
    readonly placementOperationId: string | null;
  },
) {
  const threadId = cardThreadId(cardId);
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const [claimed] = yield* sql`UPDATE relay_board_card_vms cv
          SET attach_job_id=${jobId},wake_operation_id=NULL
          WHERE cv.card_id=${cardId} AND (cv.attach_job_id IS NULL OR cv.attach_job_id=${jobId}
            OR NOT EXISTS (SELECT 1 FROM relay_workflow_jobs other WHERE other.job_id=cv.attach_job_id
              AND other.status NOT IN ('done','failed','cancelled')))
          RETURNING card_id`;
        if (!claimed) return yield* new CardVmRebuildWaiting();
        const [placement] =
          yield* sql`SELECT thread_id FROM relay_thread_placements WHERE thread_id=${threadId} FOR UPDATE`;
        const [busy] = yield* sql`SELECT 1 FROM relay_thread_vm_allocations
          WHERE thread_id=${threadId} AND deleted_at IS NULL
          UNION ALL SELECT 1 FROM relay_thread_deletions WHERE thread_id=${threadId} AND phase<>'completed'`;
        if (busy) return yield* new CardVmRebuildWaiting();
        yield* sql`DELETE FROM relay_thread_deletions WHERE thread_id=${threadId} AND phase='completed'`;
        if (!placement) return true;
        const [reset] = yield* sql`UPDATE relay_thread_placements
          SET workflow_job_id=${jobId},operation_id=${jobId},environment_id=NULL,project_id=NULL,generation=1
          WHERE thread_id=${threadId} AND workflow_job_id IS NOT DISTINCT FROM ${observed.placementJobId}
            AND operation_id IS NOT DISTINCT FROM ${observed.placementOperationId}
          RETURNING thread_id`;
        if (!reset) return yield* new CardVmRebuildWaiting();
        return true;
      }),
    )
    .pipe(Effect.catchTag("CardVmRebuildWaiting", () => Effect.succeed(false)));
});

const readPatchText = Effect.fnUntraced(function* (
  sql: PgClient,
  objects: ReturnType<typeof makeThreadArtifactObjects>,
  threadId: string,
  patch: SavedPatch,
) {
  const store = makeThreadArtifactStore(sql);
  const artifact = yield* store.get(patch.artifactId);
  if (
    !artifact ||
    artifact.threadId !== threadId ||
    artifact.state !== "complete" ||
    artifact.sha256 !== patch.sha256 ||
    artifact.sizeBytes > WORKFLOW_RESULT_MAX_BYTES ||
    artifact.sizeBytes !== patch.sizeBytes
  )
    return null;
  const lease = {
    threadId,
    artifactId: artifact.artifactId,
    operationId: yield* (yield* Crypto.Crypto).randomUUIDv4,
  };
  const bytes = new Uint8Array(artifact.sizeBytes);
  let offset = 0;
  const complete = yield* Effect.acquireUseRelease(
    makeThreadArtifactTransfer(sql, objects).readPinned(lease),
    (stream) =>
      Stream.runForEach(stream, (chunk) =>
        Effect.sync(() => {
          if (offset + chunk.length <= bytes.length) bytes.set(chunk, offset);
          offset += chunk.length;
        }),
      ).pipe(Effect.map(() => offset === bytes.length)),
    () => store.releasePin(lease).pipe(Effect.ignore),
  );
  if (!complete || Encoding.encodeHex(sha256(bytes)) !== patch.sha256) return null;
  return yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: () => new CardVmRebuildWaiting(),
  }).pipe(Effect.orElseSucceed(() => null));
});

const readLatestPatch = Effect.fnUntraced(function* (
  sql: PgClient,
  threadId: string,
  latest: { readonly jobId: string; readonly resultId: string },
) {
  const [saved] = yield* sql<SavedPatch>`SELECT result#>>'{patch,artifactId}' AS "artifactId",
    result#>>'{patch,sha256}' AS sha256,(result#>>'{patch,sizeBytes}')::int AS "sizeBytes"
    FROM relay_workflow_saved_results
    WHERE job_id=${latest.jobId} AND result_id=${latest.resultId} AND thread_id=${threadId}`;
  if (!saved) return { kind: "none" } as const;
  const objects = yield* Effect.serviceOption(ThreadArtifactObjectStorage);
  if (Option.isNone(objects)) return { kind: "wait" } as const;
  const read = yield* readPatchText(sql, objects.value, threadId, saved).pipe(Effect.result);
  if (read._tag === "Success") return { kind: "read", patch: read.success } as const;
  const lost =
    read.failure._tag === "ThreadArtifactConflict" ||
    (read.failure._tag === "ThreadArtifactObjectError" && lostObject.has(read.failure.operation));
  return lost ? ({ kind: "none" } as const) : ({ kind: "wait" } as const);
});

export const readCardRebuildSource = Effect.fnUntraced(function* (sql: PgClient, cardId: string) {
  const card = yield* readCardVm(sql, cardId);
  if (!card || card.predatesReset) return { kind: "first" } as const;
  const base = {
    kind: "rebuild",
    baseCommit: card.baseCommit,
    resultId: null,
    patch: null,
  } as const;
  if (!card.latestResultJobId && !card.latestResultId) return base;
  if (!card.latestResultJobId || !card.latestResultId) return { kind: "unavailable" } as const;
  const latest = yield* readLatestPatch(sql, card.threadId, {
    jobId: card.latestResultJobId,
    resultId: card.latestResultId,
  });
  if (latest.kind === "wait") return latest;
  if (latest.kind === "none" || latest.patch === null || latest.patch.includes("\0"))
    return { kind: "unavailable" } as const;
  return { ...base, resultId: card.latestResultId, patch: latest.patch };
});
