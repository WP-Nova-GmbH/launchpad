// @effect-diagnostics nodeBuiltinImport:off - This command orchestrates native build and installation tools.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { HostProcessArchitecture, HostProcessPlatform } from "@t3tools/shared/hostProcess";
import desktopPackage from "../apps/desktop/package.json" with { type: "json" };
import { installMacBeta } from "./lib/mac-beta-install.ts";
import { verifyMacBetaBundle } from "./lib/mac-beta-bundle.ts";

const repo = NodePath.resolve(import.meta.dirname, "..");
const appName = `${desktopPackage.productName}.app`;
const relayUrl = "https://relay-beta.samuelhuebner.dev";

export function findMacBeta(betaRoot: string) {
  // Older installs keep the app and its profile under different revisions.
  const runs = NodeFS.readdirSync(betaRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => NodePath.join(betaRoot, entry.name, "run"));
  function existingDirectory(name: string) {
    const matches = runs
      .map((run) => NodePath.join(run, name))
      .filter((path) => NodeFS.statSync(path, { throwIfNoEntry: false })?.isDirectory());
    if (matches.length !== 1) {
      throw new Error(
        `Expected one existing '${name}' under ${betaRoot}, found ${matches.length}.`,
      );
    }
    const selected = matches[0]!;
    if (
      name === appName &&
      NodeFS.realpathSync(selected) !==
        NodePath.join(NodeFS.realpathSync(betaRoot), NodePath.relative(betaRoot, selected))
    ) {
      throw new Error("The beta installation must be an app inside the beta directory.");
    }
    return NodeFS.realpathSync(selected);
  }
  return { appPath: existingDirectory(appName), profile: existingDirectory("state") };
}

export function nextMacBetaVersion(installed: string, base: string) {
  const match = /^(\d+\.\d+\.\d+)-beta\.(\d+)$/u.exec(installed);
  if (!match || !/^\d+\.\d+\.\d+$/u.test(base)) {
    throw new Error(
      `Expected a beta app and a release base version, got ${installed} and ${base}.`,
    );
  }
  return `${base}-beta.${base === match[1] ? Number(match[2]) + 1 : 1}`;
}

function readBetaClerkKey() {
  const { CLERK_PUBLISHABLE_KEY: clerkKey, BETA_HOSTNAME: host } = NodeUtil.parseEnv(
    NodeFS.readFileSync(NodePath.join(repo, ".t3/beta.env"), "utf8"),
  );
  if (host !== new URL(relayUrl).hostname || !clerkKey || !/^pk_(test|live)_/u.test(clerkKey)) {
    throw new Error("Check BETA_HOSTNAME and CLERK_PUBLISHABLE_KEY in the existing .t3/beta.env.");
  }
  return clerkKey;
}

function buildMacBetaArchive(version: string, stage: string, clerkKey: string) {
  const buildEnv = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(HOME|USER|LOGNAME|PATH|TMPDIR|LANG|LC_ALL|RUSTUP_HOME|CARGO_HOME|DEVELOPER_DIR)$/u.test(
        name,
      ),
    ),
  );
  NodeChildProcess.execFileSync(
    process.execPath,
    [
      "scripts/build-desktop-artifact.ts",
      "--platform",
      "mac",
      "--arch",
      "arm64",
      "--target",
      "zip",
      "--build-version",
      version,
      "--output-dir",
      stage,
    ],
    {
      cwd: repo,
      env: {
        ...buildEnv,
        T3CODE_RELAY_URL: relayUrl,
        T3CODE_CLERK_PUBLISHABLE_KEY: clerkKey,
        T3CODE_CLERK_JWT_TEMPLATE: "t3-relay",
      },
      stdio: "inherit",
    },
  );
}

async function rebuild() {
  if (
    HostProcessPlatform.defaultValue() !== "darwin" ||
    HostProcessArchitecture.defaultValue() !== "arm64"
  ) {
    throw new Error("Run beta:mac with native ARM64 Node on the Mac that has the beta installed.");
  }
  const { appPath, profile } = findMacBeta(NodePath.join(repo, ".t3", "beta-desktop"));
  const installed = NodeChildProcess.execFileSync(
    "/usr/libexec/PlistBuddy",
    ["-c", "Print :CFBundleShortVersionString", NodePath.join(appPath, "Contents/Info.plist")],
    { encoding: "utf8" },
  ).trim();
  const version = nextMacBetaVersion(installed, desktopPackage.version);
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const commit = git("rev-parse", "--short=12", "HEAD");
  const dirty = git("status", "--porcelain", "--untracked-files=normal") !== "";
  const source = `${commit}${dirty ? " + local changes" : ""}`;
  const clerkKey = readBetaClerkKey();

  const stage = NodeFS.mkdtempSync(NodePath.join(NodePath.dirname(appPath), ".mac-beta-build-"));
  try {
    process.stdout.write(`Building ${version} from ${source} for ${relayUrl}\n`);
    buildMacBetaArchive(version, stage, clerkKey);
    const archive = NodePath.join(stage, `Launchpad-${version}-arm64.zip`);
    NodeChildProcess.execFileSync("/usr/bin/ditto", ["-x", "-k", archive, stage]);
    const candidate = NodePath.join(stage, appName);
    await verifyMacBetaBundle(candidate, {
      version,
      commit,
      relayUrl,
      clerkKey,
      serverDist: NodePath.join(repo, "apps/server/dist/bin.mjs"),
    });
    if (git("rev-parse", "--short=12", "HEAD") !== commit) {
      throw new Error("HEAD changed during the build. Run beta:mac again.");
    }
    await installMacBeta({ appPath, candidate, profile, stage });
    process.stdout.write(`Opened ${version} · ${source} · ${relayUrl}\n`);
  } finally {
    NodeFS.rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    await rebuild();
  } catch (error) {
    process.stderr.write(
      `Mac beta rebuild failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
