import {
  RelayOrganizationId,
  RelayRepositoryId,
  type RelayRepositoryEnvFiles,
  type RelayUpdateRepositoryEnvFiles,
} from "@t3tools/contracts/relay";
import { it } from "@effect/vitest";
import type { ManagedRelayTenancy } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import { act, type ComponentProps, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, vi } from "vite-plus/test";
import { EnvFilesButton } from "./EnvFilesSettings";

const fixture = vi.hoisted(() => ({
  accountId: "user-a",
  // The account a Clerk token resolves to when it differs from the signed-in user.
  tokenAccountId: null as string | null,
  fetch: vi.fn<(request: Request) => Promise<Response>>(),
  pending: [] as Promise<unknown>[],
  enqueue: (_effect: Effect.Effect<void>) => {},
  // Projects with a checkout of the repository, on this machine or elsewhere.
  checkouts: [{ environmentId: "environment-local", cwd: "/work/repo" }],
}));
// This machine runs the primary backend and a WSL one; "environment-remote" is another machine.
vi.mock("../../state/environments", () => {
  const local = new Set(["environment-local", "environment-wsl"]);
  return { useLocalEnvironmentIds: () => local };
});
vi.mock("../../state/entities", () => ({
  useProjects: () =>
    fixture.checkouts.map(({ environmentId, cwd }) => ({
      environmentId,
      workspaceRoot: cwd,
      repositoryIdentity: { canonicalKey: "github.com/acme/repo" },
    })),
}));
// What the checkout scan finds in each folder on this machine.
vi.mock("~/state/projects", async () => {
  const { Atom, AsyncResult } = await import("effect/unstable/reactivity");
  const scan = (files: ReadonlyArray<{ path: string; contents: string }>) =>
    Atom.make(AsyncResult.success({ files, truncated: false }));
  const scans = new Map([
    [
      "/work/repo",
      scan([
        { path: "apps/api/.env", contents: "PORT=4100\nSENTRY_ENVIRONMENT=staging\n" },
        { path: "apps/worker/.env", contents: "QUEUE=jobs\n" },
      ]),
    ],
    ["/work/repo-feature", scan([{ path: "apps/feature/.env", contents: "FLAG=on\n" }])],
    ["/home/dev/repo", scan([{ path: "apps/wsl/.env", contents: "IN_WSL=1\n" }])],
  ]);
  return {
    projectEnvironment: {
      findEnvFiles: ({ input }: { input: { cwd: string } }) => scans.get(input.cwd)!,
    },
  };
});
vi.mock("../ui/select", () => ({
  Select: ({
    value,
    onValueChange,
    children,
  }: {
    value: string;
    onValueChange: (value: string) => void;
    children: ReactNode;
  }) => (
    <select
      aria-label="Checkout"
      value={value}
      onChange={(event) => onValueChange(event.currentTarget.value)}
    >
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectPopup: ({ children }: { children: ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: ReactNode }) => (
    <option value={value}>{children}</option>
  ),
}));
vi.mock("../ui/checkbox", () => ({
  Checkbox: ({
    checked,
    onCheckedChange,
    ...props
  }: ComponentProps<"input"> & { onCheckedChange: (checked: boolean) => void }) => (
    <input
      type="checkbox"
      checked={checked}
      onChange={(event) => onCheckedChange(event.currentTarget.checked)}
      {...props}
    />
  ),
}));
vi.mock("@clerk/react", () => {
  const getToken = async () => fixture.tokenAccountId ?? fixture.accountId;
  return { useAuth: () => ({ userId: fixture.accountId, getToken }) };
});
vi.mock("../../cloud/publicConfig", () => ({
  resolveRelayClerkTokenOptions: () => ({ template: "fixture" }),
}));
vi.mock("../../lib/runtime", async () => {
  const { ManagedRelayTenancy } = await import("@t3tools/client-runtime/relay");
  const { remoteHttpClientLayer } = await import("@t3tools/client-runtime/rpc");
  const Effect = await import("effect/Effect");
  const Layer = await import("effect/Layer");
  const Cause = await import("effect/Cause");
  const Exit = await import("effect/Exit");
  const client = ManagedRelayTenancy.layer({ relayUrl: "https://relay.example.test" }).pipe(
    Layer.provide(remoteHttpClientLayer((input, init) => fixture.fetch(new Request(input, init)))),
  );
  return {
    runtime: {
      runPromise: (
        effect: Effect.Effect<unknown, Error, ManagedRelayTenancy.ManagedRelayTenancyClient>,
      ) => {
        const pending = new Promise((resolve, reject) =>
          fixture.enqueue(
            effect.pipe(
              Effect.provide(client),
              Effect.exit,
              Effect.flatMap((exit) =>
                Effect.sync(() => {
                  if (Exit.isSuccess(exit)) resolve(exit.value);
                  else reject(Cause.squash(exit.cause));
                }),
              ),
            ),
          ),
        );
        fixture.pending.push(pending);
        return pending;
      },
    },
  };
});
vi.mock("../ui/sheet", () => ({
  Sheet: ({
    children,
    open,
    onOpenChange,
  }: {
    children: ReactNode;
    open: boolean;
    onOpenChange: (open: boolean) => void;
  }) =>
    open ? (
      <section>
        {children}
        <button onClick={() => onOpenChange(false)}>Close</button>
      </section>
    ) : null,
  SheetPopup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SheetHeader: ({ children }: { children: ReactNode }) => <header>{children}</header>,
  SheetTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  SheetDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
}));
vi.mock("../ui/button", () => ({
  Button: ({ children, ...props }: ComponentProps<"button">) => (
    <button {...props}>{children}</button>
  ),
}));
vi.mock("../ui/input", () => ({
  Input: ({
    nativeInput: _nativeInput,
    ...props
  }: ComponentProps<"input"> & { nativeInput?: boolean }) => <input {...props} />,
}));
vi.mock("../ui/textarea", () => ({
  Textarea: (props: ComponentProps<"textarea">) => <textarea {...props} />,
}));
vi.mock("../ui/switch", () => ({
  Switch: ({
    checked,
    onCheckedChange,
    size: _size,
    ...props
  }: ComponentProps<"button"> & {
    checked: boolean;
    onCheckedChange: (checked: boolean) => void;
    size?: string;
  }) => (
    <button
      role="switch"
      aria-checked={checked}
      {...props}
      onClick={() => onCheckedChange(!checked)}
    />
  ),
}));
// The Pierre tree is a web component; a plain list is enough to choose a file here.
vi.mock("./EnvFileTree", () => ({
  EnvFileTree: ({
    paths,
    onSelect,
  }: {
    paths: ReadonlyArray<string>;
    onSelect: (path: string) => void;
  }) => (
    <ul>
      {paths.map((path) => (
        <li key={path}>
          <button onClick={() => onSelect(path)}>{path}</button>
        </li>
      ))}
    </ul>
  ),
}));

const organizationId = RelayOrganizationId.make("org");
const repositoryId = RelayRepositoryId.make("repo");
const initial: RelayRepositoryEnvFiles = {
  organizationId,
  repositoryId,
  revision: 1,
  files: [
    {
      path: "apps/api/.env",
      entries: [
        { kind: "variable", name: "PORT", value: "4000" },
        { kind: "secret", name: "DATABASE_URL" },
      ],
    },
    { path: "apps/web/.env.local", entries: [{ kind: "variable", name: "MODE", value: "dev" }] },
  ],
};

let renderer: ReactTestRenderer;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.tokenAccountId = null;
  fixture.checkouts = [{ environmentId: "environment-local", cwd: "/work/repo" }];
  fixture.fetch.mockReset();
  fixture.pending = [];
});
afterEach(async () => {
  await act(() => renderer?.unmount());
  vi.unstubAllGlobals();
});

function mockRelay(
  onRead: () => RelayRepositoryEnvFiles,
  onWrite: (update: RelayUpdateRepositoryEnvFiles) => Promise<Response> = async (update) =>
    Response.json(afterWrite(update)),
) {
  fixture.fetch.mockImplementation(async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/organization")
      return Response.json({
        organization: { organizationId, name: "Org", createdAt: "2026" },
        userId: request.headers.get("authorization")?.replace("Bearer ", ""),
        role: "admin",
        joinedAt: "2026",
      });
    if (path !== "/v1/repositories/repo/env-files") throw new Error("Unexpected relay request");
    if (request.method === "GET") return Response.json(onRead());
    if (request.method !== "PATCH") throw new Error("Unexpected env files method");
    return onWrite(await request.json());
  });
}

/** What the relay would answer after a successful write, without secret values. */
function afterWrite(
  { expectedRevision, mutation }: RelayUpdateRepositoryEnvFiles,
  before: RelayRepositoryEnvFiles = initial,
) {
  const written =
    mutation.kind === "importFiles"
      ? mutation.files
      : mutation.kind === "saveFile"
        ? [{ path: mutation.path, entries: mutation.entries }]
        : [];
  const removed = new Set(
    mutation.kind === "deleteFile" ? [mutation.path] : written.map(({ path }) => path),
  );
  const files = before.files.filter((file) => !removed.has(file.path));
  for (const file of written)
    files.push({
      path: file.path,
      entries: file.entries.map((entry) =>
        entry.kind === "variable"
          ? { kind: "variable" as const, name: entry.name, value: entry.value }
          : { kind: "secret" as const, name: entry.name },
      ),
    });
  return {
    ...before,
    revision: expectedRevision + 1,
    files: files.sort((a, b) => a.path.localeCompare(b.path)),
  };
}

function mockConcurrentRelay() {
  let stored = initial;
  const updates: RelayUpdateRepositoryEnvFiles[] = [];
  mockRelay(
    () => stored,
    async (update) => {
      updates.push(update);
      if (update.expectedRevision !== stored.revision)
        return Response.json(
          {
            _tag: "RelayTenancyConflictError",
            code: "tenancy_conflict",
            reason: "env_files_changed",
            traceId: "trace",
          },
          { status: 409 },
        );
      stored = afterWrite(update, stored);
      return Response.json(stored);
    },
  );
  return {
    updates,
    change(files = stored.files) {
      stored = { ...stored, files, revision: stored.revision + 1 };
    },
  };
}

const hosts = (type: string, label: string) =>
  renderer.root.findAll(
    (node) =>
      node.type === type && (node.props["aria-label"] === label || visibleText(node) === label),
  );
const button = (label: string) => hosts("button", label)[0]!;
const control = (label: string) =>
  hosts("input", label)[0] ?? hosts("textarea", label)[0] ?? field(label);
const field = (name: string) => {
  const label = renderer.root.findAllByType("label").find((item) => visibleText(item) === name)!;
  return renderer.root.find(
    (node) =>
      (node.type === "input" || node.type === "textarea") && node.props.id === label.props.htmlFor,
  );
};
const visibleText = (node: ReactTestInstance): string =>
  node.children
    .map((child) => (typeof child === "string" ? child : visibleText(child)))
    .join(" ")
    .replace(/\s+/gu, " ")
    .trim();
const settle = () =>
  act(async () => {
    await Promise.allSettled(fixture.pending.splice(0));
  });
const click = async (label: string) => {
  await act(async () => {
    button(label).props.onClick({ currentTarget: null });
  });
  await settle();
};
const type = (label: string, value: string) =>
  act(() => {
    control(label).props.onChange({ currentTarget: { value } });
  });
const open = async () => {
  await act(() => {
    renderer = create(
      <EnvFilesButton
        accountId="user-a"
        organizationId={organizationId}
        repositoryId={repositoryId}
        repositoryName="Example"
        canonicalKeys={["github.com/acme/repo"]}
      />,
    );
  });
  await click("Env files");
};
const writes = () =>
  fixture.fetch.mock.calls.filter(([request]) => request.method === "PATCH").length;

function withUi(test: () => Promise<void>) {
  return Effect.gen(function* () {
    const queue = yield* Queue.unbounded<Effect.Effect<void>>();
    fixture.enqueue = (work) => {
      Queue.offerUnsafe(queue, work);
    };
    yield* Effect.forever(Queue.take(queue).pipe(Effect.flatMap(Effect.forkScoped))).pipe(
      Effect.forkScoped,
    );
    yield* Effect.promise(test);
  });
}

describe("env files settings", () => {
  it.effect("imports this machine's env files, merging into saved ones", () =>
    withUi(async () => {
      const write = vi.fn(async (update: RelayUpdateRepositoryEnvFiles) =>
        Response.json(afterWrite(update)),
      );
      mockRelay(() => initial, write);
      await open();
      await click("Import from checkout");
      expect(visibleText(renderer.root)).toContain(
        "Merges into the saved file: 1 updated, 1 new, keeps 1 saved.",
      );
      await click("Import 2 files");
      expect(write).toHaveBeenCalledWith({
        expectedRevision: 1,
        mutation: {
          kind: "importFiles",
          files: [
            {
              path: "apps/api/.env",
              replace: true,
              entries: [
                { kind: "variable", name: "PORT", value: "4100" },
                { kind: "keepSecret", name: "DATABASE_URL" },
                { kind: "variable", name: "SENTRY_ENVIRONMENT", value: "staging" },
              ],
            },
            {
              path: "apps/worker/.env",
              replace: false,
              entries: [{ kind: "variable", name: "QUEUE", value: "jobs" }],
            },
          ],
        },
      });
      expect(visibleText(renderer.root)).toContain("Imported 2 env files.");
    }),
  );

  it.effect("announces a first import and opens the first imported file", () =>
    withUi(async () => {
      const empty = { ...initial, files: [] };
      mockRelay(
        () => empty,
        async (update) => Response.json(afterWrite(update, empty)),
      );
      await open();
      await click("Import from checkout");
      expect(visibleText(renderer.root)).toContain("New env file with 2 keys.");
      await click("Import 2 files");
      expect(visibleText(renderer.root)).toContain("Imported 2 env files.");
      expect(control("Value for PORT").props.value).toBe("4100");
    }),
  );

  it.effect("leaves the import for a file chosen in the tree", () =>
    withUi(async () => {
      mockRelay(() => initial);
      await open();
      await click("Import from checkout");
      expect(hosts("section", "Import from checkout")).toHaveLength(1);
      await click("apps/web/.env.local");
      expect(hosts("section", "Import from checkout")).toHaveLength(0);
      expect(control("Value for MODE").props.value).toBe("dev");
    }),
  );

  it.effect("says to save or discard edits before importing", () =>
    withUi(async () => {
      mockRelay(() => initial);
      await open();
      await type("Value for PORT", "4100");
      await click("Import from checkout");
      expect(visibleText(renderer.root)).toContain("Save or discard your edits before importing.");
      expect(hosts("section", "Import from checkout")).toHaveLength(0);
      expect(control("Value for PORT").props.value).toBe("4100");
      await click("Discard");
      expect(visibleText(renderer.root)).not.toContain("Save or discard your edits");
      await click("Import from checkout");
      expect(hosts("section", "Import from checkout")).toHaveLength(1);
    }),
  );

  it.effect("scans the checkout the user picks when this machine has several", () =>
    withUi(async () => {
      fixture.checkouts = [
        { environmentId: "environment-local", cwd: "/work/repo-feature" },
        { environmentId: "environment-local", cwd: "/work/repo" },
      ];
      mockRelay(() => initial);
      await open();
      await click("Import from checkout");
      // The shorter folder, usually the main checkout, comes first.
      expect(visibleText(renderer.root)).toContain("apps/worker/.env");
      await act(() => {
        hosts("select", "Checkout")[0]!.props.onChange({
          currentTarget: { value: JSON.stringify(["environment-local", "/work/repo-feature"]) },
        });
      });
      expect(visibleText(renderer.root)).toContain("apps/feature/.env");
      expect(visibleText(renderer.root)).not.toContain("apps/worker/.env");
    }),
  );

  it.effect("offers import only when this machine has a checkout", () =>
    withUi(async () => {
      fixture.checkouts = [{ environmentId: "environment-remote", cwd: "/srv/repo" }];
      mockRelay(() => initial);
      await open();
      expect(hosts("button", "Import from checkout")).toHaveLength(0);
    }),
  );

  it.effect("imports from a checkout in this machine's WSL backend", () =>
    withUi(async () => {
      fixture.checkouts = [
        { environmentId: "environment-remote", cwd: "/srv/repo" },
        { environmentId: "environment-wsl", cwd: "/home/dev/repo" },
      ];
      mockRelay(() => initial);
      await open();
      await click("Import from checkout");
      expect(hosts("select", "Checkout")).toHaveLength(0);
      expect(visibleText(renderer.root)).toContain("/home/dev/repo");
      expect(visibleText(renderer.root)).toContain("apps/wsl/.env");
    }),
  );

  it.effect("saves one file and keeps its unchanged secrets by name", () =>
    withUi(async () => {
      const write = vi.fn(async (update: RelayUpdateRepositoryEnvFiles) =>
        Response.json(afterWrite(update)),
      );
      mockRelay(() => initial, write);
      await open();
      await type("Value for PORT", "4100");
      await click("Save file");
      expect(write).toHaveBeenCalledWith({
        expectedRevision: 1,
        mutation: {
          kind: "saveFile",
          path: "apps/api/.env",
          entries: [
            { kind: "variable", name: "PORT", value: "4100" },
            { kind: "keepSecret", name: "DATABASE_URL" },
          ],
        },
      });
      expect(visibleText(renderer.root)).toContain("Saved apps/api/.env.");
    }),
  );

  it.effect("saves a short secret and says run output won't hide it", () =>
    withUi(async () => {
      const write = vi.fn(async (update: RelayUpdateRepositoryEnvFiles) =>
        Response.json(afterWrite(update)),
      );
      mockRelay(() => initial, write);
      await open();
      await click("Replace DATABASE_URL");
      expect(button("Save file").props.disabled).toBe(true);
      await type("Secret value for DATABASE_URL", "pin1");
      expect(visibleText(renderer.root)).toContain(
        "Run output won't hide secrets shorter than 8 characters.",
      );
      await click("Save file");
      expect(write.mock.calls[0]?.[0].mutation).toMatchObject({
        entries: [
          { kind: "variable", name: "PORT", value: "4000" },
          { kind: "secret", name: "DATABASE_URL", value: "pin1" },
        ],
      });
    }),
  );

  it.effect("keeps a pasted multiline secret intact until it is cleared", () =>
    withUi(async () => {
      const write = vi.fn(async (update: RelayUpdateRepositoryEnvFiles) =>
        Response.json(afterWrite(update)),
      );
      mockRelay(() => initial, write);
      await open();
      await click("Replace DATABASE_URL");
      const key = "-----BEGIN KEY-----\r\nsecret-body\r\n-----END KEY-----";
      await act(() =>
        control("Secret value for DATABASE_URL").props.onPaste({
          clipboardData: { getData: () => key },
          preventDefault: () => {},
        }),
      );
      // No editable field remains that could drop the line breaks.
      expect(hosts("input", "Secret value for DATABASE_URL")).toHaveLength(0);
      expect(visibleText(renderer.root)).toContain("Multiline secret pasted");
      await click("Save file");
      expect(write.mock.calls[0]?.[0].mutation).toMatchObject({
        entries: [
          { kind: "variable", name: "PORT", value: "4000" },
          {
            kind: "secret",
            name: "DATABASE_URL",
            value: "-----BEGIN KEY-----\nsecret-body\n-----END KEY-----",
          },
        ],
      });
    }),
  );

  it.effect("keeps line breaks pasted into a plain value", () =>
    withUi(async () => {
      const write = vi.fn(async (update: RelayUpdateRepositoryEnvFiles) =>
        Response.json(afterWrite(update)),
      );
      mockRelay(() => initial, write);
      await open();
      await act(() =>
        control("Value for PORT").props.onPaste({
          clipboardData: { getData: () => "first\r\nsecond" },
          currentTarget: { selectionStart: 4, selectionEnd: 4, value: "4000" },
          preventDefault: () => {},
        }),
      );
      expect(hosts("textarea", "Value for PORT")).toHaveLength(1);
      await click("Save file");
      expect(write.mock.calls[0]?.[0].mutation).toMatchObject({
        entries: [{ kind: "variable", name: "PORT", value: "4000first\nsecond" }, {}],
      });
    }),
  );

  it.effect("creates a file from pasted lines, suggesting secrets", () =>
    withUi(async () => {
      const write = vi.fn(async (update: RelayUpdateRepositoryEnvFiles) =>
        Response.json(afterWrite(update)),
      );
      mockRelay(() => initial, write);
      await open();
      await click("Add env file");
      await type("New file path", "apps/api");
      expect(visibleText(renderer.root)).toContain("apps/api/.env needs this path as a folder.");
      expect(button("Add file").props.disabled).toBe(true);
      await type("New file path", "apps/worker/.dev.vars");
      await click("Add file");
      await click("Paste lines");
      await type("Paste .env lines", "PUBLIC_URL=https://example.test\nAPI_TOKEN=token-value-1");
      await click("Add keys");
      await click("Save file");
      expect(write).toHaveBeenCalledWith({
        expectedRevision: 1,
        mutation: {
          kind: "saveFile",
          path: "apps/worker/.dev.vars",
          entries: [
            { kind: "variable", name: "PUBLIC_URL", value: "https://example.test" },
            { kind: "secret", name: "API_TOKEN", value: "token-value-1" },
          ],
        },
      });
    }),
  );

  it.effect(
    "preserves a concurrently added secret when retrying a variable edit after reload",
    () =>
      withUi(async () => {
        const relay = mockConcurrentRelay();
        await open();
        await type("Value for PORT", "4100");
        relay.change(
          initial.files.map((file) =>
            file.path === "apps/api/.env"
              ? { ...file, entries: [...file.entries, { kind: "secret", name: "NEW_SECRET" }] }
              : file,
          ),
        );
        await click("Save file");
        await click("Reload files");
        await click("Save file");
        expect(relay.updates[1]).toEqual({
          expectedRevision: 2,
          mutation: {
            kind: "saveFile",
            path: "apps/api/.env",
            entries: [
              { kind: "variable", name: "PORT", value: "4100" },
              { kind: "keepSecret", name: "DATABASE_URL" },
              { kind: "keepSecret", name: "NEW_SECRET" },
            ],
          },
        });
      }),
  );

  it.effect("keeps conflicting drafts across switches and checks the next revision again", () =>
    withUi(async () => {
      const relay = mockConcurrentRelay();
      await open();
      await type("Value for PORT", "4100");
      await click("apps/web/.env.local");
      await type("Value for MODE", "prod");
      const change = (port: string) =>
        relay.change([
          {
            path: "apps/api/.env",
            entries: [
              { kind: "variable", name: "PORT", value: port },
              { kind: "secret", name: "DATABASE_URL" },
              { kind: "secret", name: "TOKEN" },
            ],
          },
          {
            path: "apps/web/.env.local",
            entries: [{ kind: "variable", name: "MODE", value: "staging" }],
          },
        ]);
      change("5000");
      await click("Save file");
      await click("Reload files");
      expect(button("Save file").props.disabled).toBe(true);
      await click("apps/api/.env");
      expect(visibleText(renderer.root)).toContain("PORT");
      expect(button("Save file").props.disabled).toBe(true);
      await click("Apply my edits");
      change("6000");
      await click("Save file");
      await click("Reload files");
      expect(button("Save file").props.disabled).toBe(true);
      await click("apps/web/.env.local");
      expect(button("Save file").props.disabled).toBe(true);
      await click("Discard");
      expect(control("Value for MODE").props.value).toBe("staging");
      await click("apps/api/.env");
      await click("Apply my edits");
      await click("Save file");
      expect(relay.updates[2]).toMatchObject({
        expectedRevision: 3,
        mutation: {
          entries: [
            { kind: "variable", name: "PORT", value: "4100" },
            { kind: "keepSecret", name: "DATABASE_URL" },
            { kind: "keepSecret", name: "TOKEN" },
          ],
        },
      });
    }),
  );

  it.effect("keeps the saved secret without discarding independent variable edits", () =>
    withUi(async () => {
      const relay = mockConcurrentRelay();
      await open();
      await click("Replace DATABASE_URL");
      await type("Secret value for DATABASE_URL", "local-secret");
      await type("Value for PORT", "4200");
      relay.change();
      await click("Save file");
      await click("Reload files");
      expect(visibleText(renderer.root)).toContain("DATABASE_URL");
      expect(visibleText(renderer.root)).not.toContain("local-secret");
      expect(button("Save file").props.disabled).toBe(true);
      await click("Use saved values");
      await click("Save file");
      expect(relay.updates[1]).toMatchObject({
        expectedRevision: 2,
        mutation: {
          entries: [
            { kind: "variable", name: "PORT", value: "4200" },
            { kind: "keepSecret", name: "DATABASE_URL" },
          ],
        },
      });
    }),
  );

  it.effect("requires a fresh delete confirmation after reloading the saved file", () =>
    withUi(async () => {
      const relay = mockConcurrentRelay();
      await open();
      await click("Delete file");
      relay.change();
      await click("Delete file");
      await click("Reload files");
      await click("Delete file");
      expect(relay.updates).toHaveLength(1);
      await click("Delete file");
      expect(relay.updates[1]).toEqual({
        expectedRevision: 2,
        mutation: { kind: "deleteFile", path: "apps/api/.env" },
      });
    }),
  );

  it.effect("recreates a deleted file only after reentering the missing secret", () =>
    withUi(async () => {
      const relay = mockConcurrentRelay();
      await open();
      await type("Value for PORT", "4300");
      relay.change(initial.files.slice(1));
      await click("Save file");
      await click("Reload files");
      expect(button("Save file").props.disabled).toBe(true);
      await click("Recreate file");
      expect(button("Save file").props.disabled).toBe(true);
      await type("Secret value for DATABASE_URL", "replacement");
      await click("Save file");
      expect(relay.updates[1]).toEqual({
        expectedRevision: 2,
        mutation: {
          kind: "saveFile",
          path: "apps/api/.env",
          entries: [
            { kind: "variable", name: "PORT", value: "4300" },
            { kind: "secret", name: "DATABASE_URL", value: "replacement" },
          ],
        },
      });
    }),
  );

  it.effect("keeps edits when someone else changed the files first", () =>
    withUi(async () => {
      let revision = 1;
      mockRelay(
        () => ({ ...initial, revision }),
        async () => {
          revision = 2;
          return Response.json(
            {
              _tag: "RelayTenancyConflictError",
              code: "tenancy_conflict",
              reason: "env_files_changed",
              traceId: "trace",
            },
            { status: 409 },
          );
        },
      );
      await open();
      await type("Value for PORT", "4100");
      await click("Save file");
      expect(visibleText(renderer.root)).toContain("Env files changed");
      expect(button("Save file").props.disabled).toBe(true);
      await click("Reload files");
      expect(control("Value for PORT").props.value).toBe("4100");
      expect(button("Save file").props.disabled).toBe(false);
    }),
  );

  it.effect("never saves when the Clerk token belongs to another account", () =>
    withUi(async () => {
      mockRelay(() => initial);
      await open();
      await type("Value for PORT", "4100");
      fixture.tokenAccountId = "user-b";
      await click("Save file");
      expect(writes()).toBe(0);
      expect(visibleText(renderer.root)).toContain(
        "You no longer have access to this repository's env files.",
      );
      expect(hosts("input", "Value for PORT")).toHaveLength(0);
    }),
  );

  it.effect("clears files and edits when repository access is lost", () =>
    withUi(async () => {
      mockRelay(
        () => initial,
        async () =>
          Response.json(
            {
              _tag: "RelayTenancyForbiddenError",
              code: "tenancy_forbidden",
              reason: "no_repository_access",
              traceId: "trace",
            },
            { status: 403 },
          ),
      );
      await open();
      await type("Value for PORT", "4100");
      await click("Save file");
      expect(visibleText(renderer.root)).toContain(
        "You no longer have access to this repository's env files.",
      );
      expect(hosts("input", "Value for PORT")).toHaveLength(0);
      expect(hosts("button", "apps/api/.env")).toHaveLength(0);
    }),
  );

  it.effect("discards unsaved edits when the sheet closes", () =>
    withUi(async () => {
      mockRelay(() => initial);
      await open();
      await type("Value for PORT", "4100");
      await click("Close");
      expect(hosts("input", "Value for PORT")).toHaveLength(0);
      await click("Env files");
      expect(control("Value for PORT").props.value).toBe("4000");
    }),
  );

  it.effect("deletes a file only after confirming and then opens the next one", () =>
    withUi(async () => {
      const write = vi.fn(async (update: RelayUpdateRepositoryEnvFiles) =>
        Response.json(afterWrite(update)),
      );
      mockRelay(() => initial, write);
      await open();
      await click("Delete file");
      expect(writes()).toBe(0);
      expect(visibleText(renderer.root)).toContain("Delete apps/api/.env?");
      await click("Delete file");
      expect(write).toHaveBeenCalledWith({
        expectedRevision: 1,
        mutation: { kind: "deleteFile", path: "apps/api/.env" },
      });
      expect(control("Value for MODE").props.value).toBe("dev");
    }),
  );

  it.effect("needs a new value to turn a saved secret into a variable", () =>
    withUi(async () => {
      const write = vi.fn(async (update: RelayUpdateRepositoryEnvFiles) =>
        Response.json(afterWrite(update)),
      );
      mockRelay(() => initial, write);
      await open();
      await click("Secret DATABASE_URL");
      expect(control("Value for DATABASE_URL").props.value).toBe("");
      await type("Value for DATABASE_URL", "visible-now");
      await click("Save file");
      expect(write.mock.calls[0]?.[0].mutation).toMatchObject({
        entries: [
          { kind: "variable", name: "PORT", value: "4000" },
          { kind: "variable", name: "DATABASE_URL", value: "visible-now" },
        ],
      });
    }),
  );
});
