import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { installClaudeConversation } from "../../../apps/server/src/provider/Drivers/ClaudeConversationInstall.ts";
import {
  exportClaudeConversation,
  probeClaudeConversation,
} from "../../../apps/server/src/provider/Drivers/ClaudeConversationTransfer.ts";
import { makeClaudeProofRunner, startClaudeProofGateway, textOf } from "./claude-proof-gateway.mjs";

const { values } = NodeUtil.parseArgs({ options: { claude: { type: "string" } } });
NodeAssert.ok(
  values.claude && NodePath.isAbsolute(values.claude),
  "Usage: node claude-portability-proof.mjs --claude /absolute/path/to/claude",
);

const gateway = await startClaudeProofGateway();
const { requests } = gateway;

const root = await NodeFSP.realpath(
  await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "claude-portability-")),
);
const directory = async (...parts) => {
  const path = NodePath.join(root, ...parts);
  await NodeFSP.mkdir(path, { recursive: true, mode: 0o700 });
  return path;
};
const source = {
  HOME: await directory("x", "home"),
  CLAUDE_CONFIG_DIR: await directory("x", "config"),
};
const destination = {
  HOME: await directory("y", "home"),
  CLAUDE_CONFIG_DIR: await directory("y", "config"),
};
const sourceCwd = await directory("checkout-a");
const destinationCwd = await directory("checkout-b");
const claude = makeClaudeProofRunner({ claude: values.claude, gatewayUrl: gateway.url });
const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(NodeServices.layer)));

try {
  const first = await claude(source, sourceCwd, ["Remember the word amber-otter."]);
  const sessionId = first.session_id;
  await claude(source, sourceCwd, ["--resume", sessionId, "Also remember the word blue-heron."]);
  const archive = await run(
    exportClaudeConversation({
      environment: source,
      sessionId,
      sourceCwd,
      resumeCursor: { threadId: "proof", resume: sessionId },
      artifactRoot: NodePath.join(root, "artifacts"),
    }),
  );
  await run(
    installClaudeConversation({
      manifest: archive.manifest,
      archiveDirectory: archive.directory,
      environment: destination,
      destinationCwd,
      stateDir: NodePath.join(root, "state"),
      threadId: "proof",
      operationId: "proof-install",
    }),
  );
  await run(
    probeClaudeConversation({
      manifest: archive.manifest,
      environment: destination,
      destinationCwd,
    }),
  );
  const sentBefore = requests.length;
  const question = "Which words did I ask you to remember?";
  const third = await claude(destination, destinationCwd, ["--resume", sessionId, question]);
  NodeAssert.equal(third.session_id, sessionId, "The destination started a new session");
  const resumed = requests
    .slice(sentBefore)
    .find((body) => body.messages?.some((message) => textOf(message.content).includes(question)));
  NodeAssert.ok(resumed, "The resumed turn never reached the Messages API");
  const sent = resumed.messages.map((message) => textOf(message.content)).join("\n");
  NodeAssert.ok(sent.includes("amber-otter"), "The resumed turn lost the first turn");
  NodeAssert.ok(sent.includes("blue-heron"), "The resumed turn lost the second turn");
  console.log(
    JSON.stringify({
      ok: true,
      claudeVersion: archive.manifest.claudeVersion,
      messages: archive.manifest.history.messageCount,
    }),
  );
} finally {
  gateway.close();
  await NodeFSP.rm(root, { recursive: true, force: true });
}
