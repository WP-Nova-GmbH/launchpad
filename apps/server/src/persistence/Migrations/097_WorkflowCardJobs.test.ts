import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runMigrations, verifyMigrationHistory } from "../Migrations.ts";

const schemaOf = (sql: SqlClient.SqlClient) =>
  sql<{ type: string; name: string }>`SELECT type, name FROM sqlite_master
    WHERE tbl_name='repository_workflow_jobs' AND type IN ('index','trigger') AND sql IS NOT NULL
    ORDER BY type, name`;

it.effect("keeps workflow jobs and lets one thread hold several with at most one active", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 96 });
    const before = yield* schemaOf(sql);
    const runtime = '{"runtime":{"kind":"vm","environmentId":"env"}}';
    yield* sql`INSERT INTO repository_workflow_jobs VALUES
      ('job-b','workflow:card','done',0,${runtime}),
      ('job-a','workflow:other','running',1,${runtime})`;
    yield* runMigrations();
    assert.deepStrictEqual(
      yield* sql`SELECT job_id,thread_id,status,execution_reserved,record_json
        FROM repository_workflow_jobs ORDER BY rowid`,
      [
        {
          job_id: "job-b",
          thread_id: "workflow:card",
          status: "done",
          execution_reserved: 0,
          record_json: runtime,
        },
        {
          job_id: "job-a",
          thread_id: "workflow:other",
          status: "running",
          execution_reserved: 1,
          record_json: runtime,
        },
      ],
    );
    const after = yield* schemaOf(sql);
    for (const entry of before) assert.deepInclude(after, entry);
    yield* sql`INSERT INTO repository_workflow_jobs VALUES ('job-c','workflow:card','waiting_capacity',0,'{}')`;
    const second = yield* sql`INSERT INTO repository_workflow_jobs
      VALUES ('job-d','workflow:card','waiting_capacity',0,'{}')`.pipe(Effect.result);
    assert.strictEqual(second._tag, "Failure");
    yield* sql`UPDATE repository_workflow_jobs SET status='done' WHERE job_id='job-c'`;
    yield* sql`INSERT INTO repository_workflow_jobs VALUES ('job-d','workflow:card','preparing',0,'{}')`;
    assert.strictEqual(
      (yield* sql`SELECT 1 FROM repository_workflow_jobs WHERE thread_id='workflow:card'`).length,
      3,
    );
    assert.strictEqual((yield* verifyMigrationHistory).through, 97);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
