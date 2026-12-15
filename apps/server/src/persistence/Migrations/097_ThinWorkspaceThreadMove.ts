import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE thread_move_transfer_intents RENAME TO thread_move_transfer_intents_previous`;
  yield* sql`CREATE TABLE thread_move_transfer_intents (
    operation_id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL REFERENCES thread_execution_fences(thread_id) ON DELETE CASCADE,
    environment_id TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK(generation > 0),
    source_formats_json TEXT NOT NULL CHECK(json_valid(source_formats_json)),
    encoding_policy TEXT CHECK(encoding_policy IN ('v1-64MiB','workspace-raw-v2-8MiB','workspace-git-v3-8MiB','workspace-git-thin-v4-8MiB')),
    manifest_sha256 TEXT CHECK(manifest_sha256 IS NULL OR length(manifest_sha256)=64)
  )`;
  yield* sql`INSERT INTO thread_move_transfer_intents
    (operation_id,thread_id,environment_id,generation,source_formats_json,encoding_policy,manifest_sha256)
    SELECT operation_id,thread_id,environment_id,generation,source_formats_json,encoding_policy,manifest_sha256
    FROM thread_move_transfer_intents_previous`;
  yield* sql`DROP TABLE thread_move_transfer_intents_previous`;
});
