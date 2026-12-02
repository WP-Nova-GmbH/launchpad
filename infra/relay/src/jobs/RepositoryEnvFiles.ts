import type { PgClient } from "@effect/sql-pg/PgClient";
import {
  RELAY_ENV_FILE_TOTAL_MAX_BYTES,
  isEnvFileKey,
  isEnvFilePath,
  isEnvFileValue,
  RelayOrganizationId,
  RelayRepositoryId,
  type RelayRepositoryEnvFiles,
  type RelayUpdateRepositoryEnvFiles,
} from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RelaySecretBox } from "../auth/SecretBox.ts";

export class RepositoryEnvFilesError extends Schema.TaggedError<RepositoryEnvFilesError>()(
  "RepositoryEnvFilesError",
  { reason: Schema.Literals(["invalid", "limit", "conflict", "storage"]) },
) {}

const failure = (reason: RepositoryEnvFilesError["reason"]) =>
  new RepositoryEnvFilesError({ reason });

const StoredEntry = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("variable"), name: Schema.String, value: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("secret"),
    name: Schema.String,
    sealed: Schema.String,
    bytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  }),
]);
type StoredEntry = typeof StoredEntry.Type;
type StoredSecret = Extract<StoredEntry, { kind: "secret" }>;
const StoredFile = Schema.Struct({ path: Schema.String, entries: Schema.Array(StoredEntry) });
type StoredFile = typeof StoredFile.Type;
const decodeFiles = Schema.decodeUnknownEffect(Schema.Array(StoredFile));
const SecretEnvelope = Schema.Struct({
  purpose: Schema.Literal("repository-env-file"),
  organizationId: Schema.String,
  repositoryId: Schema.String,
  path: Schema.String,
  name: Schema.String,
  value: Schema.String,
});
const SecretJson = Schema.fromJsonString(SecretEnvelope);
const encodeSecret = Schema.encodeEffect(SecretJson);
const decodeSecret = Schema.decodeUnknownEffect(SecretJson);
const utf8 = new TextEncoder();

type RepositoryScope = { readonly organizationId: string; readonly repositoryId: string };
/** Saved entries plus secret values from this update, which are sealed only once every rule passes. */
type DraftEntry =
  | StoredEntry
  | { readonly kind: "newSecret"; readonly name: string; readonly value: string };
type DraftFile = { readonly path: string; readonly entries: ReadonlyArray<DraftEntry> };

const valueBytes = (entry: DraftEntry): number =>
  entry.kind === "secret" ? entry.bytes : utf8.encode(entry.value).byteLength;
const byPath = (left: DraftFile, right: DraftFile) => (left.path < right.path ? -1 : 1);

/**
 * The first rule a set of files breaks. Stored files must pass the same rules. The only size
 * rule is the repository's total of path, key name and value bytes.
 */
const filesIssue = (files: ReadonlyArray<DraftFile>): "invalid" | "limit" | undefined => {
  const paths = new Set(files.map((file) => file.path));
  if (paths.size !== files.length) return "invalid";
  let bytes = 0;
  for (const { path, entries } of files) {
    if (!isEnvFilePath(path)) return "invalid";
    // A file cannot sit where another file needs a directory.
    for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1))
      if (paths.has(path.slice(0, slash))) return "invalid";
    if (entries.length === 0 || new Set(entries.map(({ name }) => name)).size !== entries.length)
      return "invalid";
    bytes += utf8.encode(path).byteLength;
    for (const entry of entries) {
      if (
        !isEnvFileKey(entry.name) ||
        (entry.kind !== "secret" && !isEnvFileValue(entry.value)) ||
        (entry.kind === "newSecret" && entry.value.length === 0)
      )
        return "invalid";
      bytes += entry.name.length + valueBytes(entry);
    }
  }
  return bytes > RELAY_ENV_FILE_TOTAL_MAX_BYTES ? "limit" : undefined;
};

const readStored = Effect.fnUntraced(function* (sql: PgClient, scope: RepositoryScope) {
  const [row] = yield* sql<{ revision: number; files: unknown }>`
    SELECT f.revision,f.files FROM relay_repository_env_files f
    JOIN relay_repositories r USING(repository_id)
    WHERE f.repository_id=${scope.repositoryId} AND r.organization_id=${scope.organizationId}
  `.pipe(Effect.mapError(() => failure("storage")));
  if (!row) return { revision: 0, files: [] as ReadonlyArray<StoredFile> };
  const files = yield* decodeFiles(row.files).pipe(Effect.mapError(() => failure("storage")));
  if (filesIssue(files)) return yield* failure("storage");
  return { revision: row.revision, files };
});

const publicEnvFiles = (
  scope: RepositoryScope,
  revision: number,
  files: ReadonlyArray<StoredFile>,
): RelayRepositoryEnvFiles => ({
  organizationId: RelayOrganizationId.make(scope.organizationId),
  repositoryId: RelayRepositoryId.make(scope.repositoryId),
  revision,
  files: files.map(({ path, entries }) => ({
    path,
    entries: entries.map((entry) =>
      entry.kind === "variable"
        ? { kind: "variable", name: entry.name, value: entry.value }
        : { kind: "secret", name: entry.name },
    ),
  })),
});

export const getRepositoryEnvFiles = Effect.fnUntraced(function* (
  sql: PgClient,
  scope: RepositoryScope,
) {
  const { revision, files } = yield* readStored(sql, scope);
  return publicEnvFiles(scope, revision, files);
});

/**
 * A file's new entries, or undefined when one keeps a secret the file at that path does not
 * have saved. Kept secrets stay sealed as they are.
 */
const draftEntries = (
  saved: ReadonlyArray<DraftEntry>,
  entries: Extract<RelayUpdateRepositoryEnvFiles["mutation"], { kind: "saveFile" }>["entries"],
): ReadonlyArray<DraftEntry> | undefined => {
  const next: Array<DraftEntry> = [];
  for (const entry of entries) {
    if (entry.kind === "variable")
      next.push({ kind: "variable", name: entry.name, value: entry.value });
    else if (entry.kind === "secret")
      next.push({ kind: "newSecret", name: entry.name, value: entry.value });
    else {
      const kept = saved.find(({ kind, name }) => kind === "secret" && name === entry.name);
      if (!kept) return undefined;
      next.push(kept);
    }
  }
  return next;
};

/** The caller holds maintainable-repository authority and the repository write lock. */
export const updateRepositoryEnvFiles = Effect.fnUntraced(function* (
  sql: PgClient,
  box: RelaySecretBox["Service"],
  scope: RepositoryScope,
  { expectedRevision, mutation }: RelayUpdateRepositoryEnvFiles,
) {
  const { revision, files } = yield* readStored(sql, scope);
  if (revision !== expectedRevision) return yield* failure("conflict");
  if (revision === 2_147_483_647) return yield* failure("limit");

  const next = new Map<string, DraftFile>(files.map((file) => [file.path, file]));
  if (mutation.kind === "deleteFile") {
    if (!next.delete(mutation.path)) return yield* failure("invalid");
  } else if (mutation.kind === "saveFile") {
    const entries = draftEntries(next.get(mutation.path)?.entries ?? [], mutation.entries);
    if (!entries) return yield* failure("invalid");
    next.set(mutation.path, { path: mutation.path, entries });
  } else {
    if (new Set(mutation.files.map(({ path }) => path)).size !== mutation.files.length)
      return yield* failure("invalid");
    for (const file of mutation.files) {
      if (file.replace !== next.has(file.path)) return yield* failure("invalid");
      const entries = draftEntries(next.get(file.path)?.entries ?? [], file.entries);
      if (!entries) return yield* failure("invalid");
      next.set(file.path, { path: file.path, entries });
    }
  }

  const drafts = [...next.values()].sort(byPath);
  const issue = filesIssue(drafts);
  if (issue) return yield* failure(issue);
  const stored = yield* Effect.forEach(drafts, ({ path, entries }) =>
    Effect.forEach(entries, (entry) =>
      entry.kind !== "newSecret"
        ? Effect.succeed(entry)
        : encodeSecret({
            purpose: "repository-env-file",
            organizationId: scope.organizationId,
            repositoryId: scope.repositoryId,
            path,
            name: entry.name,
            value: entry.value,
          }).pipe(
            Effect.flatMap(box.seal),
            Effect.map((sealed): StoredSecret => ({
              kind: "secret",
              name: entry.name,
              sealed,
              bytes: valueBytes(entry),
            })),
            Effect.mapError(() => failure("storage")),
          ),
    ).pipe(Effect.map((sealedEntries): StoredFile => ({ path, entries: sealedEntries }))),
  );
  const nextRevision = revision + 1;
  yield* sql`
    INSERT INTO relay_repository_env_files (repository_id,revision,files)
    VALUES (${scope.repositoryId},${nextRevision},${sql.json(stored)})
    ON CONFLICT (repository_id) DO UPDATE SET revision=excluded.revision,files=excluded.files
  `.pipe(Effect.mapError(() => failure("storage")));
  return publicEnvFiles(scope, nextRevision, stored);
});

const openEntry = Effect.fnUntraced(function* (
  box: RelaySecretBox["Service"],
  scope: RepositoryScope,
  path: string,
  entry: StoredEntry,
) {
  if (entry.kind === "variable") return entry;
  const envelope = yield* box.open(entry.sealed).pipe(
    Effect.flatMap(decodeSecret),
    Effect.mapError(() => failure("storage")),
  );
  if (
    envelope.organizationId !== scope.organizationId ||
    envelope.repositoryId !== scope.repositoryId ||
    envelope.path !== path ||
    envelope.name !== entry.name ||
    !isEnvFileValue(envelope.value) ||
    utf8.encode(envelope.value).byteLength !== entry.bytes
  )
    return yield* failure("storage");
  return { kind: "secret" as const, name: entry.name, value: envelope.value };
});

/** Caller holds the live repository's shared lock through accepting preparation. */
export const readEnvFilesForFreeze = Effect.fnUntraced(function* (
  sql: PgClient,
  box: RelaySecretBox["Service"],
  scope: RepositoryScope,
) {
  const { revision, files } = yield* readStored(sql, scope);
  const opened = yield* Effect.forEach(files, ({ path, entries }) =>
    Effect.forEach(entries, (entry) => openEntry(box, scope, path, entry)).pipe(
      Effect.map((values) => ({ path, entries: values })),
    ),
  );
  return {
    revision,
    files: opened,
    hasSecrets: files.some(({ entries }) => entries.some(({ kind }) => kind === "secret")),
  };
});
