import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import * as NodeUtil from "node:util";

export const textOf = (content) =>
  typeof content === "string"
    ? content
    : content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");

const event = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

const respond = (response, body, index) => {
  const message = {
    id: `msg_proof_${index}`,
    type: "message",
    role: "assistant",
    model: body.model ?? "claude-proof",
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  const text = `proof reply ${index}, received ${body.messages?.length ?? 0} messages`;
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

export const startClaudeProofGateway = async () => {
  const requests = [];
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
      respond(response, body, requests.length);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => server.close(),
  };
};

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

export const makeClaudeProofRunner =
  ({ claude, gatewayUrl }) =>
  async (environment, cwd, args) => {
    const { stdout } = await execFile(claude, ["-p", "--output-format", "json", ...args], {
      cwd,
      timeout: 120_000,
      env: {
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        TERM: "dumb",
        LANG: "en_US.UTF-8",
        ...environment,
        ANTHROPIC_BASE_URL: gatewayUrl,
        ANTHROPIC_API_KEY: "sk-ant-proof",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_AUTOUPDATER: "1",
        DISABLE_TELEMETRY: "1",
        DISABLE_ERROR_REPORTING: "1",
      },
    });
    return JSON.parse(stdout);
  };
