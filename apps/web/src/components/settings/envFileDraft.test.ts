import { describe, expect, it } from "vite-plus/test";
import {
  draftFromFile,
  fileIssue,
  isDraftChanged,
  mergePastedKeys,
  newPathIssue,
  rowIssues,
  saveFileMutation,
  toggleSecret,
} from "./envFileDraft";

const saved = {
  path: "apps/api/.env",
  entries: [
    { kind: "variable", name: "PORT", value: "4000" },
    { kind: "secret", name: "DATABASE_URL" },
  ],
} as const;

describe("env file drafts", () => {
  it("keeps unchanged secrets by name and sends typed values otherwise", () => {
    const draft = draftFromFile(saved);
    expect(isDraftChanged(draft, saved)).toBe(false);
    const edited = {
      ...draft,
      rows: draft.rows.map((row) => (row.name === "PORT" ? { ...row, value: "4100" } : row)),
    };
    expect(isDraftChanged(edited, saved)).toBe(true);
    expect(saveFileMutation(edited)).toEqual({
      kind: "saveFile",
      path: "apps/api/.env",
      entries: [
        { kind: "variable", name: "PORT", value: "4100" },
        { kind: "keepSecret", name: "DATABASE_URL" },
      ],
    });
  });

  it("needs a new value to turn a saved secret into a variable", () => {
    const secret = draftFromFile(saved).rows[1]!;
    const variable = toggleSecret(secret);
    expect(variable).toMatchObject({ kind: "variable", keep: false, value: "" });
    expect(toggleSecret({ ...variable, value: "typed-here" })).toMatchObject({
      kind: "secret",
      keep: false,
      value: "typed-here",
    });
  });

  it("replaces pasted keys in place and appends new ones with suggested kinds", () => {
    const merged = mergePastedKeys(draftFromFile(saved), [
      { name: "DATABASE_URL", value: "postgres://app:hunter22@db/app" },
      { name: "SENTRY_ENV", value: "production" },
      { name: "API_TOKEN", value: "token-value-1" },
    ]);
    expect(merged.rows.map(({ name, kind, value, keep }) => ({ name, kind, value, keep }))).toEqual(
      [
        { name: "PORT", kind: "variable", value: "4000", keep: false },
        {
          name: "DATABASE_URL",
          kind: "secret",
          value: "postgres://app:hunter22@db/app",
          keep: false,
        },
        { name: "SENTRY_ENV", kind: "variable", value: "production", keep: false },
        { name: "API_TOKEN", kind: "secret", value: "token-value-1", keep: false },
      ],
    );
  });

  it("reports duplicate keys, empty secrets and unwritable values per row", () => {
    const rows = [
      { id: "a", name: "PORT", kind: "variable", value: "1", keep: false },
      { id: "b", name: "PORT", kind: "variable", value: "2", keep: false },
      { id: "c", name: "PIN", kind: "secret", value: "1234", keep: false },
      { id: "d", name: "QUOTES", kind: "variable", value: "a'b\"c`d", keep: false },
      { id: "e", name: "KEPT", kind: "secret", value: "", keep: true },
      { id: "f", name: "EMPTY", kind: "secret", value: "", keep: false },
      { id: "g", name: "K".repeat(200), kind: "variable", value: "x".repeat(8192), keep: false },
    ] as const;
    const issues = rowIssues(rows);
    expect(issues.get("a")?.name).toMatch(/already/);
    // Short secrets and long keys or values are fine; only the relay's total size counts.
    expect(issues.has("c")).toBe(false);
    expect(issues.has("g")).toBe(false);
    expect(issues.get("d")?.value).toMatch(/quotes/);
    expect(issues.has("e")).toBe(false);
    expect(issues.get("f")?.value).toMatch(/Enter a secret value/);
  });

  it("blocks saving a file without keys", () => {
    expect(fileIssue({ path: ".env", rows: [] })).toMatch(/at least one key/);
  });

  it("rejects new paths that collide with a file or a folder another file needs", () => {
    const existing = [".env", "apps/web/.env"];
    expect(newPathIssue("apps/api/.env", existing)).toBeUndefined();
    expect(newPathIssue("apps/web/.env", existing)).toMatch(/already/);
    expect(newPathIssue("apps/web", existing)).toMatch(/folder/);
    expect(newPathIssue(".env/nested", existing)).toMatch(/is a file/);
    expect(newPathIssue("../.env", existing)).toMatch(/relative path/);
  });
});
