import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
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

const { values } = NodeUtil.parseArgs({ options: { claude: { type: "string" } } });
NodeAssert.ok(
  values.claude && NodePath.isAbsolute(values.claude),
  "Usage: node claude-portability-proof.mjs --claude /absolute/path/to/claude",
);

const requests = [];
const textOf = (content) =>
  typeof content === "string"
    ? content
    : content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
const event = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const respond = (response, body) => {
  const message = {
    id: `msg_proof_${requests.length}`,
    type: "message",
    role: "assistant",
    model: body.model ?? "claude-proof",
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  const text = `proof reply ${requests.length}`;
  if (!body.stream) {
    response.writeHead(200, { "content-type": "application/json" });
    return response.end(
      JSON.stringify({ ...message, content: [{ type: "text", text }], stop_reason: "end_turn" }),
    );
  }
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(
    event("message_start", { type: "message_start", message }) +
      event("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      }) +
      event("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text },
      }) +
      event("content_block_stop", { type: "content_block_stop", index: 0 }) +
      event("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 1 },
      }) +
      event("message_stop", { type: "message_stop" }),
  );
};
const server = NodeHttp.createServer((request, response) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    const path = new URL(request.url ?? "/", "http://stub").pathname;
    if (request.method === "POST" && path === "/v1/messages/count_tokens") {
      response.writeHead(200, { "content-type": "application/json" });
      return response.end('{"input_tokens":1}');
    }
    if (request.method !== "POST" || path !== "/v1/messages") {
      response.writeHead(404, { "content-type": "application/json" });
      return response.end('{"type":"error","error":{"type":"not_found_error","message":"stub"}}');
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    requests.push(body);
    respond(response, body);
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;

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
const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const claude = async (environment, cwd, args) => {
  const { stdout } = await execFile(values.claude, ["-p", "--output-format", "json", ...args], {
    cwd,
    timeout: 120_000,
    env: {
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      TERM: "dumb",
      LANG: "en_US.UTF-8",
      ...environment,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
      ANTHROPIC_API_KEY: "sk-ant-proof",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
    },
  });
  return JSON.parse(stdout);
};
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
  server.close();
  await NodeFSP.rm(root, { recursive: true, force: true });
}
