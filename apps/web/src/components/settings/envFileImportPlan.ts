import {
  isEnvFilePath,
  type RelayEnvFile,
  type RelayUpdateRepositoryEnvFiles,
} from "@t3tools/contracts/relay";
import { parseEnvFileText, suggestedEnvKeyKind } from "./envFileText";

export interface ImportKey {
  readonly name: string;
  readonly value: string;
  readonly kind: "variable" | "secret";
  /**
   * Keys already saved keep their kind; only new keys can be switched. Saved secret values are
   * never shown, so a secret with a local value is `replaced`, which may keep the same value.
   */
  readonly change: "new" | "updated" | "replaced" | "unchanged";
}

export interface ImportFile {
  readonly path: string;
  /** Why the file cannot be imported; such a file has no keys. */
  readonly issue?: string;
  readonly existing: boolean;
  readonly keys: ReadonlyArray<ImportKey>;
  /** Saved keys the local file does not have. The import keeps them. */
  readonly kept: number;
}

type ImportMutation = Extract<RelayUpdateRepositoryEnvFiles["mutation"], { kind: "importFiles" }>;

/**
 * Compares env files found in a checkout with the repository's saved env files. A key in both
 * keeps its saved kind; an empty local value, often a placeholder, never replaces a saved one.
 */
export function planImport(
  found: ReadonlyArray<{ readonly path: string; readonly contents: string }>,
  saved: ReadonlyArray<RelayEnvFile>,
): ReadonlyArray<ImportFile> {
  const savedByPath = new Map(saved.map((file) => [file.path, file]));
  return found.map(({ path, contents }) => {
    const savedFile = savedByPath.get(path);
    const existing = savedFile !== undefined;
    if (!isEnvFilePath(path))
      return { path, existing, keys: [], kept: 0, issue: "This path cannot hold an env file." };
    const parsed = parseEnvFileText(contents);
    if (!parsed.entries) return { path, existing, keys: [], kept: 0, issue: parsed.error };
    if (parsed.entries.length === 0)
      return { path, existing, keys: [], kept: 0, issue: "Has no keys to import." };
    const savedByName = new Map(savedFile?.entries.map((entry) => [entry.name, entry]));
    const keys = parsed.entries.map(({ name, value }): ImportKey => {
      const before = savedByName.get(name);
      if (!before)
        return {
          name,
          value,
          kind: value === "" ? "variable" : suggestedEnvKeyKind(name, value),
          change: "new",
        };
      if (before.kind === "secret")
        return { name, value, kind: "secret", change: value === "" ? "unchanged" : "replaced" };
      return {
        name,
        value,
        kind: "variable",
        change: value === "" || before.value === value ? "unchanged" : "updated",
      };
    });
    const local = new Set(keys.map(({ name }) => name));
    const kept = savedFile?.entries.filter(({ name }) => !local.has(name)).length ?? 0;
    return { path, existing, keys, kept };
  });
}

/** Whether importing the file would change anything. */
export const importChanges = (file: ImportFile) =>
  !file.issue && file.keys.some(({ change }) => change !== "unchanged");

export function setImportKeyKind(
  files: ReadonlyArray<ImportFile>,
  path: string,
  name: string,
  kind: "variable" | "secret",
): ReadonlyArray<ImportFile> {
  return files.map((file) =>
    file.path !== path
      ? file
      : {
          ...file,
          keys: file.keys.map((key) =>
            key.name === name && key.change === "new" ? { ...key, kind } : key,
          ),
        },
  );
}

/**
 * The relay update for the chosen files. Saved keys keep their order and gain local values;
 * saved keys missing locally stay, secrets by name; new keys follow in local order.
 */
export function importFilesMutation(
  files: ReadonlyArray<ImportFile>,
  chosen: ReadonlySet<string>,
  saved: ReadonlyArray<RelayEnvFile>,
): ImportMutation | undefined {
  const savedByPath = new Map(saved.map((file) => [file.path, file]));
  const imported = files
    .filter((file) => chosen.has(file.path) && importChanges(file))
    .map((file) => {
      const local = new Map(file.keys.map((key) => [key.name, key]));
      const savedEntries = savedByPath.get(file.path)?.entries ?? [];
      const entries: Array<ImportMutation["files"][number]["entries"][number]> = savedEntries.map(
        (entry) => {
          const key = local.get(entry.name);
          if (entry.kind === "secret")
            return key && key.change === "replaced"
              ? { kind: "secret", name: entry.name, value: key.value }
              : { kind: "keepSecret", name: entry.name };
          return {
            kind: "variable",
            name: entry.name,
            value: key?.change === "updated" ? key.value : entry.value,
          };
        },
      );
      for (const key of file.keys)
        if (key.change === "new")
          entries.push({ kind: key.kind, name: key.name, value: key.value });
      return { path: file.path, replace: savedByPath.has(file.path), entries };
    });
  return imported.length > 0 ? { kind: "importFiles", files: imported } : undefined;
}
