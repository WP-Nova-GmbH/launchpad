import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Workflow providers need a raw streaming loopback listener.
import * as NodeHttp from "node:http";
import * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

const bodyLimit = 32 * 1024 * 1024;
const requestLimit = 8;
const decompressZstd = NodeUtil.promisify(NodeZlib.zstdDecompress);

export type WorkflowProviderPeerVerifier = (
  listenerPort: number,
  clientPort: number,
  signal: AbortSignal,
) => Promise<boolean>;

export type WorkflowProviderHeaders = NodeHttp.IncomingHttpHeaders;

export type WorkflowProviderAuthorizer = (signal: AbortSignal) => Promise<string | undefined>;

export interface WorkflowProviderRoute {
  readonly paths: ReadonlySet<string>;
  readonly keepsQuery: boolean;
  readonly readPermit: (headers: WorkflowProviderHeaders) => string | undefined;
  readonly allowsModel: (model: string) => boolean;
  readonly credentialHeaders: (credential: string) => Record<string, string>;
  readonly forwardsHeader: (name: string) => boolean;
  readonly returnsHeader: (name: string) => boolean;
  readonly denial: string;
}

export interface WorkflowProviderSession {
  readonly permit: string;
  readonly bindPeer: (verify: WorkflowProviderPeerVerifier) => void;
  readonly activate: () => void;
  readonly revoke: () => void;
  readonly close: () => void;
}

export interface WorkflowProviderListener {
  readonly port: number;
  readonly open: (authorize: WorkflowProviderAuthorizer, origin: string) => WorkflowProviderSession;
  readonly close: () => void;
}

interface SessionState {
  readonly permit: Buffer;
  readonly origin: string;
  readonly authorize: WorkflowProviderAuthorizer;
  readonly requests: Set<AbortController>;
  state: "waiting" | "active" | "revoked";
  verifyPeer: WorkflowProviderPeerVerifier | undefined;
}

class Denied {
  readonly status: number;
  constructor(status: number) {
    this.status = status;
  }
}

const routedPath = (route: WorkflowProviderRoute, url: string | undefined) => {
  if (url === undefined) return false;
  return route.paths.has(route.keepsQuery ? url.split("?", 1)[0]! : url);
};

const findSession = (sessions: ReadonlySet<SessionState>, presented: string | undefined) => {
  if (presented === undefined) return undefined;
  const candidate = Buffer.from(presented);
  for (const session of sessions)
    if (
      candidate.length === session.permit.length &&
      NodeCrypto.timingSafeEqual(candidate, session.permit)
    )
      return session;
  return undefined;
};

const admit = (
  route: WorkflowProviderRoute,
  sessions: ReadonlySet<SessionState>,
  request: NodeHttp.IncomingMessage,
) => {
  if (request.method !== "POST" || !routedPath(route, request.url)) throw new Denied(404);
  const session = findSession(sessions, route.readPermit(request.headers));
  const { localAddress, localPort, remoteAddress, remotePort } = request.socket;
  if (
    !session ||
    session.state !== "active" ||
    !session.verifyPeer ||
    localAddress !== "127.0.0.1" ||
    remoteAddress !== "127.0.0.1" ||
    localPort === undefined ||
    remotePort === undefined
  )
    throw new Denied(401);
  if (session.requests.size >= requestLimit) throw new Denied(429);
  return { session, verifyPeer: session.verifyPeer, localPort, remotePort };
};

const readModelBody = async (
  route: WorkflowProviderRoute,
  request: NodeHttp.IncomingMessage,
  signal: AbortSignal,
) => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    if (signal.aborted) throw new Denied(401);
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > bodyLimit) throw new Denied(413);
    chunks.push(bytes);
  }
  const encoding = request.headers["content-encoding"];
  if (encoding !== undefined && encoding !== "identity" && encoding !== "zstd")
    throw new Denied(415);
  const input = Buffer.concat(chunks, size);
  const decoded =
    encoding === "zstd" ? await decompressZstd(input, { maxOutputLength: bodyLimit }) : input;
  const body: unknown = JSON.parse(decoded.toString("utf8"));
  if (
    !body ||
    typeof body !== "object" ||
    !("model" in body) ||
    typeof body.model !== "string" ||
    !route.allowsModel(body.model)
  )
    throw new Denied(400);
  return body;
};

const relay = async (input: {
  readonly route: WorkflowProviderRoute;
  readonly forward: typeof fetch;
  readonly session: SessionState;
  readonly request: NodeHttp.IncomingMessage;
  readonly response: NodeHttp.ServerResponse;
  readonly body: object;
  readonly signal: AbortSignal;
}) => {
  const { route, session, request, response, signal } = input;
  const active = () => session.state === "active" && !signal.aborted;
  if (!active()) throw new Denied(401);
  const credential = await session.authorize(signal);
  if (!credential || !active()) throw new Denied(401);
  const headers = new Headers({
    ...route.credentialHeaders(credential),
    "content-type": "application/json",
  });
  for (const [name, value] of Object.entries(request.headers))
    if (typeof value === "string" && route.forwardsHeader(name)) headers.set(name, value);
  const upstream = await input.forward(`${session.origin}${request.url}`, {
    method: "POST",
    headers,
    body: JSON.stringify(input.body),
    redirect: "manual",
    signal,
  });
  if (upstream.status >= 300 && upstream.status < 400) {
    await upstream.body?.cancel();
    throw new Denied(502);
  }
  response.statusCode = upstream.status;
  upstream.headers.forEach((value, name) => {
    if (route.returnsHeader(name)) response.setHeader(name, value);
  });
  if (!upstream.body) response.end();
  else
    await NodeStreamPromises.pipeline(NodeStream.Readable.from(upstream.body), response, {
      signal,
    });
};

const serveRequest = async (
  route: WorkflowProviderRoute,
  forward: typeof fetch,
  sessions: ReadonlySet<SessionState>,
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
) => {
  const deny = (status: number) => {
    response.writeHead(status, { "content-type": "application/json", connection: "close" });
    response.end(route.denial);
  };
  let admitted: ReturnType<typeof admit>;
  try {
    admitted = admit(route, sessions, request);
  } catch (error) {
    return deny(error instanceof Denied ? error.status : 401);
  }
  const { session } = admitted;
  const controller = new AbortController();
  session.requests.add(controller);
  response.once("close", () => {
    if (!response.writableFinished) controller.abort();
  });
  try {
    const matched = await admitted
      .verifyPeer(admitted.localPort, admitted.remotePort, controller.signal)
      .catch(() => false);
    if (!matched || session.state !== "active" || controller.signal.aborted) throw new Denied(401);
    const body = await readModelBody(route, request, controller.signal);
    await relay({ route, forward, session, request, response, body, signal: controller.signal });
  } catch (error) {
    if (response.headersSent || response.destroyed) response.destroy();
    else if (error instanceof Denied) deny(error.status);
    else deny(controller.signal.aborted ? 401 : 502);
  } finally {
    session.requests.delete(controller);
  }
};

const openSession = (
  sessions: Set<SessionState>,
  authorize: WorkflowProviderAuthorizer,
  origin: string,
): WorkflowProviderSession => {
  const permit = NodeCrypto.randomBytes(32).toString("base64url");
  const session: SessionState = {
    permit: Buffer.from(permit),
    origin,
    authorize,
    requests: new Set(),
    state: "waiting",
    verifyPeer: undefined,
  };
  sessions.add(session);
  const revoke = () => {
    session.state = "revoked";
    for (const request of session.requests) request.abort();
  };
  return {
    permit,
    bindPeer: (verify) => {
      if (session.state !== "waiting" || session.verifyPeer)
        throw new Error("Workflow provider peer is already bound.");
      session.verifyPeer = verify;
    },
    activate: () => {
      if (session.state === "waiting" && session.verifyPeer) session.state = "active";
    },
    revoke,
    close: () => {
      revoke();
      sessions.delete(session);
    },
  };
};

export const listenWorkflowProvider = async (
  route: WorkflowProviderRoute,
  port: number,
  forward: typeof fetch = fetch,
): Promise<WorkflowProviderListener> => {
  const sessions = new Set<SessionState>();
  const server = NodeHttp.createServer(
    (request, response) => void serveRequest(route, forward, sessions, request, response),
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Workflow provider proxy could not bind.");
  }
  return {
    port: address.port,
    open: (authorize, origin) => openSession(sessions, authorize, origin),
    close: () => {
      for (const session of sessions) {
        session.state = "revoked";
        for (const request of session.requests) request.abort();
      }
      sessions.clear();
      server.close();
      server.closeAllConnections();
    },
  };
};
