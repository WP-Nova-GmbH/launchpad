// @effect-diagnostics nodeBuiltinImport:off - Isolated installation fixtures.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import { afterEach, expect, it } from "vite-plus/test";
import { installMacBeta } from "./mac-beta-install.ts";

const ready = "[09:50:31.119] INFO (#162): backend ready\n  component: desktop-window\n";
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => NodeFSP.rm(root, { force: true, recursive: true })),
  );
});

async function fixture() {
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "mac-beta-install-")),
  );
  roots.push(root);
  const appPath = NodePath.join(root, "Launchpad (Alpha).app");
  const stage = NodePath.join(root, "stage");
  const candidate = NodePath.join(stage, NodePath.basename(appPath));
  const profile = NodePath.join(root, "beta profile");
  await Promise.all(
    [appPath, candidate, profile].map((path) => NodeFSP.mkdir(path, { recursive: true })),
  );
  await NodeFSP.writeFile(NodePath.join(appPath, "version"), "original");
  await NodeFSP.writeFile(NodePath.join(candidate, "version"), "new");
  const input = { appPath, candidate, profile, stage };
  const recovery = NodePath.join(root, `.${NodePath.basename(appPath)}.rollback`);
  const launches: string[] = [];
  const stdoutPaths: string[] = [];
  const desktop = { running: true, allowQuit: true, candidateLog: ready, candidateRunning: true };
  function run(command: string, args: string[]) {
    if (command === "/usr/bin/osascript") {
      // Exercise the JXA bundle match with a second installed copy of the same app.
      const apps = [
        NodePath.join(root, "other", NodePath.basename(appPath)),
        ...(desktop.running ? [appPath] : []),
      ];
      const runningApplications = {
        count: apps.length,
        objectAtIndex: (i: number) => ({
          bundleURL: { isNil: () => false, URLByResolvingSymlinksInPath: { path: apps[i] } },
          get terminate() {
            expect(apps[i]).toBe(appPath);
            if (desktop.allowQuit) desktop.running = false;
            return desktop.allowQuit;
          },
        }),
      };
      return String(
        NodeVM.runInNewContext(`${args[3]}\nrun(argv)`, {
          ObjC: { import() {}, unwrap: (value: string) => value },
          $: { NSWorkspace: { sharedWorkspace: { runningApplications } } },
          argv: args.slice(4),
        }),
      );
    }
    expect(command).toBe("/usr/bin/open");
    const stdout = args[4]!;
    expect(args).toEqual([
      "-n",
      "--env",
      `T3CODE_HOME=${profile}`,
      "--stdout",
      stdout,
      "--stderr",
      NodePath.join(NodePath.dirname(stdout), "stderr.log"),
      appPath,
    ]);
    expect(NodeFS.readFileSync(stdout, "utf8")).toBe("");
    stdoutPaths.push(stdout);
    const version = NodeFS.readFileSync(NodePath.join(appPath, "version"), "utf8");
    launches.push(version);
    desktop.running = version === "original" || desktop.candidateRunning;
    NodeFS.writeFileSync(stdout, version === "original" ? ready : desktop.candidateLog);
    return "";
  }
  const install = () => installMacBeta(input, run, () => Promise.resolve());
  return { input, recovery, desktop, launches, stdoutPaths, install };
}

it("reopens the replacement with the beta profile and releases the backup after readiness", async () => {
  const { install, input, recovery, launches } = await fixture();
  await install();
  expect(launches).toEqual(["new"]);
  expect(await NodeFSP.readFile(NodePath.join(input.appPath, "version"), "utf8")).toBe("new");
  await expect(NodeFSP.stat(recovery)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each([
  ["[09:50:31.119] ERROR (#162): backend ready timed out\n", true],
  [ready, false],
] as const)(
  "restores the original when the replacement lacks live readiness (%j, %s)",
  async (log, running) => {
    const { install, input, recovery, desktop, launches, stdoutPaths } = await fixture();
    desktop.candidateLog = log;
    desktop.candidateRunning = running;
    await expect(install()).rejects.toThrow("previous beta was restored and reached backend ready");
    expect(launches).toEqual(["new", "original"]);
    expect(new Set(stdoutPaths).size).toBe(2);
    expect(await NodeFSP.readFile(NodePath.join(input.appPath, "version"), "utf8")).toBe(
      "original",
    );
    await expect(NodeFSP.stat(recovery)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("leaves a refused quit and an existing recovery directory untouched", async () => {
  const { install, input, recovery, desktop, launches } = await fixture();
  desktop.allowQuit = false;
  await expect(install()).rejects.toThrow("refused to quit");
  await NodeFSP.mkdir(recovery);
  await NodeFSP.writeFile(NodePath.join(recovery, "keep"), "previous install");
  desktop.allowQuit = true;
  await expect(install()).rejects.toThrow("recovery is pending");
  expect(await NodeFSP.readFile(NodePath.join(recovery, "keep"), "utf8")).toBe("previous install");
  expect(await NodeFSP.readFile(NodePath.join(input.appPath, "version"), "utf8")).toBe("original");
  expect(launches).toEqual([]);
  expect(desktop.running).toBe(true);
});

it("keeps the previous bundle outside disposable staging when rollback cannot move the candidate", async () => {
  const { install, input, recovery, desktop, launches } = await fixture();
  desktop.candidateLog = "";
  const occupied = NodePath.join(input.stage, "failed-candidate.app");
  await NodeFSP.mkdir(occupied);
  await NodeFSP.writeFile(NodePath.join(occupied, "keep"), "");
  await expect(install()).rejects.toThrow("Rollback failed");
  await NodeFSP.rm(input.stage, { recursive: true });
  expect(
    await NodeFSP.readFile(
      NodePath.join(recovery, NodePath.basename(input.appPath), "version"),
      "utf8",
    ),
  ).toBe("original");
  expect(launches).toEqual(["new"]);
});
