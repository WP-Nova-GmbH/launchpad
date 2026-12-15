import type { PgClient } from "@effect/sql-pg/PgClient";

export const mirrorStartedSession = (sql: PgClient, threadId: string) =>
  sql`INSERT INTO relay_thread_history(thread_id,cursor,environment_id,source_sequence,event_json)
    SELECT ${threadId},COALESCE(MAX(cursor),0)+1,${`session-${threadId}`},1,${JSON.stringify({
      type: "thread.session-set",
      payload: { session: { status: "stopped", activeTurnId: null } },
    })}::jsonb FROM relay_thread_history WHERE thread_id=${threadId}`;
