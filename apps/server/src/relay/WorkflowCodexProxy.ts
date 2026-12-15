import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { MANAGED_CODEX_MODELS } from "../provider/Layers/codexLaunchArgs.ts";
import {
  listenWorkflowProvider,
  type WorkflowProviderAuthorizer,
  type WorkflowProviderPeerVerifier,
  type WorkflowProviderRoute,
} from "./WorkflowProviderProxy.ts";

export const WORKFLOW_CODEX_PERMIT_ENV = "LAUNCHPAD_WORKFLOW_CODEX_PERMIT";

class WorkflowCodexProxyError extends Schema.TaggedError<WorkflowCodexProxyError>()(
  "WorkflowCodexProxyError",
  {},
) {
  override get message() {
    return "Workflow Codex proxy is unavailable.";
  }
}

export interface WorkflowCodexProxy {
  readonly baseUrl: string;
  readonly permit: string;
  readonly bindPeer: (verify: WorkflowCodexPeerVerifier) => void;
  readonly activate: () => void;
  readonly revoke: () => void;
}

export type WorkflowCodexPeerVerifier = WorkflowProviderPeerVerifier;

const codexRoute: WorkflowProviderRoute = {
  paths: new Set(["/v1/responses", "/v1/responses/compact"]),
  keepsQuery: false,
  readPermit: (headers) =>
    headers.authorization?.startsWith("Bearer ") ? headers.authorization.slice(7) : undefined,
  allowsModel: (model) => MANAGED_CODEX_MODELS.has(model),
  credentialHeaders: (token) => ({ authorization: `Bearer ${token}` }),
  forwardsHeader: (name) =>
    name === "accept" ||
    name === "openai-beta" ||
    name === "originator" ||
    name === "session_id" ||
    name.startsWith("x-codex-"),
  returnsHeader: (name) =>
    name === "content-type" ||
    name === "retry-after" ||
    name.startsWith("x-ratelimit-") ||
    name.startsWith("x-codex-"),
  denial: JSON.stringify({ error: { message: "Workflow Codex request unavailable." } }),
};

/** Inference requires both the active turn's permit and the registered Codex peer. */
export const openWorkflowCodexProxy = (
  authorize: WorkflowProviderAuthorizer,
  forward: typeof fetch = fetch,
) =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        const listener = await listenWorkflowProvider(codexRoute, 0, forward);
        const session = listener.open(authorize, "https://api.openai.com");
        return {
          baseUrl: `http://127.0.0.1:${listener.port}/v1`,
          permit: session.permit,
          bindPeer: session.bindPeer,
          activate: session.activate,
          revoke: session.revoke,
          close: listener.close,
        };
      },
      catch: () => new WorkflowCodexProxyError(),
    }),
    (proxy) => Effect.sync(proxy.close),
  );
