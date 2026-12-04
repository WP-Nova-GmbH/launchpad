import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const dependents = yield* sql<{ sql: string }>`SELECT sql FROM sqlite_master
    WHERE tbl_name='repository_workflow_jobs' AND type IN ('index','trigger') AND sql IS NOT NULL
    ORDER BY CASE type WHEN 'index' THEN 0 ELSE 1 END, name`;
  yield* sql`CREATE TABLE repository_workflow_jobs_next (
    job_id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL,
    status TEXT NOT NULL,
    execution_reserved INTEGER NOT NULL,
    record_json TEXT NOT NULL
  )`;
  yield* sql`INSERT INTO repository_workflow_jobs_next
    (rowid,job_id,thread_id,status,execution_reserved,record_json)
    SELECT rowid,job_id,thread_id,status,execution_reserved,record_json FROM repository_workflow_jobs`;
  yield* sql`DROP TABLE repository_workflow_jobs`;
  yield* sql`ALTER TABLE repository_workflow_jobs_next RENAME TO repository_workflow_jobs`;
  for (const dependent of dependents) yield* sql.unsafe(dependent.sql);
  yield* sql`CREATE INDEX repository_workflow_jobs_thread ON repository_workflow_jobs(thread_id)`;
  yield* sql`CREATE UNIQUE INDEX repository_workflow_jobs_active_thread ON repository_workflow_jobs(thread_id)
    WHERE status NOT IN ('done','cancelled','failed') OR execution_reserved = 1`;
});
