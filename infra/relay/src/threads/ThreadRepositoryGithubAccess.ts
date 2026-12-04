import type { PgClient } from "@effect/sql-pg/PgClient";
import { THIN_WORKSPACE_TRANSFER_FORMAT } from "@t3tools/shared/threadTransferEncoding";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { GithubApp } from "../tenancy/GithubApp.ts";

export type ThreadRepositoryGithubScope = {
  readonly canonicalKey: string;
  readonly installationId: string;
};

export const threadRepositoryGithubScope = Effect.fnUntraced(function* (
  sql: PgClient,
  threadId: string,
) {
  const aliases = yield* sql<{
    canonicalKey: string;
    accountLogin: string | null;
    installationId: string | null;
  }>`SELECT r.canonical_key AS "canonicalKey",g.account_login AS "accountLogin",
      g.installation_id AS "installationId"
    FROM relay_repository_aliases r
    JOIN relay_thread_placements t ON t.repository_id=r.repository_id AND t.organization_id=r.organization_id
    LEFT JOIN relay_github_installations g ON g.organization_id=r.organization_id
    WHERE t.thread_id=${threadId} AND r.canonical_key LIKE 'github.com/%'`;
  const [alias] = aliases;
  if (
    aliases.length !== 1 ||
    alias?.accountLogin == null ||
    alias.installationId == null ||
    !alias.canonicalKey.toLowerCase().startsWith(`github.com/${alias.accountLogin.toLowerCase()}/`)
  )
    return undefined;
  return { canonicalKey: alias.canonicalKey, installationId: alias.installationId };
});

export const sameGithubScope = (
  left: ThreadRepositoryGithubScope | undefined,
  right: ThreadRepositoryGithubScope | undefined,
) =>
  left !== undefined &&
  right !== undefined &&
  left.canonicalKey === right.canonicalKey &&
  left.installationId === right.installationId;

export const proveThinWorkspaceAccess = Effect.fnUntraced(function* (
  sql: PgClient,
  move: { readonly operationId: string; readonly threadId: string; readonly environmentId: string },
) {
  const [offered] = yield* sql`SELECT 1 FROM relay_thread_moves m
    JOIN relay_thread_vm_move_destinations d ON d.operation_id=m.operation_id
    JOIN relay_thread_vm_enrollments e ON e.allocation_id=d.allocation_id AND e.operation_id=m.operation_id
    WHERE m.operation_id=${move.operationId} AND m.thread_id=${move.threadId}
      AND m.source_environment_id=${move.environmentId}
      AND m.transfer_encoding_policy IS NULL AND e.environment_id IS NOT NULL
      AND m.source_formats_json ? ${THIN_WORKSPACE_TRANSFER_FORMAT}
      AND e.thread_transfer_formats_json ? ${THIN_WORKSPACE_TRANSFER_FORMAT}`;
  if (!offered) return undefined;
  const scope = yield* threadRepositoryGithubScope(sql, move.threadId);
  const github = yield* Effect.serviceOption(GithubApp);
  if (!scope || Option.isNone(github)) return undefined;
  return yield* github.value.mintRepositoryToken({ ...scope, access: "read" }).pipe(
    Effect.timeout("5 seconds"),
    Effect.as(scope),
    Effect.tapError(() =>
      Effect.logInfo("GitHub did not grant repository read access; moving the full history."),
    ),
    Effect.orElseSucceed(() => undefined),
  );
});
