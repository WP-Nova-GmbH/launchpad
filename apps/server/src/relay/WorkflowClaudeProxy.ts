import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { BUNDLED_CLAUDE_MODEL_CATALOG } from "../provider/ClaudeModelCatalog.ts";
import { VM_CLAUDE_TEXT_GENERATION_MODEL } from "../textGeneration/vmTextGenerationSelection.ts";
import {
  listenWorkflowProvider,
  type WorkflowProviderAuthorizer,
  type WorkflowProviderHeaders,
  type WorkflowProviderListener,
  type WorkflowProviderRoute,
} from "./WorkflowProviderProxy.ts";

export const WORKFLOW_CLAUDE_PERMIT_ENV = "LAUNCHPAD_WORKFLOW_CLAUDE_PERMIT";
export const WORKFLOW_CLAUDE_PROXY_PORT = 3775;
export const WORKFLOW_CLAUDE_INFERENCE_PATH = "/v1/vm-inference/claude";

class WorkflowClaudeProxyError extends Schema.TaggedError<WorkflowClaudeProxyError>()(
  "WorkflowClaudeProxyError",
  {},
) {
  override get message() {
    return "Workflow Claude proxy is unavailable.";
  }
}

const allowedModels = new Set([
  ...BUNDLED_CLAUDE_MODEL_CATALOG.models.map(({ model }) => model.slug),
  VM_CLAUDE_TEXT_GENERATION_MODEL,
]);

const readPermit = (headers: WorkflowProviderHeaders) => {
  const apiKey = headers["x-api-key"];
  const authorization = headers.authorization;
  const bearer = authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined;
  if (Array.isArray(apiKey) || (authorization !== undefined && bearer === undefined))
    return undefined;
  if (apiKey !== undefined && bearer !== undefined && apiKey !== bearer) return undefined;
  return apiKey ?? bearer;
};

export const workflowClaudeRoute: WorkflowProviderRoute = {
  paths: new Set(["/v1/messages", "/v1/messages/count_tokens"]),
  keepsQuery: true,
  readPermit,
  allowsModel: (model) => allowedModels.has(model),
  credentialHeaders: (pass) => ({ "x-api-key": pass }),
  forwardsHeader: (name) =>
    name === "accept" ||
    name === "user-agent" ||
    name.startsWith("anthropic-") ||
    name.startsWith("x-claude-code-"),
  returnsHeader: (name) =>
    name === "content-type" ||
    name === "retry-after" ||
    name === "x-should-retry" ||
    name === "request-id" ||
    name.startsWith("anthropic-"),
  denial: JSON.stringify({
    type: "error",
    error: { type: "permission_error", message: "Workflow Claude request unavailable." },
  }),
};

let shared: Promise<WorkflowProviderListener> | undefined;
const sharedListener = () => {
  shared ??= listenWorkflowProvider(workflowClaudeRoute, WORKFLOW_CLAUDE_PROXY_PORT).catch(
    (cause: unknown) => {
      shared = undefined;
      throw cause;
    },
  );
  return shared;
};

export const openWorkflowClaudeProxy = (
  authorize: WorkflowProviderAuthorizer,
  relayOrigin: string,
  listener: () => Promise<WorkflowProviderListener> = sharedListener,
) =>
  Effect.tryPromise({
    try: async () =>
      (await listener()).open(authorize, `${relayOrigin}${WORKFLOW_CLAUDE_INFERENCE_PATH}`),
    catch: () => new WorkflowClaudeProxyError(),
  });
