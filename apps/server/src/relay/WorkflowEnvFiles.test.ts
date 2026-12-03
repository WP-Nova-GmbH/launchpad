// @effect-diagnostics nodeBuiltinImport:off - Real git and dotenv parsing against a temp checkout.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { RelayWorkflowVmEnvFiles } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/unstable/process";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { writeWorkflowEnvFiles } from "./WorkflowEnvFiles.ts";

// Keep the developer's global Git config, such as a global excludes file, out of the checks.
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd: string, ...args: string[]) => {
  const result = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
};
const testLayer = Layer.merge(
  NodeServices.layer,
  Layer.mock(GitVcsDriver)({
    execute: (input) =>
      Effect.sync(() => {
        const result = NodeChildProcess.spawnSync("git", input.args, {
          cwd: input.cwd,
          encoding: "utf8",
          env: gitEnv,
        });
        return {
          exitCode: ChildProcessSpawner.ExitCode(result.status ?? 1),
          stdout: result.stdout,
          stderr: result.stderr,
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      }),
  }),
);

const makeCheckout = Effect.acquireRelease(
  Effect.sync(() => {
    const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-env-")));
    const checkout = NodePath.join(root, "checkout");
    NodeFS.mkdirSync(checkout);
    git(checkout, "init", "--quiet");
    NodeFS.writeFileSync(NodePath.join(checkout, "README.md"), "hello\n");
    return { root, checkout };
  }),
  ({ root }) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
);
const commitAll = (checkout: string) => {
  git(checkout, "add", "--all");
  git(checkout, "-c", "user.name=T3", "-c", "user.email=t3@example.com", "commit", "-qm", "base");
};
const untracked = (checkout: string) =>
  git(checkout, "ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean);

const webEntries: RelayWorkflowVmEnvFiles["files"][number]["entries"] = [
  { kind: "variable", name: "PORT", value: "4000" },
  { kind: "variable", name: "GREETING", value: "it's # not a comment" },
  { kind: "secret", name: "DATABASE_URL", value: "postgres://user:pass@db/app?ssl=1" },
  { kind: "secret", name: "PRIVATE_KEY", value: "-----BEGIN-----\nline two\n-----END-----" },
];
const oddPath = "odd/!#[a]*? .env ";

it.layer(testLayer, { excludeTestServices: true })("workflow env files", (it) => {
  it.effect("writes private env files that dotenv reads back and git ignores", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { checkout } = yield* makeCheckout;
        commitAll(checkout);
        // An unescaped pattern for the odd path would also match this untracked file.
        const decoy = "odd/!#axy .env";
        NodeFS.mkdirSync(NodePath.join(checkout, "odd"));
        NodeFS.writeFileSync(NodePath.join(checkout, decoy), "VISIBLE=1\n");
        NodeFS.mkdirSync(NodePath.join(checkout, "apps/web"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(checkout, "apps/web/.env"), "STALE=1\n", {
          mode: 0o644,
        });
        const excludePath = NodePath.join(checkout, ".git/info/exclude");
        const excludeBefore = NodeFS.existsSync(excludePath)
          ? NodeFS.readFileSync(excludePath, "utf8")
          : "";
        const files = [
          { path: "apps/web/.env", entries: webEntries },
          { path: oddPath, entries: [{ kind: "variable" as const, name: "ODD", value: "yes" }] },
        ];

        const result = yield* writeWorkflowEnvFiles(checkout, files);

        expect(result).toEqual({ written: ["apps/web/.env", oddPath], kept: [] });
        const web = NodeFS.readFileSync(NodePath.join(checkout, "apps/web/.env"), "utf8");
        expect(NodeUtil.parseEnv(web)).toEqual(
          Object.fromEntries(webEntries.map(({ name, value }) => [name, value])),
        );
        expect(
          NodeUtil.parseEnv(NodeFS.readFileSync(NodePath.join(checkout, oddPath), "utf8")),
        ).toEqual({ ODD: "yes" });
        for (const path of ["apps/web/.env", oddPath])
          expect(NodeFS.statSync(NodePath.join(checkout, path)).mode & 0o777).toBe(0o600);
        expect(untracked(checkout)).toEqual([decoy]);

        const exclude = NodeFS.readFileSync(excludePath);
        expect(exclude.toString("utf8").startsWith(excludeBefore)).toBe(true);
        yield* writeWorkflowEnvFiles(checkout, files);
        expect(NodeFS.readFileSync(excludePath)).toEqual(exclude);
      }),
    ),
  );

  it.effect("keeps a committed file and skips its env file", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { checkout } = yield* makeCheckout;
        NodeFS.mkdirSync(NodePath.join(checkout, "apps/web"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(checkout, "apps/web/.env"), "COMMITTED=1\n");
        commitAll(checkout);

        const result = yield* writeWorkflowEnvFiles(checkout, [
          { path: "apps/web/.env", entries: webEntries },
          { path: "apps/api/.env", entries: webEntries },
        ]);

        expect(result).toEqual({ written: ["apps/api/.env"], kept: ["apps/web/.env"] });
        expect(NodeFS.readFileSync(NodePath.join(checkout, "apps/web/.env"), "utf8")).toBe(
          "COMMITTED=1\n",
        );
        const exclude = NodeFS.readFileSync(NodePath.join(checkout, ".git/info/exclude"), "utf8");
        expect(exclude).toContain("\n/apps/api/.env\n");
        expect(exclude).not.toContain("/apps/web/.env");
        expect(git(checkout, "status", "--porcelain")).toBe("");
      }),
    ),
  );

  it.effect("keeps a committed file where an env file needs a folder", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { checkout } = yield* makeCheckout;
        NodeFS.writeFileSync(NodePath.join(checkout, "config"), "committed settings\n");
        commitAll(checkout);

        const result = yield* writeWorkflowEnvFiles(checkout, [
          { path: "config/.env", entries: webEntries },
          { path: ".env", entries: webEntries },
        ]);

        expect(result).toEqual({ written: [".env"], kept: ["config/.env"] });
        expect(NodeFS.readFileSync(NodePath.join(checkout, "config"), "utf8")).toBe(
          "committed settings\n",
        );
        const exclude = NodeFS.readFileSync(NodePath.join(checkout, ".git/info/exclude"), "utf8");
        expect(exclude).toContain("\n/.env\n");
        expect(exclude).not.toContain("/config/.env");
        expect(git(checkout, "status", "--porcelain")).toBe("");
      }),
    ),
  );

  it.effect("skips env files behind a symlink or a folder without writing through them", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { root, checkout } = yield* makeCheckout;
        const outside = NodePath.join(root, "outside");
        NodeFS.mkdirSync(outside);
        NodeFS.symlinkSync(outside, NodePath.join(checkout, "apps"));
        NodeFS.mkdirSync(NodePath.join(checkout, "site/.env"), { recursive: true });

        const result = yield* writeWorkflowEnvFiles(checkout, [
          { path: "apps/web/.env", entries: webEntries },
          { path: "site/.env", entries: webEntries },
          { path: ".env", entries: webEntries },
        ]);

        expect(result).toEqual({ written: [".env"], kept: ["apps/web/.env", "site/.env"] });
        expect(NodeFS.readdirSync(outside)).toEqual([]);
        expect(NodeFS.statSync(NodePath.join(checkout, "site/.env")).isDirectory()).toBe(true);
        const exclude = NodeFS.readFileSync(NodePath.join(checkout, ".git/info/exclude"), "utf8");
        expect(exclude).not.toContain("/apps/web/.env");
        expect(exclude).not.toContain("/site/.env");
      }),
    ),
  );
});
