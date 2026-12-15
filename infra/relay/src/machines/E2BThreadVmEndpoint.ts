import { EnvironmentHttpApi } from "@t3tools/contracts";
import {
  RelayCloudMintCredentialRequest,
  RelayEnvironmentDispatchJobResponse,
  RelayEnvironmentMintResponse,
  RelayEnvironmentHealthResponse,
  WORKFLOW_VM_DISPATCH_RESPONSE_MAX_BYTES,
  type RelayThreadVmBootstrap,
} from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { E2BThreadVmSettings } from "./E2BThreadVmCompute.ts";
import { inspectE2BThreadVmIngress, type E2BThreadVmIdentity } from "./E2BThreadVmConnection.ts";
import { readBoundedResponse } from "./readBoundedResponse.ts";
import { RelayDb } from "../db.ts";
import { readThreadVmTrafficAccessToken } from "../threads/ThreadVmIngressToken.ts";

export const WorkflowVmPrivateIngress = Context.Reference<E2BThreadVmSettings | undefined>(
  "launchpad-relay/WorkflowVmPrivateIngress",
  { defaultValue: () => undefined },
);

const encodeRequest = Schema.encodeSync(Schema.fromJsonString(RelayCloudMintCredentialRequest));
const decodeResponse = Schema.decodeUnknownSync(
  Schema.fromJsonString(RelayEnvironmentMintResponse),
);

const decodeHealthResponse = Schema.decodeUnknownSync(
  Schema.fromJsonString(RelayEnvironmentHealthResponse),
);
const decodeDispatchResponse = Schema.decodeUnknownSync(
  Schema.fromJsonString(RelayEnvironmentDispatchJobResponse),
);
const workflowDispatchPath = EnvironmentHttpApi.groups.connect.endpoints.t3WorkflowJob.path;

export class ThreadVmEndpointError extends Schema.TaggedError<ThreadVmEndpointError>()(
  "ThreadVmEndpointError",
  { status: Schema.optionalKey(Schema.Number) },
) {
  override get message() {
    return "The private VM connection is unavailable.";
  }
}

const isEndpointFailure = Schema.is(ThreadVmEndpointError);

const endpointFailure = (error: unknown) =>
  isEndpointFailure(error) ? error : new ThreadVmEndpointError();

async function postProof(
  url: URL,
  proof: string,
  headers: Record<string, string>,
  transport: typeof fetch,
  signal: AbortSignal,
  path: string = EnvironmentHttpApi.groups.connect.endpoints.t3MintCredential.path,
) {
  url.pathname = path;
  const response = await transport(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: encodeRequest({ proof }),
    redirect: "manual",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new ThreadVmEndpointError({ status: response.status });
  }
  return readBoundedResponse(
    response,
    path === workflowDispatchPath ? WORKFLOW_VM_DISPATCH_RESPONSE_MAX_BYTES : 64 * 1024,
  );
}

function managedOrigin(origin: string) {
  const url = new URL(origin);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    throw new ThreadVmEndpointError();
  return url;
}

/** The caller resolves this origin from the relay's managed allocation, never from a client request. */
export const makeManagedThreadVmEndpoint = (origin: string, transport: typeof fetch = fetch) => ({
  mintCredential: (
    _sandboxId: string,
    _identity: Pick<RelayThreadVmBootstrap, "scope" | "operationId">,
    proof: string,
  ) =>
    Effect.tryPromise({
      try: (signal) => {
        const url = managedOrigin(origin);
        return postProof(url, proof, {}, transport, signal).then(decodeResponse);
      },
      catch: endpointFailure,
    }),
  health: (proof: string) =>
    Effect.tryPromise({
      try: (signal) =>
        postProof(
          managedOrigin(origin),
          proof,
          {},
          transport,
          signal,
          EnvironmentHttpApi.groups.connect.endpoints.health.path,
        ).then(decodeHealthResponse),
      catch: endpointFailure,
    }),
});

const privateProof = Effect.fnUntraced(
  function* (
    settings: E2BThreadVmSettings,
    transport: typeof fetch,
    sandboxId: string,
    identity: E2BThreadVmIdentity,
    proof: string,
    path?: string,
    resourceKind?: "organization_workflow",
  ) {
    const sql = (yield* RelayDb).$client;
    const token = yield* readThreadVmTrafficAccessToken(
      sql,
      {
        ...identity.scope,
        computeRef: sandboxId,
        operationId: identity.operationId,
      },
      resourceKind,
    );
    return yield* Effect.tryPromise({
      try: async (signal) => {
        const ingress = await inspectE2BThreadVmIngress(
          settings,
          sandboxId,
          identity,
          transport,
          signal,
          token,
        );
        return postProof(
          new URL(ingress.origin),
          proof,
          {
            "E2b-Sandbox-Id": ingress.sandboxId,
            "E2b-Sandbox-Port": "3773",
            "e2b-traffic-access-token": Redacted.value(ingress.trafficAccessToken),
          },
          transport,
          signal,
          path,
        );
      },
      // Transport exceptions and response bodies can contain credentials. Never retain them in errors.
      catch: endpointFailure,
    });
  },
  Effect.mapError((error) => endpointFailure(error)),
);

/** Relay control request, never a user-selected port or URL. The guest verifies the signed proof. */
export const makeE2BThreadVmEndpoint = (
  settings: E2BThreadVmSettings,
  transport: typeof fetch = fetch,
) => ({
  dispatchWorkflow: (
    sandboxId: string,
    identity: E2BThreadVmIdentity & { readonly templateId: string },
    proof: string,
  ) =>
    privateProof(
      settings,
      transport,
      sandboxId,
      identity,
      proof,
      workflowDispatchPath,
      "organization_workflow",
    ).pipe(
      Effect.flatMap((body) =>
        Effect.try({
          try: () => decodeDispatchResponse(body),
          catch: () => new ThreadVmEndpointError(),
        }),
      ),
    ),
  mintCredential: (
    sandboxId: string,
    identity: Pick<RelayThreadVmBootstrap, "scope" | "operationId"> & {
      readonly resourceKind?: "organization_workflow";
    },
    proof: string,
  ) =>
    privateProof(
      settings,
      transport,
      sandboxId,
      identity,
      proof,
      undefined,
      identity.resourceKind,
    ).pipe(
      Effect.flatMap((text) =>
        Effect.try({ try: () => decodeResponse(text), catch: () => new ThreadVmEndpointError() }),
      ),
    ),
});

/** Private status uses the same inspected ingress and signed guest proof as credential minting. */
export const makeE2BThreadVmHealth =
  (settings: E2BThreadVmSettings, transport: typeof fetch = fetch) =>
  (
    sandboxId: string,
    identity: Pick<RelayThreadVmBootstrap, "scope" | "operationId"> & {
      readonly resourceKind?: "organization_workflow";
    },
    proof: string,
  ) =>
    privateProof(
      settings,
      transport,
      sandboxId,
      identity,
      proof,
      EnvironmentHttpApi.groups.connect.endpoints.health.path,
      identity.resourceKind,
    ).pipe(
      Effect.flatMap((text) =>
        Effect.try({
          try: () => decodeHealthResponse(text),
          catch: () => new ThreadVmEndpointError(),
        }),
      ),
    );
