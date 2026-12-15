import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { it, onTestFinished } from "vite-plus/test";

const checker = NodeURL.fileURLToPath(new URL("./check-code-length.mjs", import.meta.url));

function fixture() {
  const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "launchpad-code-length-"));
  onTestFinished(() => NodeFS.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    NodeChildProcess.execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      encoding: "utf8",
    });
  git("init", "--quiet");
  return {
    cwd,
    write(path, source) {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(cwd, path)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(cwd, path), source);
    },
    commit() {
      git("add", ".");
      git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "--quiet",
        "-m",
        "baseline",
      );
      return git("rev-parse", "HEAD").trim();
    },
    git,
    check(base) {
      const { status, stdout, stderr, error } = NodeChildProcess.spawnSync(
        process.execPath,
        [checker, base],
        {
          cwd,
          encoding: "utf8",
        },
      );
      if (error) throw error;
      return { status, output: stdout + stderr };
    },
  };
}

const body = (lines) => "  step();\n".repeat(lines);
const statements = (lines) => "step();\n".repeat(lines);

it("grandfathers existing code across edits, renames and deletions", () => {
  const repo = fixture();
  const original = `export function processItem(item: string) {\n${body(90)}}\n${statements(580)}`;
  repo.write("existing.ts", original);
  repo.write("rename-me.js", statements(640));
  repo.write("removed.ts", original);
  const base = repo.commit();
  repo.write(
    "existing.ts",
    original
      .replace("item: string", "item: string, count = 1")
      .replace("step();", "work(item, count);"),
  );
  repo.git("mv", "rename-me.js", "renamed.js");
  NodeFS.rmSync(NodePath.join(repo.cwd, "removed.ts"));
  const result = repo.check(base);
  NodeAssert.equal(result.status, 0, result.output);
});

it("accepts files and functions at the limits and skips generated and ignored files", () => {
  const repo = fixture();
  repo.write(".gitignore", "scratch/\n");
  const base = repo.commit();
  repo.write("exactly600.ts", statements(600));
  repo.write("exactly80.mjs", `export function run() {\n${body(78)}}\n`);
  repo.write("src/routeTree.gen.ts", statements(650));
  repo.write("scratch/ignored.js", statements(700));
  repo.write(
    "suite.test.ts",
    `describe("suite", () => {\n${'  it("case", () => run());\n'.repeat(90)}});\n`,
  );
  repo.write(
    "effect-suite.test.ts",
    `it.layer(layer)("suite", (it) => {\n${'  it.effect("case", () => run());\n'.repeat(90)}});\n`,
  );
  const result = repo.check(base);
  NodeAssert.equal(result.status, 0, result.output);
});

it("checks new files, new methods and nested callbacks even inside existing files", () => {
  const repo = fixture();
  repo.write("existing.ts", "export class Worker {\n  visit() {}\n}\n");
  repo.write("nested.js", "export function walk() {\n  visit();\n}\n");
  const base = repo.commit();
  repo.write(
    "existing.ts",
    `export class Worker {\n  visit() {}\n  process() {\n${body(79)}  }\n}\n`,
  );
  repo.write(
    "nested.js",
    `export function walk() {\n  each(() => {\n${body(79)}  });\n  visit();\n}\n`,
  );
  repo.write("individual.test.ts", `it("does work", () => {\n${body(79)}});\n`);
  repo.write("new file.mts", statements(601));
  const result = repo.check(base);
  NodeAssert.equal(result.status, 1, result.output);
  NodeAssert.match(result.output, /existing\.ts:3:.*\b81 lines\b/);
  NodeAssert.match(result.output, /nested\.js:2:.*\b81 lines\b/);
  NodeAssert.match(result.output, /individual\.test\.ts:1:.*\b81 lines\b/);
  NodeAssert.match(result.output, /new file\.mts:1:.*\b601 lines\b/);
});

it("fails when Git cannot resolve the requested baseline", () => {
  const repo = fixture();
  repo.commit();
  const result = repo.check("no-such-baseline");
  NodeAssert.notEqual(result.status, 0, result.output);
});

it("counts growth in files and methods introduced after adoption", () => {
  const repo = fixture();
  repo.write("worker.ts", "export class Worker {\n}\n");
  const base = repo.commit();
  repo.write("new.ts", statements(10));
  repo.write("worker.ts", "export class Worker {\n  run() {\n    step();\n  }\n}\n");
  repo.commit();
  const underLimit = repo.check(base);
  NodeAssert.equal(underLimit.status, 0, underLimit.output);
  repo.write("new.ts", statements(601));
  repo.write("worker.ts", `export class Worker {\n  run() {\n${body(79)}  }\n}\n`);
  const result = repo.check(base);
  NodeAssert.equal(result.status, 1, result.output);
  NodeAssert.match(result.output, /new\.ts:1:.*\b601 lines\b/);
  NodeAssert.match(result.output, /worker\.ts:2:.*\b81 lines\b/);
});

it("same-named methods in different scopes do not share an exemption", () => {
  const repo = fixture();
  const scoped = (owner) =>
    `export function ${owner}() {\n  class Worker {\n    run() {\n${body(79)}    }\n  }\n  return Worker;\n}\n`;
  repo.write("workers.js", scoped("original"));
  const base = repo.commit();
  repo.write("workers.js", scoped("original") + scoped("additional"));
  const result = repo.check(base);
  NodeAssert.equal(result.status, 1, result.output);
  NodeAssert.match(result.output, /workers\.js:89:.*\b81 lines\b/);
  NodeAssert.doesNotMatch(result.output, /workers\.js:3:/);
});

it("keeps a legacy callback exemption when its parameter is renamed", () => {
  const repo = fixture();
  const callback = (arg) => `items.forEach((${arg}) => {\n${body(88)}});\n`;
  repo.write("callbacks.ts", callback("entry"));
  const base = repo.commit();
  repo.write("callbacks.ts", callback("item") + callback("other").replaceAll("step();", "work();"));
  const result = repo.check(base);
  NodeAssert.equal(result.status, 1, result.output);
  NodeAssert.match(result.output, /callbacks\.ts:91:.*\b90 lines\b/);
  NodeAssert.doesNotMatch(result.output, /callbacks\.ts:1:/);
});
