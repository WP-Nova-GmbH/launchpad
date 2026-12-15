import type { PgClient } from "@effect/sql-pg/PgClient";
import * as Effect from "effect/Effect";
import { finalSaveCatalogFixture } from "./finalSaveCatalog.ts";

export const nativeVmFixture = Effect.fnUntraced(function* (
  state: "running" | "paused" = "running",
) {
  const f = yield* finalSaveCatalogFixture(state);
  yield* f.sql`INSERT INTO relay_organizations(organization_id,name,created_at,updated_at) VALUES('org','Tests','now','now') ON CONFLICT DO NOTHING`;
  yield* f.sql`INSERT INTO relay_repositories(repository_id,organization_id,name,created_at,updated_at) VALUES('repo','org','Tests','now','now') ON CONFLICT DO NOTHING`;
  yield* f.sql`INSERT INTO relay_organization_members(organization_id,user_id,role,created_at,updated_at) VALUES('org',${f.input.actorUserId},'admin','now','now') ON CONFLICT DO NOTHING`;
  return {
    ...f,
    info: {
      ...f.info,
      network: { allowPublicTraffic: false },
      lifecycle: { onTimeout: "pause" as const, autoResume: false },
    },
  };
});
export type NativeVmFixture = Effect.Success<ReturnType<typeof nativeVmFixture>>;

export const writeIdleDeadline = (sql: PgClient, allocationId: string) =>
  sql`INSERT INTO relay_thread_vm_activity(allocation_id,activity,observed_at,idle_since,
      deadline_idle_since,deadline_policy_revision,deadline_time_zone,pause_due_at,delete_due_at)
    VALUES(${allocationId},'idle',clock_timestamp(),clock_timestamp()-interval '1 hour',
      clock_timestamp()-interval '1 hour',0,'UTC',clock_timestamp()-interval '30 minutes',clock_timestamp()+interval '1 day')
    ON CONFLICT(allocation_id) DO UPDATE SET activity=excluded.activity,observed_at=excluded.observed_at,
      idle_since=excluded.idle_since,deadline_idle_since=excluded.deadline_idle_since,
      deadline_policy_revision=excluded.deadline_policy_revision,deadline_time_zone=excluded.deadline_time_zone,
      pause_due_at=excluded.pause_due_at,delete_due_at=excluded.delete_due_at`;

export const readIdleDeadline = (sql: PgClient, allocationId: string) =>
  sql<{ pauseDueAt: Date | null; deadlineIdleSince: Date | null }>`
    SELECT pause_due_at AS "pauseDueAt",deadline_idle_since AS "deadlineIdleSince"
    FROM relay_thread_vm_activity WHERE allocation_id=${allocationId}`;
