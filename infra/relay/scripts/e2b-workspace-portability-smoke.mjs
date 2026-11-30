import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import { readPortabilityArgs, runPortabilityProof } from "./e2b-portability-smoke.mjs";

const values = readPortabilityArgs();
const source = JSON.parse(await NodeFSP.readFile(values.source, "utf8"));
NodeAssert.ok(
  source.manifest && source.objects && source.expectedHead,
  "Source proof result is incomplete",
);
await runPortabilityProof("Workspace", values, async ({ vm, proof, save }) => {
  const runnerPath = "/home/user/workspace-portability-proof.mjs";
  await vm.files.write(runnerPath, await NodeFSP.readFile(values.runner, "utf8"));
  const request = { action: "resume", root: "/home/user/launchpad-workspace-proof", source };
  const guest = await vm.commands.run(`node ${runnerPath}`, {
    background: true,
    stdin: true,
    timeoutMs: 15 * 60_000,
  });
  await guest.sendStdin(JSON.stringify(request));
  await guest.closeStdin();
  const result = await guest.wait();
  NodeAssert.equal(result.exitCode, 0, "Linux workspace proof failed");
  const exported = JSON.parse(await vm.files.read(request.root + "/result.json"));
  NodeAssert.equal(exported.platform, "linux");
  NodeAssert.equal(exported.expectedHead, source.expectedHead);
  NodeAssert.equal(exported.stagedAndUnstagedPreserved, true);
  NodeAssert.equal(exported.sqliteVerified, true);
  NodeAssert.equal(exported.launchpadAttachmentsVerified, true);
  NodeAssert.deepEqual(exported.attachments.manifest, source.attachments.manifest);
  NodeAssert.ok(exported.manifest.files.some((file) => file.path === "visited-darwin.txt"));
  NodeAssert.ok(exported.manifest.files.some((file) => file.path === "visited-linux.txt"));
  await save("linux-result.json", exported);
  console.log(
    JSON.stringify({
      proof,
      sandboxId: vm.sandboxId,
      workspaceTransferred: true,
      sqliteVerified: true,
      launchpadAttachmentsVerified: true,
    }),
  );
});
