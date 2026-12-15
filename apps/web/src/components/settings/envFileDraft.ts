import {
  isEnvFileKey,
  isEnvFilePath,
  isEnvFileValue,
  type RelayEnvFile,
  type RelayUpdateRepositoryEnvFiles,
} from "@t3tools/contracts/relay";
import { suggestedEnvKeyKind } from "./envFileText";

/** One editable key. A kept secret has no value here and keeps its saved one when saved. */
export interface EnvDraftRow {
  readonly id: string;
  readonly savedName?: string;
  readonly name: string;
  readonly kind: "variable" | "secret";
  readonly value: string;
  readonly keep: boolean;
}

export interface EnvFileDraft {
  readonly path: string;
  readonly rows: ReadonlyArray<EnvDraftRow>;
  readonly conflict?: {
    readonly baseline: RelayEnvFile | undefined;
    readonly fileChanged: boolean;
    readonly names: ReadonlyArray<string>;
    readonly localRows: ReadonlyArray<EnvDraftRow>;
    readonly savedRows: ReadonlyArray<EnvDraftRow>;
  };
}

export interface EnvRowIssues {
  readonly name?: string;
  readonly value?: string;
}

let nextRowId = 0;
const rowId = () => `row-${++nextRowId}`;

export function draftFromFile(file: RelayEnvFile): EnvFileDraft {
  return {
    path: file.path,
    rows: file.entries.map((entry) => ({
      id: rowId(),
      savedName: entry.name,
      name: entry.name,
      kind: entry.kind,
      value: entry.kind === "variable" ? entry.value : "",
      keep: entry.kind === "secret",
    })),
  };
}

export function emptyRow(): EnvDraftRow {
  return { id: rowId(), name: "", kind: "variable", value: "", keep: false };
}

/** A secret becomes a variable only with a new value, since its saved value stays hidden. */
export function toggleSecret(row: EnvDraftRow): EnvDraftRow {
  if (row.kind === "variable") return { ...row, kind: "secret", keep: false };
  return { ...row, kind: "variable", keep: false, value: row.keep ? "" : row.value };
}

/** Pasted keys replace the values of keys already in the file and append the rest. */
export function mergePastedKeys(
  draft: EnvFileDraft,
  entries: ReadonlyArray<{ readonly name: string; readonly value: string }>,
): EnvFileDraft {
  const pasted = new Map(entries.map((entry) => [entry.name, entry.value]));
  const rows = draft.rows
    .filter((row) => row.name !== "" || row.value !== "" || row.keep)
    .map((row) => {
      const value = pasted.get(row.name);
      if (value === undefined) return row;
      pasted.delete(row.name);
      return { ...row, value, keep: false };
    });
  for (const [name, value] of pasted)
    rows.push({ id: rowId(), name, kind: suggestedEnvKeyKind(name, value), value, keep: false });
  return { ...draft, rows };
}

export function rowIssues(rows: ReadonlyArray<EnvDraftRow>): ReadonlyMap<string, EnvRowIssues> {
  const counts = new Map<string, number>();
  for (const { name } of rows) counts.set(name, (counts.get(name) ?? 0) + 1);
  const issues = new Map<string, EnvRowIssues>();
  for (const row of rows) {
    const name =
      row.name === ""
        ? "Enter a key."
        : !isEnvFileKey(row.name)
          ? "Use letters, numbers and underscores, starting with a letter or underscore."
          : (counts.get(row.name) ?? 0) > 1
            ? "This key is already in the file."
            : undefined;
    const value = row.keep
      ? undefined
      : !isEnvFileValue(row.value)
        ? "Use at most two kinds of quotes and no carriage returns."
        : row.kind === "secret" && row.value === ""
          ? "Enter a secret value."
          : undefined;
    if (name || value)
      issues.set(row.id, { ...(name ? { name } : {}), ...(value ? { value } : {}) });
  }
  return issues;
}

/**
 * Why the file as a whole cannot be saved. The relay alone checks the repository's size
 * budget, since saved secret sizes stay hidden from the editor.
 */
export function fileIssue(draft: EnvFileDraft): string | undefined {
  return draft.rows.length === 0 ? "Add at least one key to save this file." : undefined;
}

const comparable = (draft: EnvFileDraft) =>
  JSON.stringify(draft.rows.map(({ name, kind, value, keep }) => [name, kind, value, keep]));

export function isDraftChanged(draft: EnvFileDraft, saved: RelayEnvFile | undefined) {
  return !!draft.conflict || !saved || comparable(draft) !== comparable(draftFromFile(saved));
}

function sameValue(a: EnvDraftRow | undefined, b: EnvDraftRow | undefined) {
  return a?.kind === b?.kind && a?.keep === b?.keep && a?.value === b?.value;
}

function includeConflictingRenames(names: Set<string>, rows: ReadonlyArray<EnvDraftRow>) {
  let count;
  do {
    count = names.size;
    for (const { name, savedName } of rows) {
      if (savedName && (names.has(name) || names.has(savedName))) {
        names.add(name);
        names.add(savedName);
      }
    }
  } while (names.size !== count);
}

export function mergeEnvFileDraft(
  draft: EnvFileDraft,
  previous: RelayEnvFile | undefined,
  latest: RelayEnvFile | undefined,
): EnvFileDraft | undefined {
  const baseline = draft.conflict ? draft.conflict.baseline : previous;
  const { path, rows } = draft;
  if (!isDraftChanged(draft, baseline)) return latest && draftFromFile(latest);
  if (!latest) {
    if (!baseline) return { path, rows };
    const localRows = rows.map((row) => (row.keep ? { ...row, keep: false } : row));
    return {
      path,
      rows,
      conflict: { baseline, fileChanged: true, names: [], localRows, savedRows: [] },
    };
  }

  const original = new Map(baseline && draftFromFile(baseline).rows.map((row) => [row.name, row]));
  const saved = new Map(draftFromFile(latest).rows.map((row) => [row.name, row]));
  const local = new Map<string, EnvDraftRow[]>();
  for (const row of rows) {
    const group = local.get(row.name) ?? [];
    group.push(row);
    local.set(row.name, group);
  }

  const keys = new Set([...saved.keys(), ...local.keys(), ...original.keys()]);
  const edited = new Set<string>();
  const conflicts = new Set<string>();
  for (const name of keys) {
    const before = original.get(name);
    const current = saved.get(name);
    const mine = local.get(name) ?? [];
    const duplicate = mine.length > 1;
    if (!duplicate && sameValue(before, mine[0])) continue;
    edited.add(name);
    if (
      before?.kind === "secret" ||
      (!sameValue(before, current) && (duplicate || !sameValue(mine[0], current)))
    )
      conflicts.add(name);
  }
  includeConflictingRenames(conflicts, rows);
  const merged = (useSaved: boolean) =>
    [...keys].flatMap((name) => {
      if (edited.has(name) && !(useSaved && conflicts.has(name)))
        return (local.get(name) ?? []).map((row) =>
          row.keep && !saved.get(name)?.keep ? { ...row, keep: false } : row,
        );
      const row = saved.get(name);
      return row ? [row] : [];
    });
  const localRows = merged(false);
  const fileChanged = !baseline || !!draft.conflict?.fileChanged;
  if (!fileChanged && !conflicts.size) return { path, rows: localRows };
  const savedRows = fileChanged ? [...saved.values()] : merged(true);
  return {
    path,
    rows,
    conflict: { baseline, fileChanged, names: [...conflicts], localRows, savedRows },
  };
}

export function saveFileMutation(
  draft: EnvFileDraft,
): Extract<RelayUpdateRepositoryEnvFiles["mutation"], { kind: "saveFile" }> {
  return {
    kind: "saveFile",
    path: draft.path,
    entries: draft.rows.map(({ name, kind, value, keep }) =>
      keep ? { kind: "keepSecret", name } : { kind, name, value },
    ),
  };
}

/** Why a new file cannot use `path`, given the paths of every other env file. */
export function newPathIssue(path: string, existing: ReadonlyArray<string>): string | undefined {
  if (!isEnvFilePath(path))
    return "Use a relative path inside the repository, such as apps/web/.env.";
  for (const other of existing) {
    if (other === path) return "An env file already uses this path.";
    if (other.startsWith(`${path}/`)) return `${other} needs this path as a folder.`;
    if (path.startsWith(`${other}/`)) return `${other} is a file, so it cannot be a folder here.`;
  }
  return undefined;
}
