// @effect-diagnostics nodeBuiltinImport:off - Exercise the beta installation layout on a temporary filesystem.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, expect, it } from "vite-plus/test";
import { findMacBeta, nextMacBetaVersion } from "./rebuild-mac-beta.ts";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

it("reuses the installed beta and its original profile even when stored under different revisions", () => {
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mac-beta-")));
  roots.push(root);
  const appPath = NodePath.join(root, "first", "run", "Launchpad (Alpha).app");
  const profile = NodePath.join(root, "second", "run", "state");
  NodeFS.mkdirSync(appPath, { recursive: true });
  NodeFS.mkdirSync(profile, { recursive: true });
  expect(findMacBeta(root)).toEqual({ appPath, profile });
  NodeFS.mkdirSync(NodePath.join(root, "third", "run", "state"), { recursive: true });
  expect(() => findMacBeta(root)).toThrow("found 2");
});

it("increments the installed beta number and rejects a stable installation", () => {
  expect(nextMacBetaVersion("0.1.9-beta.30", "0.1.9")).toBe("0.1.9-beta.31");
  expect(nextMacBetaVersion("0.1.9-beta.30", "0.2.0")).toBe("0.2.0-beta.1");
  expect(() => nextMacBetaVersion("0.1.9", "0.1.9")).toThrow("Expected a beta");
});
