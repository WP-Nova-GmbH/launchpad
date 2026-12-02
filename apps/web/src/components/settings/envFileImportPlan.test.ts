import { describe, expect, it } from "vite-plus/test";
import {
  importChanges,
  importFilesMutation,
  planImport,
  setImportKeyKind,
} from "./envFileImportPlan";

const saved = [
  {
    path: "apps/api/.env",
    entries: [
      { kind: "variable", name: "PORT", value: "4000" },
      { kind: "secret", name: "DATABASE_URL" },
      { kind: "secret", name: "ONLY_IN_ORG" },
    ],
  },
] as const;

describe("importing env files from a checkout", () => {
  it("merges local keys into a saved file and keeps saved keys it lacks", () => {
    const files = planImport(
      [
        {
          path: "apps/api/.env",
          contents: "PORT=4100\nDATABASE_URL=postgres://u:p@db/app\nSENTRY_AUTH_TOKEN=sntrys_abc",
        },
      ],
      saved,
    );
    expect(files[0]).toMatchObject({
      existing: true,
      kept: 1,
      keys: [
        { name: "PORT", kind: "variable", change: "updated" },
        // Saved secret values are hidden, so a local value always replaces it.
        { name: "DATABASE_URL", kind: "secret", change: "replaced" },
        { name: "SENTRY_AUTH_TOKEN", kind: "secret", change: "new" },
      ],
    });
    expect(importFilesMutation(files, new Set(["apps/api/.env"]), saved)).toEqual({
      kind: "importFiles",
      files: [
        {
          path: "apps/api/.env",
          replace: true,
          entries: [
            { kind: "variable", name: "PORT", value: "4100" },
            { kind: "secret", name: "DATABASE_URL", value: "postgres://u:p@db/app" },
            { kind: "keepSecret", name: "ONLY_IN_ORG" },
            { kind: "secret", name: "SENTRY_AUTH_TOKEN", value: "sntrys_abc" },
          ],
        },
      ],
    });
  });

  it("keeps saved kinds, never blanks a saved value, and lets only new keys switch kind", () => {
    const files = planImport(
      [{ path: "apps/api/.env", contents: "DATABASE_URL=\nPORT=\nAPI_TOKEN=\nMODE=dev" }],
      saved,
    );
    expect(files[0]!.keys).toEqual([
      { name: "DATABASE_URL", value: "", kind: "secret", change: "unchanged" },
      // An empty local value is a placeholder, not a new value.
      { name: "PORT", value: "", kind: "variable", change: "unchanged" },
      // An empty value cannot be a secret, whatever its name suggests.
      { name: "API_TOKEN", value: "", kind: "variable", change: "new" },
      { name: "MODE", value: "dev", kind: "variable", change: "new" },
    ]);
    const switched = setImportKeyKind(
      setImportKeyKind(files, "apps/api/.env", "MODE", "secret"),
      "apps/api/.env",
      "PORT",
      "secret",
    );
    expect(switched[0]!.keys.map(({ kind }) => kind)).toEqual([
      "secret",
      "variable",
      "variable",
      "secret",
    ]);
    expect(importFilesMutation(switched, new Set(["apps/api/.env"]), saved)?.files[0]).toEqual({
      path: "apps/api/.env",
      replace: true,
      entries: [
        { kind: "variable", name: "PORT", value: "4000" },
        { kind: "keepSecret", name: "DATABASE_URL" },
        { kind: "keepSecret", name: "ONLY_IN_ORG" },
        { kind: "variable", name: "API_TOKEN", value: "" },
        { kind: "secret", name: "MODE", value: "dev" },
      ],
    });
  });

  it("adds new files, reports unusable or empty ones, and imports only chosen files that change", () => {
    const files = planImport(
      [
        { path: "apps/web/.env.local", contents: "NEXT_PUBLIC_URL=https://example.test" },
        { path: "apps/bad/.env", contents: "not an assignment" },
        { path: "apps/empty/.env", contents: "# filled in later\n" },
        { path: "apps/api/.env", contents: "PORT=4000" },
      ],
      saved,
    );
    expect(files[0]).toMatchObject({ existing: false, kept: 0 });
    expect(files[1]!.issue).toMatch(/Line 1/);
    expect(files[2]!.issue).toBe("Has no keys to import.");
    expect(files.map(importChanges)).toEqual([true, false, false, false]);
    expect(
      importFilesMutation(
        files,
        new Set(["apps/web/.env.local", "apps/bad/.env", "apps/empty/.env", "apps/api/.env"]),
        saved,
      ),
    ).toEqual({
      kind: "importFiles",
      files: [
        {
          path: "apps/web/.env.local",
          replace: false,
          entries: [{ kind: "variable", name: "NEXT_PUBLIC_URL", value: "https://example.test" }],
        },
      ],
    });
    expect(importFilesMutation(files, new Set(), saved)).toBeUndefined();
  });
});
