// @effect-diagnostics nodeBuiltinImport:off - Isolated desktop bundle fixture.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { createPackage } from "@electron/asar";
import { expect, it } from "vite-plus/test";
import { verifyMacBetaBundle } from "./mac-beta-bundle.ts";

it("rejects a stale server build and a renderer with another Clerk key", async ({
  onTestFinished,
}) => {
  const tmp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "mac-beta-bundle-"));
  onTestFinished(() => NodeFSP.rm(tmp, { recursive: true, force: true }));
  const source = NodePath.join(tmp, "src");
  const app = NodePath.join(tmp, "Launchpad (Alpha).app");
  const options = {
    version: "0.1.9-beta.31",
    commit: "abcdef1234567890".repeat(2) + "12345678",
    relayUrl: "https://relay.example.test",
    clerkKey: "pk_test_beta",
  };
  const config = [options.relayUrl, options.clerkKey, "t3-relay"];
  const backend = "apps/server/dist/bin.mjs";
  for (const [file, content] of Object.entries({
    "package.json": JSON.stringify({
      version: options.version,
      t3codeCommitHash: options.commit.slice(0, 12),
    }),
    [backend]: JSON.stringify(config),
    "apps/desktop/dist-electron/main.cjs": JSON.stringify(config),
    "apps/server/dist/client/assets/main.js": JSON.stringify([
      options.relayUrl,
      options.clerkKey + "_other",
      "t3-relay",
    ]),
    "node_modules/dependency/assets/main.js": JSON.stringify(config),
  })) {
    await NodeFSP.mkdir(NodePath.dirname(NodePath.join(source, file)), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(source, file), content);
  }
  await createPackage(source, NodePath.join(app, "Contents/Resources/app.asar"));
  const serverDist = NodePath.join(source, backend);
  expect(() => verifyMacBetaBundle(app, { ...options, serverDist })).toThrow(
    "renderer is missing the beta Clerk publishable key",
  );
  await NodeFSP.writeFile(serverDist, "new server build");
  expect(() => verifyMacBetaBundle(app, { ...options, serverDist })).toThrow(
    "Packaged server differs",
  );
  expect(() => verifyMacBetaBundle(app, { ...options, commit: "1".repeat(40) })).toThrow(
    "Packaged beta commit differs",
  );
});
