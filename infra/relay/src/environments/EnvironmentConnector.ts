import { WorkflowControlResult, WorkflowVmDispatchBinding } from "@t3tools/contracts/workflows";
import { RelayDb } from "../db.ts";
import { RelaySecretBox } from "../auth/SecretBox.ts";
import { readWorkflowVmBinding } from "../jobs/WorkflowVmBinding.ts";
import {
  makeE2BThreadVmEndpoint,
  WorkflowVmPrivateIngress,
} from "../machines/E2BThreadVmEndpoint.ts";
import { threadVmEndpointOwner } from "../threads/threadVmEndpointOwner.ts";
import * as RepositoryPolicies from "../tenancy/RepositoryPolicies.ts";
import {
  EnvironmentHttpBadRequestError,
  EnvironmentHttpConflictError,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
  EnvironmentId,
  WorkflowOrigin,
} from "@t3tools/contracts";
import { makeEnvironmentHttpApiClient } from "@t3tools/client-runtime/rpc";
import {
  RelayCloudEnvironmentHealthProofPayload,
  RelayCloudDispatchJobProofPayload,
  RelayEnvironmentDispatchJobResponseProofPayload,
  RelayEnvironmentHealthResponse,
  RelayEnvironmentHealthResponseProofPayload,
  RelayEnvironmentMintResponse,
  RelayEnvironmentMintResponseProofPayload,
  RelayCloudMintCredentialProofPayload,
  RelayEnvironmentConnectNotAuthorizedReason,
  type RelayEnvironmentConnectResponse,
  type RelayEnvironmentDispatchJobResponse,
  type RelayEnvironmentStatusResponse,
  type RelayJobId,
} from "@t3tools/contracts/relay";
import {
  normalizeRelayIssuer,
  RELAY_DISPATCH_JOB_REQUEST_TYP,
  RELAY_DISPATCH_JOB_RESPONSE_TYP,
  RELAY_HEALTH_REQUEST_TYP,
  RELAY_HEALTH_RESPONSE_TYP,
  RELAY_MINT_REQUEST_TYP,
  RELAY_MINT_RESPONSE_TYP,
  signRelayJwt,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/unstable/http/FetchHttpClient";
import * as HttpClient from "effect/unstable/http/HttpClient";
import * as HttpClientError from "effect/unstable/http/HttpClientError";

import * as EnvironmentLinks from "./EnvironmentLinks.ts";
import * as ManagedEndpointAllocations from "./ManagedEndpointAllocations.ts";
import * as Machines from "../machines/Machines.ts";
import * as Organizations from "../tenancy/Organizations.ts";
import * as UserDirectory from "../tenancy/UserDirectory.ts";
import * as RelayConfiguration from "../Config.ts";
import { isManagedEndpointHostname } from "../deploymentConfig.ts";

function environmentConnectNotAuthorizedReasonMessage(
  reason: RelayEnvironmentConnectNotAuthorizedReason,
): string {
  switch (reason) {
    case "client_proof_key_thumbprint_missing":
      return "the client proof key thumbprint is missing";
    case "environment_link_not_found":
      return "no active environment link was found";
    case "endpoint_provider_not_managed":
      return "the linked endpoint is not relay-managed";
    case "managed_endpoint_allocation_not_found":
      return "no managed endpoint allocation was found";
    case "managed_endpoint_base_domain_not_configured":
      return "the managed endpoint base domain is not configured";
    case "managed_endpoint_allocation_not_ready":
      return "the managed endpoint allocation is incomplete";
    case "managed_endpoint_hostname_invalid":
      return "the managed endpoint hostname is invalid";
    case "managed_endpoint_mismatch":
      return "the linked endpoint does not match its managed allocation";
  }
}

const EnvironmentConnectorOperation = Schema.Literals(["connect", "status", "dispatch-job"]);
type EnvironmentConnectorOperation = typeof EnvironmentConnectorOperation.Type;

export class EnvironmentConnectNotAuthorized extends Schema.TaggedError<EnvironmentConnectNotAuthorized>()(
  "EnvironmentConnectNotAuthorized",
  {
    environmentId: Schema.String,
    operation: EnvironmentConnectorOperation,
    reason: RelayEnvironmentConnectNotAuthorizedReason,
  },
) {
  override get message(): string {
    return `Environment '${this.environmentId}' is not authorized for ${this.operation}: ${environmentConnectNotAuthorizedReasonMessage(this.reason)}`;
  }
}

export class EnvironmentMintRequestFailed extends Schema.TaggedError<EnvironmentMintRequestFailed>()(
  "EnvironmentMintRequestFailed",
  {
    environmentId: Schema.String,
    operation: EnvironmentConnectorOperation,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Environment '${this.environmentId}' ${this.operation} request failed`;
  }
}

export class EnvironmentMintRequestTimedOut extends Schema.TaggedError<EnvironmentMintRequestTimedOut>()(
  "EnvironmentMintRequestTimedOut",
  {
    environmentId: Schema.String,
    operation: EnvironmentConnectorOperation,
    timeoutMs: Schema.Number,
  },
) {
  override get message(): string {
    return `Environment '${this.environmentId}' ${this.operation} request timed out after ${this.timeoutMs}ms`;
  }
}

export class EnvironmentMintResponseInvalid extends Schema.TaggedError<EnvironmentMintResponseInvalid>()(
  "EnvironmentMintResponseInvalid",
  {
    environmentId: Schema.String,
    operation: EnvironmentConnectorOperation,
  },
) {
  override get message(): string {
    return `Environment '${this.environmentId}' returned an invalid ${this.operation} response`;
  }
}

export type EnvironmentConnectorError =
  | EnvironmentConnectNotAuthorized
  | EnvironmentMintRequestFailed
  | EnvironmentMintRequestTimedOut
  | EnvironmentMintResponseInvalid
  | EnvironmentLinks.EnvironmentLinkLookupPersistenceError
  | Machines.MachinePersistenceError
  | Organizations.OrganizationPersistenceError
  | ManagedEndpointAllocations.ManagedEndpointAllocationPersistenceError;

/**
 * An environment the caller may reach, resolved from either trust path: their
 * own link, or an enrolled machine of the organization they belong to
 * (ADR-0002). The allocation owner key is whichever key the managed endpoint
 * was provisioned under — the user id for personal links, the organization's
 * synthetic owner key for machines.
 */
export interface EnvironmentAccess {
  readonly environmentId: EnvironmentId;
  readonly environmentPublicKey: string;
  readonly endpoint: EnvironmentLinks.RelayLinkedEnvironmentRecord["endpoint"];
  readonly allocationOwnerKey: string;
  readonly source: "link" | "machine";
}

export const ENVIRONMENT_MINT_REQUEST_TIMEOUT_MS = 10_000;
/**
 * Shorter than the mint timeout because dispatch answers inside a relay request
 * that must finish within `RELAY_REQUEST_DEADLINE_MS` (9s) *and* still record
 * the dispatch outcome on the job afterwards. The environment answers as soon
 * as it has accepted the job, so this is a transport budget, not a run budget.
 */
export const ENVIRONMENT_DISPATCH_JOB_REQUEST_TIMEOUT_MS = 5_000;
const ENVIRONMENT_HEALTH_CLOCK_SKEW_MILLIS = 60 * 1_000;

export interface EnvironmentDispatchJobResult {
  readonly accepted: boolean;
  readonly workflowResult?: import("@t3tools/contracts/workflows").WorkflowControlResult;
}

export class EnvironmentConnector extends Context.Service<
  EnvironmentConnector,
  {
    /**
     * Who may reach which environment, without touching it: the caller's own
     * link, or an enrolled machine of their organization. Job dispatch checks
     * this before creating a row, so a job aimed at an environment the caller
     * cannot reach is not a failed job — it is not a job at all.
     */
    readonly resolveAccess: (input: {
      readonly userId: string;
      readonly environmentId: string;
      readonly operation: EnvironmentConnectorOperation;
    }) => Effect.Effect<EnvironmentAccess, EnvironmentConnectorError>;
    readonly connect: (input: {
      readonly userId: string;
      readonly environmentId: string;
      readonly clientProofKeyThumbprint: string;
      readonly deviceId?: string;
    }) => Effect.Effect<RelayEnvironmentConnectResponse, EnvironmentConnectorError>;
    readonly status: (input: {
      readonly userId: string;
      readonly environmentId: string;
      readonly expectedEnvironmentPublicKey?: string;
    }) => Effect.Effect<RelayEnvironmentStatusResponse, EnvironmentConnectorError>;
    readonly dispatchJob: (input: {
      readonly userId?: string | null;
      readonly workflowOrigin?: WorkflowOrigin;
      readonly requestedBy?: string;
      readonly environmentId: string;
      readonly jobId: RelayJobId;
      readonly repositoryCanonicalKey: string;
      readonly baseBranch: string;
      readonly instruction: string;
      readonly workflowControl?: import("@t3tools/contracts/workflows").WorkflowControl;
      readonly workflowVmBinding?: WorkflowVmDispatchBinding;
    }) => Effect.Effect<EnvironmentDispatchJobResult, EnvironmentConnectorError>;
  }
>()("launchpad-relay/environments/EnvironmentConnector") {}

const decodeMintResponseProof = Schema.decodeUnknownEffect(
  RelayEnvironmentMintResponseProofPayload,
);
const decodeHealthResponseProof = Schema.decodeUnknownEffect(
  RelayEnvironmentHealthResponseProofPayload,
);
const decodeDispatchJobResponseProof = Schema.decodeUnknownEffect(
  RelayEnvironmentDispatchJobResponseProofPayload,
);
const isEnvironmentHealthError = Schema.is(
  Schema.Union([
    EnvironmentHttpBadRequestError,
    EnvironmentHttpUnauthorizedError,
    EnvironmentHttpForbiddenError,
    EnvironmentHttpConflictError,
    EnvironmentHttpInternalServerError,
  ]),
);

function environmentHealthRequestFailureMessage(cause: unknown): string {
  return isEnvironmentHealthError(cause)
    ? `Managed endpoint health request failed: ${cause.message}`
    : "Managed endpoint health request failed.";
}

function environmentHealthRequestFailureReason(cause: unknown): string {
  if (isEnvironmentHealthError(cause)) {
    return cause._tag;
  }
  if (HttpClientError.isHttpClientError(cause)) {
    return cause.reason._tag;
  }
  if (Schema.isSchemaError(cause)) {
    return "SchemaError";
  }
  return cause instanceof Error && cause.name ? cause.name : "Unknown";
}

const currentTraceId = Effect.currentSpan.pipe(
  Effect.map((span) => span.traceId),
  Effect.orElseSucceed(() => "unavailable"),
);

const withoutRedirects = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }));

const verifyWithEnvironmentKeys = Effect.fnUntraced(function* <A, E>(input: {
  readonly token: string;
  readonly typ: string;
  readonly issuer: string;
  readonly audience: string;
  readonly nowEpochSeconds: number;
  readonly environmentPublicKeys: ReadonlyArray<string>;
  readonly decodePayload: (input: unknown) => Effect.Effect<A, E>;
}) {
  const { decodePayload, ...rest } = input;
  for (const publicKey of input.environmentPublicKeys) {
    const proof = yield* verifyRelayJwt({ ...rest, publicKey }).pipe(
      Effect.flatMap(decodePayload),
      Effect.option,
    );
    if (Option.isSome(proof)) {
      return proof.value;
    }
    // A linked environment can have rotated keys; try the remaining active keys.
  }
  return null;
});

export function verifyEnvironmentResponse(input: {
  readonly response: RelayEnvironmentMintResponse;
  readonly environmentId: string;
  readonly requestNonce: string;
  readonly clientProofKeyThumbprint: string;
  readonly environmentPublicKeys: ReadonlyArray<string>;
  readonly relayIssuer: string;
  readonly nowEpochSeconds: number;
}) {
  return verifyWithEnvironmentKeys({
    token: input.response.proof,
    typ: RELAY_MINT_RESPONSE_TYP,
    issuer: `t3-env:${input.environmentId}`,
    audience: normalizeRelayIssuer(input.relayIssuer),
    nowEpochSeconds: input.nowEpochSeconds,
    environmentPublicKeys: input.environmentPublicKeys,
    decodePayload: decodeMintResponseProof,
  }).pipe(
    Effect.map(
      (proof) =>
        proof !== null &&
        proof.environmentId === input.environmentId &&
        proof.requestNonce === input.requestNonce &&
        proof.clientProofKeyThumbprint === input.clientProofKeyThumbprint &&
        proof.credential === input.response.credential &&
        Option.match(DateTime.make(input.response.expiresAt), {
          onNone: () => false,
          onSome: (expiresAt) => Math.floor(expiresAt.epochMilliseconds / 1_000) === proof.exp,
        }),
    ),
  );
}

const equalWorkflowResult = Schema.toEquivalence(Schema.UndefinedOr(WorkflowControlResult));

function verifyEnvironmentDispatchJobResponse(input: {
  readonly response: RelayEnvironmentDispatchJobResponse;
  readonly environmentId: string;
  readonly jobId: RelayJobId;
  readonly requestId?: string;
  readonly environmentPublicKeys: ReadonlyArray<string>;
  readonly relayIssuer: string;
  readonly nowEpochSeconds: number;
}) {
  return verifyWithEnvironmentKeys({
    token: input.response.proof,
    typ: RELAY_DISPATCH_JOB_RESPONSE_TYP,
    issuer: `t3-env:${input.environmentId}`,
    audience: normalizeRelayIssuer(input.relayIssuer),
    nowEpochSeconds: input.nowEpochSeconds,
    environmentPublicKeys: input.environmentPublicKeys,
    decodePayload: decodeDispatchJobResponseProof,
  }).pipe(
    Effect.map(
      (proof) =>
        proof !== null &&
        proof.environmentId === input.environmentId &&
        // Legacy acceptance binds to the job; workflow controls additionally
        // bind each signed response to its request nonce.
        proof.jobId === input.jobId &&
        // Only the signed verdict counts, so an unsigned body cannot turn a
        // refusal into an acceptance.
        proof.accepted === input.response.accepted &&
        (input.requestId === undefined || proof.requestId === input.requestId) &&
        equalWorkflowResult(proof.workflowResult, input.response.workflowResult),
    ),
  );
}

export function verifyEnvironmentHealthResponse(input: {
  readonly response: RelayEnvironmentHealthResponse;
  readonly environmentId: string;
  readonly requestNonce: string;
  readonly requestIssuedAt: DateTime.DateTime;
  readonly environmentPublicKeys: ReadonlyArray<string>;
  readonly relayIssuer: string;
  readonly now: DateTime.DateTime;
}) {
  return verifyWithEnvironmentKeys({
    token: input.response.proof,
    typ: RELAY_HEALTH_RESPONSE_TYP,
    issuer: `t3-env:${input.environmentId}`,
    audience: normalizeRelayIssuer(input.relayIssuer),
    nowEpochSeconds: Math.floor(input.now.epochMilliseconds / 1_000),
    environmentPublicKeys: input.environmentPublicKeys,
    decodePayload: decodeHealthResponseProof,
  }).pipe(
    Effect.map((proof) => {
      if (
        proof === null ||
        input.response.environmentId !== input.environmentId ||
        proof.environmentId !== input.environmentId ||
        proof.requestNonce !== input.requestNonce ||
        proof.status !== input.response.status ||
        proof.checkedAt !== input.response.checkedAt ||
        stableStringify(proof.descriptor) !== stableStringify(input.response.descriptor)
      ) {
        return false;
      }
      const checkedAt = DateTime.make(input.response.checkedAt);
      if (Option.isNone(checkedAt)) {
        return false;
      }
      return (
        checkedAt.value.epochMilliseconds >=
          input.requestIssuedAt.epochMilliseconds - ENVIRONMENT_HEALTH_CLOCK_SKEW_MILLIS &&
        checkedAt.value.epochMilliseconds <=
          input.now.epochMilliseconds + ENVIRONMENT_HEALTH_CLOCK_SKEW_MILLIS
      );
    }),
  );
}

const make = Effect.gen(function* () {
  const db = yield* Effect.serviceOption(RelayDb);
  const box = yield* Effect.serviceOption(RelaySecretBox);
  const workflowIngress = yield* WorkflowVmPrivateIngress;
  const repositoryPolicies = yield* RepositoryPolicies.RepositoryPolicyControl;
  const links = yield* EnvironmentLinks.EnvironmentLinks;
  const allocations = yield* ManagedEndpointAllocations.ManagedEndpointAllocations;
  const machines = yield* Machines.Machines;
  const organizations = yield* Organizations.Organizations;
  const userDirectory = yield* UserDirectory.UserDirectory;
  const settings = yield* RelayConfiguration.RelayConfiguration;
  const httpClient = yield* HttpClient.HttpClient;
  const crypto = yield* Crypto.Crypto;
  const relayIssuer = normalizeRelayIssuer(settings.relayIssuer);
  const makeEnvironmentClient = (httpBaseUrl: string) =>
    makeEnvironmentHttpApiClient(httpBaseUrl).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
  const machineAccess = Effect.fn("relay.environment_connector.machine_access")(function* (input: {
    readonly userId: string;
    readonly environmentId: string;
    readonly operation: EnvironmentConnectorOperation;
  }) {
    const machine = yield* machines.getActiveByEnvironmentId({
      environmentId: input.environmentId,
    });
    const identity = machine === null ? null : Machines.enrolledMachineIdentity(machine);
    if (machine !== null && identity !== null) {
      const membership = yield* organizations.getMembershipForUser({ userId: input.userId });
      if (
        membership !== null &&
        membership.organization.organizationId === machine.organizationId
      ) {
        return {
          environmentId: EnvironmentId.make(identity.environmentId),
          environmentPublicKey: identity.environmentPublicKey,
          endpoint: identity.endpoint,
          allocationOwnerKey: Machines.machineEndpointOwnerKey(machine.organizationId),
          source: "machine",
        } satisfies EnvironmentAccess;
      }
    }
    // Someone else's machine reads exactly like no link at all: telling a
    // non-member an executor exists would leak the fleet one 403 at a time.
    return yield* new EnvironmentConnectNotAuthorized({
      environmentId: input.environmentId,
      operation: input.operation,
      reason: "environment_link_not_found",
    });
  });

  /**
   * The link leg fetches its allocation concurrently because the owner key is
   * the caller; the machine leg has to resolve the machine before it knows
   * which organization's allocation to load.
   */
  const resolveAccessAndAllocation = Effect.fn(
    "relay.environment_connector.resolve_access_and_allocation",
  )(function* (input: {
    readonly userId: string;
    readonly environmentId: string;
    readonly operation: EnvironmentConnectorOperation;
  }) {
    const { link, userAllocation } = yield* Effect.all(
      {
        link: links.getForUser({ userId: input.userId, environmentId: input.environmentId }),
        userAllocation: allocations.get({
          userId: input.userId,
          environmentId: input.environmentId,
        }),
      },
      { concurrency: 2 },
    );
    if (link) {
      return {
        access: {
          environmentId: link.environmentId,
          environmentPublicKey: link.environmentPublicKey,
          endpoint: link.endpoint,
          allocationOwnerKey: input.userId,
          source: "link",
        } satisfies EnvironmentAccess,
        allocation: userAllocation,
      };
    }
    const access = yield* machineAccess(input);
    const allocation = yield* allocations.get({
      userId: access.allocationOwnerKey,
      environmentId: input.environmentId,
    });
    return { access, allocation };
  });

  const resolveAccess = Effect.fn("relay.environment_connector.resolve_access")(function* (input: {
    readonly userId: string;
    readonly environmentId: string;
    readonly operation: EnvironmentConnectorOperation;
  }) {
    const { access } = yield* resolveAccessAndAllocation(input);
    return access;
  });

  const resolveManagedEndpoint = Effect.fn("relay.environment_connector.resolve_managed_endpoint")(
    function* (input: {
      readonly operation: EnvironmentConnectorOperation;
      readonly link: EnvironmentAccess;
      readonly allocation: ManagedEndpointAllocations.ManagedEndpointAllocation | null;
    }) {
      if (input.link.endpoint.providerKind !== "cloudflare_tunnel") {
        yield* Effect.annotateCurrentSpan({
          "relay.authorization.endpoint_provider_kind": input.link.endpoint.providerKind,
        });
        return yield* new EnvironmentConnectNotAuthorized({
          environmentId: input.link.environmentId,
          operation: input.operation,
          reason: "endpoint_provider_not_managed",
        });
      }
      if (!input.allocation) {
        return yield* new EnvironmentConnectNotAuthorized({
          environmentId: input.link.environmentId,
          operation: input.operation,
          reason: "managed_endpoint_allocation_not_found",
        });
      }
      const allocationAttributes = {
        "relay.authorization.allocation_hostname": input.allocation.hostname,
        "relay.authorization.allocation_has_ready_at": input.allocation.readyAt !== null,
        "relay.authorization.allocation_has_tunnel_id": input.allocation.tunnelId !== null,
        "relay.authorization.allocation_has_dns_record_id": input.allocation.dnsRecordId !== null,
      } as const;
      if (!settings.managedEndpointBaseDomain) {
        yield* Effect.annotateCurrentSpan(allocationAttributes);
        return yield* new EnvironmentConnectNotAuthorized({
          environmentId: input.link.environmentId,
          operation: input.operation,
          reason: "managed_endpoint_base_domain_not_configured",
        });
      }
      if (
        input.allocation.readyAt === null ||
        input.allocation.tunnelId === null ||
        input.allocation.dnsRecordId === null
      ) {
        yield* Effect.annotateCurrentSpan(allocationAttributes);
        return yield* new EnvironmentConnectNotAuthorized({
          environmentId: input.link.environmentId,
          operation: input.operation,
          reason: "managed_endpoint_allocation_not_ready",
        });
      }
      if (
        !isManagedEndpointHostname(input.allocation.hostname, settings.managedEndpointBaseDomain)
      ) {
        yield* Effect.annotateCurrentSpan({
          ...allocationAttributes,
          "relay.authorization.managed_endpoint_base_domain": settings.managedEndpointBaseDomain,
        });
        return yield* new EnvironmentConnectNotAuthorized({
          environmentId: input.link.environmentId,
          operation: input.operation,
          reason: "managed_endpoint_hostname_invalid",
        });
      }
      const endpoint = ManagedEndpointAllocations.resolveReadyManagedEndpoint({
        allocation: input.allocation,
        baseDomain: settings.managedEndpointBaseDomain,
      });
      if (
        endpoint === null ||
        endpoint.httpBaseUrl !== input.link.endpoint.httpBaseUrl ||
        endpoint.wsBaseUrl !== input.link.endpoint.wsBaseUrl
      ) {
        yield* Effect.annotateCurrentSpan({
          ...allocationAttributes,
          "relay.authorization.linked_http_base_url": input.link.endpoint.httpBaseUrl,
          "relay.authorization.linked_ws_base_url": input.link.endpoint.wsBaseUrl,
          ...(endpoint
            ? {
                "relay.authorization.resolved_http_base_url": endpoint.httpBaseUrl,
                "relay.authorization.resolved_ws_base_url": endpoint.wsBaseUrl,
              }
            : {}),
        });
        return yield* new EnvironmentConnectNotAuthorized({
          environmentId: input.link.environmentId,
          operation: input.operation,
          reason: "managed_endpoint_mismatch",
        });
      }
      return endpoint;
    },
  );

  return EnvironmentConnector.of({
    resolveAccess,
    status: Effect.fn("relay.environment_connector.status")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.environment_id": input.environmentId,
        "relay.operation": "status",
      });
      const { access: link, allocation } = yield* resolveAccessAndAllocation({
        userId: input.userId,
        environmentId: input.environmentId,
        operation: "status",
      });
      if (
        input.expectedEnvironmentPublicKey !== undefined &&
        link.environmentPublicKey !== input.expectedEnvironmentPublicKey
      )
        return yield* new EnvironmentMintResponseInvalid({
          environmentId: input.environmentId,
          operation: "status",
        });
      const endpoint = yield* resolveManagedEndpoint({
        operation: "status",
        link,
        allocation,
      });
      const now = yield* DateTime.now;
      const expiresAt = DateTime.add(now, { minutes: 2 });
      const nonce = yield* crypto.randomUUIDv4.pipe(
        Effect.mapError(
          (cause) =>
            new EnvironmentMintRequestFailed({
              environmentId: input.environmentId,
              operation: "status",
              cause,
            }),
        ),
      );
      const payload = {
        iss: relayIssuer,
        aud: `t3-env:${link.environmentId}`,
        sub: input.userId,
        jti: yield* crypto.randomUUIDv4.pipe(
          Effect.mapError(
            (cause) =>
              new EnvironmentMintRequestFailed({
                environmentId: input.environmentId,
                operation: "status",
                cause,
              }),
          ),
        ),
        iat: Math.floor(now.epochMilliseconds / 1_000),
        exp: Math.floor(expiresAt.epochMilliseconds / 1_000),
        environmentId: link.environmentId,
        nonce,
        scope: ["environment:status"],
      } satisfies RelayCloudEnvironmentHealthProofPayload;
      const proof = yield* signRelayJwt({
        privateKey: Redacted.value(settings.cloudMintPrivateKey),
        typ: RELAY_HEALTH_REQUEST_TYP,
        payload,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new EnvironmentMintRequestFailed({
              environmentId: input.environmentId,
              operation: "status",
              cause,
            }),
        ),
      );
      const checkedAt = DateTime.formatIso(now);
      const traceId = yield* currentTraceId;
      const environmentClient = yield* makeEnvironmentClient(endpoint.httpBaseUrl);
      const responseOption = yield* environmentClient.connect.health({ payload: { proof } }).pipe(
        withoutRedirects,
        Effect.match({
          onFailure: (cause) => ({ _tag: "Failure" as const, cause }),
          onSuccess: (response) => ({ _tag: "Success" as const, response }),
        }),
        Effect.timeoutOption(Duration.millis(ENVIRONMENT_MINT_REQUEST_TIMEOUT_MS)),
      );
      if (Option.isNone(responseOption)) {
        yield* Effect.annotateCurrentSpan({
          "relay.environment_health.outcome": "timeout",
          "relay.environment_health.trace_id": traceId,
        });
        yield* Effect.logWarning("Managed endpoint health request timed out", {
          environmentId: link.environmentId,
          endpoint: endpoint.httpBaseUrl,
          traceId,
        });
        return {
          environmentId: link.environmentId,
          endpoint,
          status: "offline" as const,
          checkedAt,
          error: "Managed endpoint health request timed out.",
          traceId,
        };
      }
      if (responseOption.value._tag === "Failure") {
        const failureReason = environmentHealthRequestFailureReason(responseOption.value.cause);
        yield* Effect.annotateCurrentSpan({
          "relay.environment_health.outcome": "failure",
          "relay.environment_health.failure_reason": failureReason,
          "relay.environment_health.trace_id": traceId,
        });
        yield* Effect.logWarning("Managed endpoint health request failed", {
          environmentId: link.environmentId,
          endpoint: endpoint.httpBaseUrl,
          failureReason,
          traceId,
        });
        return {
          environmentId: link.environmentId,
          endpoint,
          status: "offline" as const,
          checkedAt,
          error: environmentHealthRequestFailureMessage(responseOption.value.cause),
          traceId,
        };
      }
      const decoded = responseOption.value.response;
      const verified = yield* verifyEnvironmentHealthResponse({
        response: decoded,
        environmentId: input.environmentId,
        requestNonce: nonce,
        requestIssuedAt: now,
        environmentPublicKeys: [link.environmentPublicKey],
        relayIssuer,
        now: yield* DateTime.now,
      });
      if (!verified) {
        return yield* new EnvironmentMintResponseInvalid({
          environmentId: input.environmentId,
          operation: "status",
        });
      }
      return {
        environmentId: link.environmentId,
        endpoint,
        status: "online" as const,
        checkedAt: decoded.checkedAt,
        descriptor: decoded.descriptor,
      };
    }),
    connect: Effect.fn("relay.environment_connector.connect")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.environment_id": input.environmentId,
        "relay.operation": "connect",
        "relay.connect.has_device_id": input.deviceId !== undefined,
        ...(input.deviceId ? { "relay.mobile.device_id": input.deviceId } : {}),
      });
      if (input.clientProofKeyThumbprint.trim().length === 0) {
        return yield* new EnvironmentConnectNotAuthorized({
          environmentId: input.environmentId,
          operation: "connect",
          reason: "client_proof_key_thumbprint_missing",
        });
      }
      const { access: link, allocation } = yield* resolveAccessAndAllocation({
        userId: input.userId,
        environmentId: input.environmentId,
        operation: "connect",
      });
      const endpoint = yield* resolveManagedEndpoint({
        operation: "connect",
        link,
        allocation,
      });
      // A personal link may predate organization enrollment. It cannot bypass
      // membership or the policy handshake required before minting shared access.
      const machine = yield* machines.getActiveByEnvironmentId({
        environmentId: input.environmentId,
      });
      if (machine !== null) {
        yield* machineAccess({ ...input, operation: "connect" });
        yield* repositoryPolicies
          .synchronize({
            organizationId: machine.organizationId,
            environmentId: input.environmentId,
            publicKey: link.environmentPublicKey,
            url: endpoint.httpBaseUrl,
          })
          .pipe(
            Effect.timeout(Duration.millis(ENVIRONMENT_MINT_REQUEST_TIMEOUT_MS)),
            Effect.mapError(
              (cause) =>
                new EnvironmentMintRequestFailed({
                  environmentId: input.environmentId,
                  operation: "connect",
                  cause,
                }),
            ),
          );
      }
      // Resolved per connect rather than stored: the environment keeps the
      // name for the life of the session it mints, and the next connect
      // picks up a renamed profile. Lookup failures degrade to no name.
      const identity = (yield* userDirectory.lookup({ userIds: [input.userId] })).get(input.userId);
      const now = yield* DateTime.now;
      const expiresAt = DateTime.add(now, { minutes: 2 });
      const nonce = yield* crypto.randomUUIDv4.pipe(
        Effect.mapError(
          (cause) =>
            new EnvironmentMintRequestFailed({
              environmentId: input.environmentId,
              operation: "connect",
              cause,
            }),
        ),
      );
      const payload = {
        iss: relayIssuer,
        aud: `t3-env:${link.environmentId}`,
        sub: input.userId,
        jti: yield* crypto.randomUUIDv4.pipe(
          Effect.mapError(
            (cause) =>
              new EnvironmentMintRequestFailed({
                environmentId: input.environmentId,
                operation: "connect",
                cause,
              }),
          ),
        ),
        iat: Math.floor(now.epochMilliseconds / 1_000),
        exp: Math.floor(expiresAt.epochMilliseconds / 1_000),
        environmentId: link.environmentId,
        clientProofKeyThumbprint: input.clientProofKeyThumbprint,
        cnf: { jkt: input.clientProofKeyThumbprint },
        ...(input.deviceId ? { deviceId: input.deviceId } : {}),
        ...(identity?.displayName ? { name: identity.displayName } : {}),
        ...(identity?.imageUrl ? { picture: identity.imageUrl } : {}),
        ...(identity?.email ? { email: identity.email } : {}),
        nonce,
        scope: ["environment:connect"],
      } satisfies RelayCloudMintCredentialProofPayload;
      const proof = yield* signRelayJwt({
        privateKey: Redacted.value(settings.cloudMintPrivateKey),
        typ: RELAY_MINT_REQUEST_TYP,
        payload,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new EnvironmentMintRequestFailed({
              environmentId: input.environmentId,
              operation: "connect",
              cause,
            }),
        ),
      );
      const environmentClient = yield* makeEnvironmentClient(endpoint.httpBaseUrl);
      const decoded = yield* environmentClient.connect
        .t3MintCredential({ payload: { proof } })
        .pipe(
          withoutRedirects,
          Effect.mapError(
            (cause) =>
              new EnvironmentMintRequestFailed({
                environmentId: input.environmentId,
                operation: "connect",
                cause,
              }),
          ),
          Effect.timeoutOption(Duration.millis(ENVIRONMENT_MINT_REQUEST_TIMEOUT_MS)),
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  new EnvironmentMintRequestTimedOut({
                    environmentId: input.environmentId,
                    operation: "connect",
                    timeoutMs: ENVIRONMENT_MINT_REQUEST_TIMEOUT_MS,
                  }),
                ),
              onSome: Effect.succeed,
            }),
          ),
        );
      const verified = yield* verifyEnvironmentResponse({
        response: decoded,
        environmentId: input.environmentId,
        requestNonce: nonce,
        clientProofKeyThumbprint: input.clientProofKeyThumbprint,
        environmentPublicKeys: [link.environmentPublicKey],
        relayIssuer,
        nowEpochSeconds: Math.floor(now.epochMilliseconds / 1_000),
      });
      if (!verified) {
        return yield* new EnvironmentMintResponseInvalid({
          environmentId: input.environmentId,
          operation: "connect",
        });
      }
      return {
        environmentId: link.environmentId,
        endpoint,
        credential: decoded.credential,
        expiresAt: decoded.expiresAt,
      };
    }),
    dispatchJob: Effect.fn("relay.environment_connector.dispatch_job")(function* (input) {
      const origin = input.workflowOrigin;
      const jobOrigin = origin?.kind === "manual" ? undefined : origin;
      if (
        (!input.workflowControl && (origin !== undefined || !input.userId)) ||
        (jobOrigin &&
          (!input.workflowControl ||
            jobOrigin.organizationId !== input.workflowControl.organizationId ||
            jobOrigin.repositoryId !== input.workflowControl.repositoryId ||
            (input.workflowControl.operation === "start" &&
              jobOrigin.workflowId !== input.workflowControl.workflow.workflowId))) ||
        (!jobOrigin && !input.userId && origin?.kind !== "manual")
      )
        return yield* new EnvironmentMintResponseInvalid({
          environmentId: input.environmentId,
          operation: "dispatch-job",
        });
      const subject = jobOrigin
        ? (input.workflowVmBinding?.threadId ?? `workflow:${input.jobId}`)
        : (input.requestedBy ?? input.userId ?? (origin?.kind === "manual" ? origin.userId : ""));
      yield* Effect.annotateCurrentSpan({
        "relay.environment_id": input.environmentId,
        "relay.operation": "dispatch-job",
        "relay.job_id": input.jobId,
      });
      const vm = input.workflowVmBinding;
      const mapDeliveryFailure = (cause: unknown) =>
        new EnvironmentMintRequestFailed({
          environmentId: input.environmentId,
          operation: "dispatch-job",
          cause,
        });
      const destination = yield* vm
        ? Effect.gen(function* () {
            const control = input.workflowControl;
            if (
              Option.isNone(db) ||
              !control ||
              vm.environmentId !== input.environmentId ||
              vm.jobId !== input.jobId ||
              vm.organizationId !== control.organizationId ||
              vm.repositoryId !== control.repositoryId ||
              vm.projectId !== control.projectId
            )
              return yield* new EnvironmentMintResponseInvalid({
                environmentId: input.environmentId,
                operation: "dispatch-job",
              });
            const resolved = yield* readWorkflowVmBinding(db.value.$client, vm).pipe(
              Effect.mapError(
                (cause) =>
                  new EnvironmentMintRequestFailed({
                    environmentId: input.environmentId,
                    operation: "dispatch-job",
                    cause,
                  }),
              ),
            );
            if (
              !Schema.toEquivalence(WorkflowVmDispatchBinding)(resolved.binding, vm) ||
              resolved.snapshot.canonicalKey !== input.repositoryCanonicalKey ||
              resolved.snapshot.branch !== input.baseBranch
            )
              return yield* new EnvironmentMintResponseInvalid({
                environmentId: input.environmentId,
                operation: "dispatch-job",
              });
            if (!workflowIngress) {
              const allocation = yield* allocations.get({
                userId: threadVmEndpointOwner(vm.allocationId),
                environmentId: vm.environmentId,
              });
              const endpoint =
                allocation &&
                ManagedEndpointAllocations.resolveReadyManagedEndpoint({
                  allocation,
                  baseDomain: settings.managedEndpointBaseDomain,
                });
              if (
                !endpoint ||
                allocation.origin?.localHttpHost !== "127.0.0.1" ||
                allocation.origin.localHttpPort !== 3773
              )
                return yield* new EnvironmentConnectNotAuthorized({
                  environmentId: input.environmentId,
                  operation: "dispatch-job",
                  reason: "managed_endpoint_allocation_not_ready",
                });
              const client = yield* makeEnvironmentClient(endpoint.httpBaseUrl);
              return {
                environmentId: vm.environmentId,
                environmentPublicKey: resolved.environmentPublicKey,
                deliver: (proof: string) =>
                  client.connect
                    .t3WorkflowJob({ payload: { proof } })
                    .pipe(withoutRedirects, Effect.mapError(mapDeliveryFailure)),
              };
            }
            if (Option.isNone(box))
              return yield* new EnvironmentMintResponseInvalid({
                environmentId: input.environmentId,
                operation: "dispatch-job",
              });
            const endpoint = makeE2BThreadVmEndpoint(workflowIngress);
            return {
              environmentId: vm.environmentId,
              environmentPublicKey: resolved.environmentPublicKey,
              deliver: (proof: string) =>
                endpoint
                  .dispatchWorkflow(
                    resolved.sandboxId,
                    {
                      operationId: vm.operationId,
                      templateId: resolved.templateId,
                      scope: {
                        allocationId: vm.allocationId,
                        threadId: vm.threadId,
                        generation: vm.generation,
                        repositoryId: vm.repositoryId,
                      },
                    },
                    proof,
                  )
                  .pipe(
                    Effect.provideService(RelayDb, db.value),
                    Effect.provideService(RelaySecretBox, box.value),
                    Effect.mapError(mapDeliveryFailure),
                  ),
            };
          })
        : Effect.gen(function* () {
            const { access: link, allocation } = yield* input.workflowControl === undefined
              ? resolveAccessAndAllocation({
                  userId: input.userId!,
                  environmentId: input.environmentId,
                  operation: "dispatch-job",
                })
              : Effect.gen(function* () {
                  const machine = yield* machines.getActiveByEnvironmentId({
                    environmentId: input.environmentId,
                  });
                  const identity =
                    machine === null ? null : Machines.enrolledMachineIdentity(machine);
                  if (
                    machine === null ||
                    identity === null ||
                    machine.organizationId !== input.workflowControl!.organizationId
                  ) {
                    return yield* new EnvironmentConnectNotAuthorized({
                      environmentId: input.environmentId,
                      operation: "dispatch-job",
                      reason: "environment_link_not_found",
                    });
                  }
                  const access = {
                    environmentId: EnvironmentId.make(identity.environmentId),
                    environmentPublicKey: identity.environmentPublicKey,
                    endpoint: identity.endpoint,
                    allocationOwnerKey: Machines.machineEndpointOwnerKey(machine.organizationId),
                    source: "machine",
                  } satisfies EnvironmentAccess;
                  const allocation = yield* allocations.get({
                    userId: access.allocationOwnerKey,
                    environmentId: input.environmentId,
                  });
                  return { access, allocation };
                });
            const endpoint = yield* resolveManagedEndpoint({
              operation: "dispatch-job",
              link,
              allocation,
            });
            const client = yield* makeEnvironmentClient(endpoint.httpBaseUrl);
            return {
              environmentId: link.environmentId,
              environmentPublicKey: link.environmentPublicKey,
              deliver: (proof: string) =>
                (input.workflowControl === undefined
                  ? client.connect.t3DispatchJob({ payload: { proof } })
                  : client.connect.t3WorkflowJob({ payload: { proof } })
                ).pipe(withoutRedirects, Effect.mapError(mapDeliveryFailure)),
            };
          });
      const now = yield* DateTime.now;
      const expiresAt = DateTime.add(now, { minutes: 2 });
      const payload = {
        iss: relayIssuer,
        aud: `t3-env:${destination.environmentId}`,
        sub: subject,
        ...(origin === undefined ? {} : { workflowOrigin: origin }),
        ...(input.requestedBy === undefined ? {} : { requestedBy: input.requestedBy }),
        ...(vm === undefined ? {} : { workflowVmBinding: vm }),
        jti: yield* crypto.randomUUIDv4.pipe(
          Effect.mapError(
            (cause) =>
              new EnvironmentMintRequestFailed({
                environmentId: input.environmentId,
                operation: "dispatch-job",
                cause,
              }),
          ),
        ),
        iat: Math.floor(now.epochMilliseconds / 1_000),
        exp: Math.floor(expiresAt.epochMilliseconds / 1_000),
        environmentId: destination.environmentId,
        jobId: input.jobId,
        repositoryCanonicalKey: input.repositoryCanonicalKey,
        baseBranch: input.baseBranch,
        instruction: input.instruction,
        ...(input.workflowControl === undefined ? {} : { workflowControl: input.workflowControl }),
      } satisfies RelayCloudDispatchJobProofPayload;
      const proof = yield* signRelayJwt({
        privateKey: Redacted.value(settings.cloudMintPrivateKey),
        typ: RELAY_DISPATCH_JOB_REQUEST_TYP,
        payload,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new EnvironmentMintRequestFailed({
              environmentId: input.environmentId,
              operation: "dispatch-job",
              cause,
            }),
        ),
      );
      // Returns when the environment has *accepted* the job, never when the job
      // is done: a run takes minutes and this request has seconds.
      const decoded = yield* destination.deliver(proof).pipe(
        Effect.timeoutOption(Duration.millis(ENVIRONMENT_DISPATCH_JOB_REQUEST_TIMEOUT_MS)),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new EnvironmentMintRequestTimedOut({
                  environmentId: input.environmentId,
                  operation: "dispatch-job",
                  timeoutMs: ENVIRONMENT_DISPATCH_JOB_REQUEST_TIMEOUT_MS,
                }),
              ),
            onSome: Effect.succeed,
          }),
        ),
      );
      const verified = yield* verifyEnvironmentDispatchJobResponse({
        response: decoded,
        environmentId: input.environmentId,
        jobId: input.jobId,
        environmentPublicKeys: [destination.environmentPublicKey],
        ...(input.workflowControl === undefined ? {} : { requestId: payload.jti }),
        relayIssuer,
        nowEpochSeconds: Math.floor(now.epochMilliseconds / 1_000),
      });
      if (!verified) {
        return yield* new EnvironmentMintResponseInvalid({
          environmentId: input.environmentId,
          operation: "dispatch-job",
        });
      }
      return {
        accepted: decoded.accepted,
        ...(decoded.workflowResult === undefined ? {} : { workflowResult: decoded.workflowResult }),
      };
    }),
  });
});

export const layer = Layer.effect(EnvironmentConnector, make);
