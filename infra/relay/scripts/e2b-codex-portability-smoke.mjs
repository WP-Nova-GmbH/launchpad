import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import { CommandExitError } from "e2b";
import * as Schema from "effect/Schema";
import { readPortabilityArgs, runPortabilityProof } from "./e2b-portability-smoke.mjs";

const values = readPortabilityArgs();
let raw = "";
for await (const chunk of process.stdin) {
  raw += chunk;
  if (raw.length > 128 * 1024) throw new Error("Authentication input too large");
}
let auth;
try {
  auth = Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ accessToken: Schema.String, accountId: Schema.String })),
  )(raw);
} catch {
  throw new Error("Expected authorized accessToken and accountId on stdin; values were not logged");
}
raw = "";
const source = JSON.parse(await NodeFSP.readFile(values.source, "utf8"));
NodeAssert.ok(
  source.fact && source.threadId && source.manifest && source.rollout && source.model,
  "Source proof result is incomplete",
);
await runPortabilityProof(
  "Native",
  values,
  async ({ vm, proof, save }) => {
    const runnerPath = "/home/user/codex-portability-proof.mjs";
    await vm.files.write(runnerPath, await NodeFSP.readFile(values.runner, "utf8"));
    const request = {
      ...auth,
      action: "resume",
      root: "/home/user/launchpad-native-proof",
      binary: "codex",
      model: source.model,
      manifest: source.manifest,
      rollout: source.rollout,
      nativeFiles: source.nativeFiles,
      marker: "linux-destination-only",
      compact: true,
    };
    const guest = await vm.commands.run(`node ${runnerPath}`, {
      background: true,
      stdin: true,
      timeoutMs: 15 * 60_000,
    });
    await guest.sendStdin(JSON.stringify(request));
    await guest.closeStdin();
    const result = await guest.wait();
    NodeAssert.equal(result.exitCode, 0, "Linux native proof failed");
    const exported = JSON.parse(await vm.files.read(request.root + "/result.json"));
    NodeAssert.equal(exported.threadId, source.threadId);
    NodeAssert.ok(
      exported.answer.includes(source.fact) && exported.afterRestart.includes(source.fact),
      "Conversation-only fact did not survive",
    );
    NodeAssert.equal(exported.compacted, true);
    NodeAssert.equal(exported.credentialCacheAbsent, true);
    NodeAssert.equal(source.providerReferencedFilesVerified, true);
    NodeAssert.equal(exported.providerReferencedFilesVerified, true);
    NodeAssert.deepEqual(
      exported.manifest.files.map((file) => file.sha256),
      source.manifest.files.map((file) => file.sha256),
    );
    NodeAssert.ok(
      !JSON.stringify(exported).includes(auth.accessToken),
      "Credential appeared in native result",
    );
    await save("linux-result.json", exported);
    console.log(
      JSON.stringify({
        proof,
        sandboxId: vm.sandboxId,
        sameNativeThread: true,
        realToolCompleted: true,
        compactionAndRestartPassed: true,
      }),
    );
  },
  async (error, save) => {
    if (error instanceof CommandExitError) {
      const redact = (value) => value.replaceAll(auth.accessToken, "[REDACTED]");
      await save("guest-failure.json", {
        exitCode: error.exitCode,
        stdout: redact(error.stdout),
        stderr: redact(error.stderr),
      });
    }
  },
);
