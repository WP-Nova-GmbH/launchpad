import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import {
  installClaudeConversation,
  verifyInstalledClaudeConversation,
} from "../../../apps/server/src/provider/Drivers/ClaudeConversationInstall.ts";
import { exportClaudeConversation } from "../../../apps/server/src/provider/Drivers/ClaudeConversationTransfer.ts";
import { makeClaudeProofRunner, startClaudeProofGateway, textOf } from "./claude-proof-gateway.mjs";

const { values } = NodeUtil.parseArgs({ options: { claude: { type: "string" } } });
NodeAssert.ok(
  values.claude && NodePath.isAbsolute(values.claude),
  "Usage: node claude-move-proof.mjs --claude /absolute/path/to/claude",
);

const gateway = await startClaudeProofGateway();
const root = await NodeFSP.realpath(
  await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "claude-move-")),
);
const directory = async (...parts) => {
  const path = NodePath.join(root, ...parts);
  await NodeFSP.mkdir(path, { recursive: true, mode: 0o700 });
  return path;
};
const machine = async (name) => ({
  environment: {
    HOME: await directory(name, "home"),
    CLAUDE_CONFIG_DIR: await directory(name, "config"),
  },
  dataRoot: await directory(name, "userdata"),
  cwd: await directory(name, "checkout"),
});
const local = await machine("local");
const vm = await machine("vm");
const threadId = "claude-move-proof";
const claude = makeClaudeProofRunner({ claude: values.claude, gatewayUrl: gateway.url });
const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(NodeServices.layer)));
const { stdout: version } = await NodeUtil.promisify(NodeChildProcess.execFile)(values.claude, [
  "--version",
]);
const claudeVersion = version.trim().split(" ")[0];

const moveInto = async (from, to, sessionId) => {
  const archive = await run(
    exportClaudeConversation({
      environment: from.environment,
      sessionId,
      sourceCwd: from.cwd,
      resumeCursor: { threadId, resume: sessionId },
      artifactRoot: NodePath.join(from.dataRoot, "artifacts"),
    }),
  );
  const operationId = NodeCrypto.randomUUID();
  const install = {
    stateDir: NodePath.join(to.dataRoot, "state"),
    threadId,
    operationId,
    environment: to.environment,
    destinationCwd: to.cwd,
  };
  await run(
    installClaudeConversation({
      ...install,
      manifest: archive.manifest,
      archiveDirectory: archive.directory,
    }),
  );
  await run(verifyInstalledClaudeConversation({ ...install, sessionId, claudeVersion }));
  return archive.manifest;
};

const resumedRequest = async (on, sessionId, question) => {
  const sentBefore = gateway.requests.length;
  const reply = await claude(on.environment, on.cwd, ["--resume", sessionId, question]);
  NodeAssert.equal(reply.session_id, sessionId, "The resumed turn started a new session");
  const request = gateway.requests
    .slice(sentBefore)
    .find((body) => body.messages?.some((message) => textOf(message.content).includes(question)));
  NodeAssert.ok(request, "The resumed turn never reached the gateway");
  return request;
};

const recoveredCopies = async (on, sessionId) => {
  const state = NodePath.join(on.dataRoot, "state");
  const files = await NodeFSP.readdir(state, { recursive: true });
  return Promise.all(
    files
      .filter((file) => file.includes("/recovered/") && file.endsWith(`/${sessionId}.jsonl`))
      .map((file) => NodeFSP.readFile(NodePath.join(state, file), "utf8")),
  );
};

try {
  const first = await claude(local.environment, local.cwd, ["Remember the word amber-otter."]);
  const sessionId = first.session_id;
  await claude(local.environment, local.cwd, [
    "--resume",
    sessionId,
    "Also remember the word blue-heron.",
  ]);
  const intoVm = await moveInto(local, vm, sessionId);
  const inVmQuestion = "Which words did I ask you to remember?";
  const inVm = await resumedRequest(vm, sessionId, inVmQuestion);
  const sent = inVm.messages.map((message) => textOf(message.content)).join("\n");
  NodeAssert.ok(sent.includes("amber-otter"), "The VM turn lost the first local turn");
  NodeAssert.ok(sent.includes("blue-heron"), "The VM turn lost the second local turn");
  NodeAssert.ok(
    inVm.messages.length >= 5,
    `The gateway received ${inVm.messages.length} messages, not the two earlier turns and the new one`,
  );

  await claude(local.environment, local.cwd, [
    "--resume",
    sessionId,
    "Locally, remember the word red-fox.",
  ]);
  await moveInto(vm, local, sessionId);
  const backHome = await resumedRequest(local, sessionId, "Is the conversation back?");
  const sentHome = backHome.messages.map((message) => textOf(message.content)).join("\n");
  NodeAssert.ok(sentHome.includes(inVmQuestion), "The moved-back turn lost the VM turn");
  NodeAssert.ok(!sentHome.includes("red-fox"), "The moved-back turn kept the left-behind copy");
  const recovered = await recoveredCopies(local, sessionId);
  NodeAssert.equal(recovered.length, 1, "The left-behind copy was not set aside once");
  NodeAssert.ok(recovered[0].includes("red-fox"), "The set-aside copy lost its local turn");
  console.log(
    JSON.stringify({
      ok: true,
      claudeVersion: intoVm.claudeVersion,
      exportedMessages: intoVm.history.messageCount,
      gatewayReceivedInVm: inVm.messages.length,
      gatewayReceivedBackHome: backHome.messages.length,
      setAsideCopies: recovered.length,
    }),
  );
} finally {
  gateway.close();
  await NodeFSP.rm(root, { recursive: true, force: true });
}
