// @effect-diagnostics nodeBuiltinImport:off - Standalone verification of a packaged macOS app.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { extractFile, listPackage, uncache } from "@electron/asar";

interface MacBetaBundleExpectation {
  version: string;
  commit: string;
  relayUrl: string;
  clerkKey: string;
  serverDist?: string;
}

export function verifyMacBetaBundle(appPath: string, options: MacBetaBundleExpectation) {
  const contents = NodePath.join(appPath, "Contents");
  const archive = NodePath.join(contents, "Resources/app.asar");
  uncache(archive);
  verifyArchiveMetadata(archive, options);
  verifyBundledSettings(archive, options);
  verifyAppBundle(appPath, options.version);
}

function verifyArchiveMetadata(archive: string, options: MacBetaBundleExpectation) {
  const metadata: unknown = JSON.parse(extractFile(archive, "package.json").toString("utf8"));
  if (
    !metadata ||
    typeof metadata !== "object" ||
    !("version" in metadata) ||
    metadata.version !== options.version
  ) {
    throw new Error("Packaged beta version differs.");
  }
  // The desktop builder stamps git rev-parse --short=12, which can grow past 12 on a collision.
  if (
    !("t3codeCommitHash" in metadata) ||
    typeof metadata.t3codeCommitHash !== "string" ||
    !/^[0-9a-f]{12,40}$/.test(metadata.t3codeCommitHash) ||
    !options.commit.startsWith(metadata.t3codeCommitHash)
  ) {
    throw new Error("Packaged beta commit differs.");
  }
  if (
    options.serverDist &&
    !extractFile(archive, "apps/server/dist/bin.mjs").equals(
      NodeFS.readFileSync(options.serverDist),
    )
  ) {
    throw new Error("Packaged server differs from the server built from the requested commit.");
  }
}

function verifyBundledSettings(archive: string, options: MacBetaBundleExpectation) {
  if (!options.relayUrl || !options.clerkKey) throw new Error("Missing beta connection settings.");
  const files = listPackage(archive, { isPack: false });
  const relay = ["relay URL", options.relayUrl] as const;
  const clerk = ["Clerk publishable key", options.clerkKey] as const;
  const template = ["Clerk JWT template", "t3-relay"] as const;
  for (const [component, path, settings] of [
    ["renderer", /^\/apps\/server\/dist\/client\/assets\/[^/]+\.js$/, [relay, clerk, template]],
    ["server", /^\/apps\/server\/dist\/[^/]+\.mjs$/, [relay, clerk]],
    ["desktop", /^\/apps\/desktop\/dist-electron\/[^/]+\.cjs$/, [clerk]],
  ] as const) {
    const missing = new Map<string, string>(settings);
    for (const file of files) {
      if (!path.test(file.replaceAll("\\", "/"))) continue;
      const code = extractFile(archive, file.slice(1));
      for (const [name, value] of missing) {
        if (['"', "'", "`"].some((quote) => code.includes(quote + value + quote))) {
          missing.delete(name);
        }
      }
      if (missing.size === 0) break;
    }
    if (missing.size > 0)
      throw new Error(
        `Packaged ${component} is missing the beta ${[...missing.keys()].join(", ")}.`,
      );
  }
}

function verifyAppBundle(appPath: string, version: string) {
  const contents = NodePath.join(appPath, "Contents");
  const plist = NodePath.join(contents, "Info.plist");
  const readPlist = (key: string) =>
    NodeChildProcess.execFileSync("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", plist], {
      encoding: "utf8",
    }).trim();
  if (readPlist("CFBundleIdentifier") !== "com.t3tools.t3code")
    throw new Error("Unexpected beta bundle identifier.");
  if (readPlist("CFBundleShortVersionString") !== version)
    throw new Error("Beta Info.plist version differs.");
  const executable = readPlist("CFBundleExecutable");
  if (executable !== "Launchpad (Alpha)") throw new Error("Unexpected beta bundle executable.");
  const arch = NodeChildProcess.execFileSync(
    "/usr/bin/lipo",
    ["-archs", NodePath.join(contents, "MacOS", executable)],
    {
      encoding: "utf8",
    },
  ).trim();
  if (arch !== "arm64") throw new Error("Expected an arm64 beta app.");
  NodeChildProcess.execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath]);
}
