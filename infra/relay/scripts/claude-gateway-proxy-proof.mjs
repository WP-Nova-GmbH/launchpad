import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const { values } = NodeUtil.parseArgs({ options: { claude: { type: "string" } } });
NodeAssert.ok(
  values.claude && NodePath.isAbsolute(values.claude),
  "Usage: node claude-gateway-proxy-proof.mjs --claude /absolute/path/to/claude",
);

const relayDir = NodeURL.fileURLToPath(new URL("..", import.meta.url));
const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "claude-gateway-proof-"));
const ids = {
  organization: "proof-org",
  user: "proof-owner",
  repository: "proof-repo",
  thread: "proof-thread",
  allocation: "proof-allocation",
  operation: NodeCrypto.randomUUID(),
  environment: "proof-environment",
  credential: "proof-credential",
};
const credentialToken = `proof-${NodeCrypto.randomBytes(24).toString("hex")}`;
const tokens = { first: "proof-gateway-token-first", second: "proof-gateway-token-second" };
const mintKeys = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const results = [];
const cleanup = [];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (command, args, options = {}) =>
  NodeChildProcess.execFileSync(command, args, { encoding: "utf8", ...options }).trim();
const check = (name, passed, detail = "") => {
  results.push(passed);
  console.log(`${passed ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
};
const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;
const event = (name, data) =>
  `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`;

const streamReply = async (gateway, response, body) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  const message = { id: "msg_proof", type: "message", role: "assistant", content: [] };
  response.write(event("message_start", { message: { ...message, model: body.model ?? "proof" } }));
  response.write(
    event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
  );
  await sleep(400);
  response.write(event("ping", {}));
  const text = `proof answer from the ${gateway.label} gateway`;
  response.write(event("content_block_delta", { index: 0, delta: { type: "text_delta", text } }));
  await sleep(400);
  response.write(event("content_block_stop", { index: 0 }));
  response.write(
    event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } }),
  );
  gateway.lastSentAt = Date.now();
  response.end(event("message_stop", {}));
};

const startGateway = (label) =>
  new Promise((resolve) => {
    const gateway = { label, requests: [], lastSentAt: 0, baseUrl: "" };
    const server = NodeHttp.createServer((request, response) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        gateway.requests.push({ url: request.url, headers: request.headers, body });
        if (request.method !== "POST") return response.writeHead(404).end();
        if (request.url?.includes("count_tokens"))
          return response.writeHead(200).end('{"input_tokens":1}');
        void streamReply(gateway, response, JSON.parse(body || "{}"));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      gateway.baseUrl = `http://127.0.0.1:${server.address().port}/gateway`;
      cleanup.push(
        () =>
          new Promise((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      );
      resolve(gateway);
    });
  });

const startPostgres = async () => {
  const options = ["-d", "--rm", "-e", "POSTGRES_PASSWORD=proof", "-p", "127.0.0.1::5432"];
  const id = run("docker", ["run", ...options, "postgres:17-alpine"]);
  cleanup.push(async () => run("docker", ["rm", "-f", id]));
  const port = run("docker", ["port", id, "5432/tcp"]).split("\n")[0].split(":").pop();
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      run("docker", ["exec", id, "pg_isready", "-U", "postgres", "-h", "127.0.0.1"]);
      return { id, url: `postgres://postgres:proof@127.0.0.1:${port}/postgres` };
    } catch {
      await sleep(500);
    }
  }
  throw new Error("Postgres did not start.");
};

const psql = (database, sql) =>
  run(
    "docker",
    ["exec", "-i", database.id, "psql", "-U", "postgres", "-v", "ON_ERROR_STOP=1", "-qAt"],
    {
      input: sql,
    },
  );

const freePort = () =>
  new Promise((resolve) => {
    const server = NodeNet.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

const stopChild = (child) =>
  new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once("exit", () => resolve());
    child.kill("SIGTERM");
  });

const startRelay = async (databaseUrl) => {
  run(process.execPath, ["node_modules/drizzle-kit/bin.cjs", "migrate"], {
    cwd: relayDir,
    env: { ...process.env, RELAY_DATABASE_URL: databaseUrl, DEV_RELAY_DATABASE_URL: databaseUrl },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const port = await freePort();
  const keyPath = NodePath.join(work, "mint.pem");
  NodeFS.writeFileSync(keyPath, mintKeys.privateKey, { mode: 0o600 });
  const log = NodeFS.openSync(NodePath.join(work, "relay.log"), "w");
  const child = NodeChildProcess.spawn(
    process.execPath,
    ["--env-file-if-exists=.env", "scripts/dev-server.ts"],
    {
      cwd: relayDir,
      stdio: ["ignore", log, log],
      env: {
        ...process.env,
        RELAY_THREAD_VM_PROVISIONING_ENABLED: "false",
        DEV_RELAY_PORT: String(port),
        DEV_RELAY_DATABASE_URL: databaseUrl,
        DEV_RELAY_CLOUD_MINT_PRIVATE_KEY_PATH: keyPath,
      },
    },
  );
  cleanup.unshift(() => stopChild(child));
  const url = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 240; attempt++) {
    if (child.exitCode !== null) throw new Error(`The dev relay exited; see ${work}/relay.log`);
    if (
      await fetch(`${url}/openapi.json`).then(
        (r) => r.ok,
        () => false,
      )
    )
      return { child, url };
    await sleep(500);
  }
  throw new Error("The dev relay did not start.");
};

const seal = async (plaintext) => {
  const encode = (bytes) => Buffer.from(bytes).toString("base64url");
  const material = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(mintKeys.privateKey),
  );
  const key = await crypto.subtle.importKey("raw", material, { name: "AES-GCM" }, false, [
    "encrypt",
  ]);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce },
    key,
    new TextEncoder().encode(plaintext),
  );
  return `v1.${encode(nonce)}.${encode(new Uint8Array(sealed))}`;
};

const seedSql = () => {
  const { organization, user, repository, thread, allocation, operation, environment } = ids;
  const credentialHash = NodeCrypto.createHash("sha256")
    .update(credentialToken)
    .digest("base64url");
  const [o, u, r, t, a, op, e, c] = [organization, user, repository, thread, allocation, operation]
    .concat([environment, ids.credential])
    .map(literal);
  return `
INSERT INTO relay_organizations(organization_id,name,created_at,updated_at) VALUES(${o},'Proof','now','now');
INSERT INTO relay_organization_members(organization_id,user_id,role,created_at,updated_at) VALUES(${o},${u},'admin','now','now');
INSERT INTO relay_repositories(repository_id,organization_id,name,created_at,updated_at) VALUES(${r},${o},'Proof','now','now');
INSERT INTO relay_thread_placements(thread_id,organization_id,repository_id,owner_user_id,environment_id,project_id,generation,operation_id)
  VALUES(${t},${o},${r},${u},'local','project',1,${op});
INSERT INTO relay_thread_moves(operation_id,thread_id,actor_user_id,source_environment_id,expected_generation,destination_environment_id,destination_project_id,phase)
  VALUES(${op},${t},${u},'local',1,${e},'vm-project','preparing');
INSERT INTO relay_thread_vm_allocations(allocation_id,thread_id,organization_id,owner_user_id,template_id,state,compute_ref)
  VALUES(${a},${t},${o},${u},'template:proof','running','sandbox');
INSERT INTO relay_thread_vm_provisions(allocation_id,operation_id,generation,phase) VALUES(${a},${op},2,'created');
INSERT INTO relay_environment_credentials(credential_id,environment_id,environment_public_key,credential_hash,created_at,updated_at)
  VALUES(${c},${e},'vm-public-key',${literal(credentialHash)},'now','now');
INSERT INTO relay_thread_vm_bindings(environment_id,allocation_id,thread_id,repository_id,generation,environment_public_key,credential_id)
  VALUES(${e},${a},${t},${r},2,'vm-public-key',${c});
INSERT INTO relay_thread_vm_enrollments(allocation_id,operation_id,seed_hash,expires_at,environment_id,environment_public_key,sealed_response,credential_id,installed_at)
  VALUES(${a},${op},'seed',clock_timestamp(),${e},'vm-public-key','sealed',${c},clock_timestamp());
INSERT INTO relay_thread_vm_hosts(host_id,max_running_vms) VALUES('host',3);
INSERT INTO relay_thread_vm_capacity(operation_id,allocation_id,host_id,kind,state,compute_ref) VALUES(${op},${a},'host','create','started','sandbox');
UPDATE relay_thread_placements SET environment_id=${e},generation=2,operation_id=NULL WHERE thread_id=${t};
INSERT INTO relay_thread_vm_setups(allocation_id,canonical_key,branch,revision,phase,environment_id,receipt_sha256)
  VALUES(${a},'github.com/proof/repo','main','${"a".repeat(40)}','ready',${e},'${"b".repeat(64)}');`;
};

const gatewaySql = async (gateway, token) =>
  gateway
    ? `UPDATE relay_claude_vm_gateways SET epoch=epoch+1,status='connected',error_code=NULL,
        base_url=${literal(gateway.baseUrl)},token_sealed=${literal(await seal(token))},
        token_hint=${literal(token.slice(-4))} WHERE organization_id=${literal(ids.organization)};`
    : `UPDATE relay_claude_vm_gateways SET epoch=epoch+1,status='disconnected',error_code=NULL,
        base_url=NULL,token_sealed=NULL,token_hint=NULL WHERE organization_id=${literal(ids.organization)};`;

const writeClaudeSetup = (relayUrl) => {
  for (const directory of ["home", "config", "project"])
    NodeFS.mkdirSync(NodePath.join(work, directory));
  const helperPath = NodePath.join(work, "helper.mjs");
  const mintUrl = `${relayUrl}/v1/environments/${ids.environment}/threads/${ids.thread}/credentials/claude`;
  const constants = JSON.stringify({
    mintUrl,
    credentialToken,
    passFile: NodePath.join(work, "pass"),
    mintsFile: NodePath.join(work, "mints"),
  });
  NodeFS.writeFileSync(
    helperPath,
    `import * as NodeFS from "node:fs";
const c = ${constants};
if (!NodeFS.existsSync(c.passFile)) {
  const response = await fetch(c.mintUrl, { method: "POST", headers: { authorization: "Bearer " + c.credentialToken, "content-type": "application/json" }, body: '{"generation":2}' });
  if (!response.ok) { console.error("Launchpad refused a gateway pass: " + response.status); process.exit(1); }
  NodeFS.writeFileSync(c.passFile, (await response.json()).pass, { mode: 0o600 });
  NodeFS.appendFileSync(c.mintsFile, "minted\\n");
}
process.stdout.write(NodeFS.readFileSync(c.passFile, "utf8") + "\\n");
`,
    { mode: 0o700 },
  );
  const settingsPath = NodePath.join(work, "settings.json");
  NodeFS.writeFileSync(
    settingsPath,
    JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: `${relayUrl}/v1/vm-inference/claude`,
        DISABLE_AUTOUPDATER: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
      apiKeyHelper: `"${process.execPath}" "${helperPath}"`,
      allowedProviders: ["customEndpoint"],
      skipWebFetchPreflight: true,
    }),
  );
  return settingsPath;
};

const runClaude = (settingsPath) =>
  new Promise((resolve) => {
    const started = Date.now();
    const child = NodeChildProcess.spawn(
      values.claude,
      ["--settings", settingsPath, "-p", "say hi"],
      {
        cwd: NodePath.join(work, "project"),
        env: {
          PATH: "/usr/bin:/bin",
          HOME: NodePath.join(work, "home"),
          CLAUDE_CONFIG_DIR: NodePath.join(work, "config"),
          TERM: "dumb",
          LANG: "en_US.UTF-8",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), 180_000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, output, seconds: (Date.now() - started) / 1000 });
    });
  });

const cpuSeconds = (pid) =>
  run("ps", ["-o", "time=", "-p", String(pid)])
    .split(":")
    .reduce((total, part) => total * 60 + Number(part), 0);
const mints = () => {
  const path = NodePath.join(work, "mints");
  return NodeFS.existsSync(path) ? NodeFS.readFileSync(path, "utf8").trim().split("\n").length : 0;
};
const seenAuth = (gateway) =>
  gateway.requests.map((request) => [request.headers["x-api-key"], request.headers.authorization]);

const streamDirectly = async (relayUrl, gateway) => {
  const pass = NodeFS.readFileSync(NodePath.join(work, "pass"), "utf8");
  const response = await fetch(`${relayUrl}/v1/vm-inference/claude/v1/messages?beta=true`, {
    method: "POST",
    headers: { "x-api-key": pass, "content-type": "application/json" },
    body: JSON.stringify({ model: "proof", stream: true, max_tokens: 8, messages: [] }),
  });
  const reader = response.body.getReader();
  let text = new TextDecoder().decode((await reader.read()).value);
  const firstAt = Date.now();
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read())
    text += new TextDecoder().decode(chunk.value);
  return { status: response.status, early: firstAt < gateway.lastSentAt, text };
};

const proveTurn = async (relay, settingsPath, first) => {
  const cpuBefore = cpuSeconds(relay.child.pid);
  const turn = await runClaude(settingsPath);
  const cpu = cpuSeconds(relay.child.pid) - cpuBefore;
  const pass = NodeFS.readFileSync(NodePath.join(work, "pass"), "utf8");
  const gatewaySaw = JSON.stringify(first.requests);
  check("1. a streamed turn completes", turn.code === 0 && turn.output.includes("proof answer"));
  check(
    "1. the gateway receives the token in both auth headers",
    seenAuth(first).length > 0 &&
      seenAuth(first).every(
        ([key, bearer]) => key === tokens.first && bearer === `Bearer ${tokens.first}`,
      ),
  );
  check("1. the gateway never receives the pass", !gatewaySaw.includes(pass.split(".")[2]));
  check("1. nothing the CLI shows holds the token", !turn.output.includes(tokens.first));
  console.log(`     relay CPU for one streamed turn: ${cpu.toFixed(2)} s`);
  const direct = await streamDirectly(relay.url, first);
  check("2. the first event arrives before the gateway sends the last", direct.early);
  check(
    "2. ping events pass through",
    direct.status === 200 && direct.text.includes("event: ping"),
  );
};

const proveGatewayChanges = async (database, settingsPath, first, second) => {
  const before = first.requests.length;
  psql(database, await gatewaySql(null));
  const refused = await runClaude(settingsPath);
  check(
    "3. after Disconnect the next request fails once with the disconnected message",
    refused.code !== 0 &&
      refused.output.includes("Claude for VMs is disconnected") &&
      refused.seconds < 60 &&
      first.requests.length === before,
    `${refused.seconds.toFixed(1)} s`,
  );
  psql(database, await gatewaySql(first, tokens.first));
  const reconnected = await runClaude(settingsPath);
  check("3. after a reconnect the same pass works", reconnected.code === 0 && mints() === 1);
  psql(database, await gatewaySql(second, tokens.second));
  const firstCount = first.requests.length;
  const moved = await runClaude(settingsPath);
  check(
    "4. after a URL and token change the next request uses both, with the same pass",
    moved.code === 0 &&
      first.requests.length === firstCount &&
      seenAuth(second).length > 0 &&
      seenAuth(second).every(([key]) => key === tokens.second) &&
      mints() === 1,
  );
};

const main = async () => {
  const database = await startPostgres();
  const first = await startGateway("first");
  const second = await startGateway("second");
  const relay = await startRelay(database.url);
  psql(database, seedSql());
  psql(
    database,
    `INSERT INTO relay_claude_vm_gateways(organization_id,status,updated_at)
    VALUES(${literal(ids.organization)},'disconnected','now');`,
  );
  psql(database, await gatewaySql(first, tokens.first));
  const settingsPath = writeClaudeSetup(relay.url);
  await proveTurn(relay, settingsPath, first);
  await proveGatewayChanges(database, settingsPath, first, second);
};

try {
  await main();
} catch (error) {
  check(
    "the proof ran to completion",
    false,
    error instanceof Error ? error.message : String(error),
  );
} finally {
  for (const stop of cleanup) await stop().catch(() => undefined);
  const passed = results.length > 0 && results.every(Boolean);
  if (passed) NodeFS.rmSync(work, { recursive: true, force: true });
  else console.log(`Logs kept in ${work}`);
  process.exitCode = passed ? 0 : 1;
}
