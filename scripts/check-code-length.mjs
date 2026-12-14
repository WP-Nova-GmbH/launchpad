import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import { checkCodeLength } from "./lib/code-length.mjs";

const git = (...args) =>
  NodeChildProcess.execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

function isSource(path) {
  return (
    /\.[cm]?[jt]sx?$/i.test(path) &&
    !/(?:^|\/)(?:\.repos|node_modules|dist|dist-electron|vendor|_?generated)\//i.test(path) &&
    !/^apps\/mobile\/(?:android|ios)\//.test(path) &&
    !/(?:\.d\.[cm]?ts|\.(?:gen|generated|min|bundle)\.[cm]?[jt]sx?)$/i.test(path)
  );
}

function changedFiles(base) {
  const paths = new Map();
  const fields = git(
    "diff",
    "--name-status",
    "-z",
    "--find-renames",
    "--diff-filter=AMRT",
    base,
    "--",
    ".",
    ":(exclude).repos/**",
  ).split("\0");
  for (let i = 0; i < fields.length - 1;) {
    const status = fields[i++];
    const old = fields[i++];
    const path = status.startsWith("R") ? fields[i++] : old;
    if (isSource(path))
      paths.set(path, status === "A" || status === "T" || !isSource(old) ? null : old);
  }
  for (const path of git("ls-files", "-z", "--others", "--exclude-standard").split("\0")) {
    if (isSource(path)) paths.set(path, null);
  }
  return paths;
}

function fetchBaselineContentsAtOnce(base) {
  git(
    "diff",
    "--numstat",
    "-z",
    "--find-renames",
    "--diff-filter=MR",
    base,
    "--",
    ".",
    ":(exclude).repos/**",
  );
}

function lineMapping(oldBlob, path) {
  const diff = git(
    "--literal-pathspecs",
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--unified=0",
    "--inter-hunk-context=0",
    oldBlob,
    "--",
    path,
  );
  const hunks = Array.from(
    diff.matchAll(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm),
    ([, oldCount, start, count]) => ({
      oldCount: Number(oldCount ?? 1),
      start: Number(start),
      count: Number(count ?? 1),
    }),
  );
  return (line) => {
    let offset = 0;
    for (const hunk of hunks) {
      if (line < hunk.start || (hunk.count === 0 && line === hunk.start)) break;
      if (line < hunk.start + hunk.count) return null;
      offset += hunk.oldCount - hunk.count;
    }
    return line + offset;
  };
}

const base =
  process.argv[2] ??
  NodeFS.readFileSync(new URL("./code-length-baseline.txt", import.meta.url), "utf8").trim();
const revision = git("rev-parse", "--verify", "--end-of-options", base + "^{commit}").trim();
fetchBaselineContentsAtOnce(revision);
for (const [path, old] of changedFiles(revision)) {
  if (!NodeFS.lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
  const source = NodeFS.readFileSync(path, "utf8");
  const oldBlob = old === null ? null : revision + ":" + old;
  let mapping;
  const previous =
    oldBlob === null
      ? null
      : {
          read: () => git("cat-file", "blob", oldBlob),
          mapLine: (line) => (mapping ??= lineMapping(oldBlob, path))(line),
        };
  const problems = checkCodeLength(path, source, previous);
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exitCode = 1;
}
