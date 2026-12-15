// @effect-diagnostics nodeBuiltinImport:off - Standalone macOS installation helper.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

// Other Launchpad releases have the same bundle identifier.
const exactBundle = `
ObjC.import("AppKit");
function run(argv) {
  const apps = $.NSWorkspace.sharedWorkspace.runningApplications;
  let count = 0;
  for (let i = 0; i < apps.count; i++) {
    const app = apps.objectAtIndex(i);
    const url = app.bundleURL;
    if (!url || url.isNil() || ObjC.unwrap(url.URLByResolvingSymlinksInPath.path) !== argv[0]) continue;
    count++;
    if (argv[1] === "quit" && !app.terminate) throw new Error("The app refused to quit.");
  }
  return String(count);
}`;

const ready = /^\[\d{2}:\d{2}:\d{2}\.\d{3}\] INFO \(#\d+\): backend ready\r?$/m;

interface MacBetaInstall {
  appPath: string;
  candidate: string;
  profile: string;
  stage: string;
}

type RunCommand = (command: string, args: string[]) => string;

function betaAppControl(
  app: string,
  parent: string,
  profile: string,
  run: RunCommand,
  pause: () => Promise<unknown>,
) {
  const running = (action: "quit" | "status") => {
    const count = run("/usr/bin/osascript", ["-l", "JavaScript", "-e", exactBundle, app, action]);
    if (!/^\d+$/.test(count)) throw new Error(`Unexpected bundle status for ${app}.`);
    return count !== "0";
  };
  const waitFor = async (check: () => boolean | Promise<boolean>, failure: string) => {
    for (let i = 0; i < 60; i++) {
      if (await check()) return;
      await pause();
    }
    throw new Error(failure);
  };
  const quit = async () => {
    if (running("quit")) {
      await waitFor(() => !running("status"), `Timed out waiting for ${app} to quit.`);
    }
  };
  const launch = async (attempt: "candidate" | "restored") => {
    const logs = await NodeFSP.mkdtemp(NodePath.join(parent, `.beta-${attempt}-`));
    const stdout = NodePath.join(logs, "stdout.log");
    const stderr = NodePath.join(logs, "stderr.log");
    await Promise.all([stdout, stderr].map((path) => NodeFSP.writeFile(path, "", { mode: 0o600 })));
    run("/usr/bin/open", [
      "-n",
      "--env",
      `T3CODE_HOME=${profile}`,
      "--stdout",
      stdout,
      "--stderr",
      stderr,
      app,
    ]);
    await waitFor(
      async () => ready.test(await NodeFSP.readFile(stdout, "utf8")) && running("status"),
      `The ${attempt} app failed to reach backend ready. Logs: ${logs}`,
    );
  };
  return { quit, launch };
}

/** Install the verified, staged bundle into the existing beta slot. */
export async function installMacBeta(
  input: MacBetaInstall,
  run: RunCommand = (command, args) =>
    NodeChildProcess.execFileSync(command, args, { encoding: "utf8", timeout: 15_000 }).trim(),
  pause: () => Promise<unknown> = () => NodeTimersPromises.setTimeout(500),
): Promise<void> {
  const parent = await NodeFSP.realpath(NodePath.dirname(input.appPath));
  const app = NodePath.join(parent, NodePath.basename(input.appPath));
  const recovery = NodePath.join(parent, `.${NodePath.basename(app)}.rollback`);
  const backup = NodePath.join(recovery, NodePath.basename(app));
  const { quit, launch } = betaAppControl(app, parent, input.profile, run, pause);

  // mkdir also excludes concurrent installers and preserves recovery after interruption.
  await NodeFSP.mkdir(recovery, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
    throw new Error(`Installation or recovery is pending. Inspect ${recovery} before retrying.`, {
      cause: error,
    });
  });
  let original = app;
  try {
    if (
      !(await NodeFSP.lstat(app)).isDirectory() ||
      !(await NodeFSP.lstat(input.candidate)).isDirectory()
    ) {
      throw new Error("Both beta app bundles must be directories.");
    }
    await quit();
    let replaced = false;
    try {
      await NodeFSP.rename(app, backup);
      original = backup;
      await NodeFSP.rename(input.candidate, app);
      replaced = true;
      await launch("candidate");
    } catch (installError) {
      try {
        if (replaced) {
          await quit();
          await NodeFSP.rename(app, NodePath.join(input.stage, "failed-candidate.app"));
        }
        if (original === backup) {
          await NodeFSP.rename(backup, app);
          original = app;
        }
        await launch("restored");
      } catch (rollbackError) {
        throw new Error(
          `Install failed (${installError}). Rollback failed (${rollbackError}). Previous bundle: ${original}`,
          { cause: rollbackError },
        );
      }
      throw new Error(
        `Install failed (${installError}). The previous beta was restored and reached backend ready.`,
        { cause: installError },
      );
    }
    await NodeFSP.rm(backup, { recursive: true });
    original = app;
  } finally {
    if (original !== backup) await NodeFSP.rmdir(recovery);
  }
}
