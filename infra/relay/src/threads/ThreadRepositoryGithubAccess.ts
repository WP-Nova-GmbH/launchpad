import type { PgClient } from "@effect/sql-pg/PgClient";
import * as Effect from "effect/Effect";

export const canVmFetchThreadRepository = Effect.fnUntraced(function* (
  sql: PgClient,
  threadId: string,
) {
  const aliases = yield* sql<{
    canonicalKey: string;
    accountLogin: string | null;
  }>`SELECT r.canonical_key AS "canonicalKey",g.account_login AS "accountLogin"
    FROM relay_repository_aliases r
    JOIN relay_thread_placements t ON t.repository_id=r.repository_id AND t.organization_id=r.organization_id
    LEFT JOIN relay_github_installations g ON g.organization_id=r.organization_id
    WHERE t.thread_id=${threadId} AND r.canonical_key LIKE 'github.com/%'`;
  const [alias] = aliases;
  return (
    aliases.length === 1 &&
    alias?.accountLogin != null &&
    alias.canonicalKey.toLowerCase().startsWith(`github.com/${alias.accountLogin.toLowerCase()}/`)
  );
});
