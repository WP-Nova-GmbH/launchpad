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
  readonly name: string;
  readonly kind: "variable" | "secret";
  readonly value: string;
  readonly keep: boolean;
}

export interface EnvFileDraft {
  readonly path: string;
  readonly rows: ReadonlyArray<EnvDraftRow>;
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
    rows: file.entries.map((entry) =>
      entry.kind === "variable"
        ? { id: rowId(), name: entry.name, kind: "variable", value: entry.value, keep: false }
        : { id: rowId(), name: entry.name, kind: "secret", value: "", keep: true },
    ),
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
  return !saved || comparable(draft) !== comparable(draftFromFile(saved));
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
