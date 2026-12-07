import * as UserDirectory from "../tenancy/UserDirectory.ts";
import * as HttpServer from "effect/unstable/http/HttpServer";
import {
  WORKFLOW_LINEAR_CALLBACK_PATH,
  RelayClientAuth,
  RelayClientPrincipal,
  type RelayClientDeviceRecord,
} from "@t3tools/contracts/relay";
import * as EnvironmentLinker from "../environments/EnvironmentLinker.ts";
import * as RelayTokens from "../auth/RelayTokens.ts";
import * as Devices from "../agentActivity/Devices.ts";
import * as NodeCrypto from "node:crypto";
import { createClerkClient, verifyToken } from "@clerk/backend";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Context from "effect/Context";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as Etag from "effect/unstable/http/Etag";
import * as HttpRouter from "effect/unstable/http/HttpRouter";
import * as HttpServerRequest from "effect/unstable/http/HttpServerRequest";
import * as HttpServerResponse from "effect/unstable/http/HttpServerResponse";
import * as HttpApi from "effect/unstable/httpapi/HttpApi";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  RelayEnvironmentAuth,
  RelayEnvironmentPrincipal,
  RelayApi,
  RelayJobId,
} from "@t3tools/contracts/relay";
import { RELAY_MANAGED_TUNNEL_RECOVERY_TYP, signRelayJwt } from "@t3tools/shared/relayJwt";

import {
  dispatchJobRecord,
  ENVIRONMENT_REJECTED_JOB_DETAIL,
  readJobForUser,
  RELAY_HTTP_ROUTER_CONFIG,
  RELAY_REQUEST_DEADLINE_MS,
  RELAY_CHECKPOINT_REQUEST_DEADLINE_MS,
  RELAY_MOVE_REQUEST_DEADLINE_MS,
  clientApi,
  relayCors,
  relayDocsRedirectRoute,
  relayEnvironmentAuthLayer,
  relayNotFoundRoute,
  recoverEnvironmentTunnelRecord,
  registerEnvironmentTunnelRecovery,
  relayDpopFailureReason,
  revokeEnvironmentLinkRecord,
  serverApi,
  traceRelayHttpRequestWith,
  unlinkEnvironmentRecord,
  verifyRelayClientBearerToken,
  verifyEnvironmentTunnelRecoveryProof,
  withoutCapturedParentSpan,
} from "./Api.ts";
import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import * as EnvironmentConnector from "../environments/EnvironmentConnector.ts";
import * as EnvironmentCredentials from "../environments/EnvironmentCredentials.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as Jobs from "../jobs/Jobs.ts";
import * as ManagedEndpointAllocations from "../environments/ManagedEndpointAllocations.ts";
import * as ManagedEndpointProvider from "../environments/ManagedEndpointProvider.ts";
import * as Machines from "../machines/Machines.ts";
import * as Organizations from "../tenancy/Organizations.ts";
import * as Repositories from "../tenancy/Repositories.ts";
import * as AgentActivityPublisher from "../agentActivity/AgentActivityPublisher.ts";
import * as EnvironmentPublishSignatures from "../environments/EnvironmentPublishSignatures.ts";

vi.mock("@clerk/backend", () => ({
  createClerkClient: vi.fn(),
  verifyToken: vi.fn(),
}));

const relaySettings: RelayConfiguration.RelayConfiguration["Service"] = {
  relayIssuer: "https://relay.example.test",
  apns: {
    teamId: "apns-team",
    keyId: "apns-key",
    privateKey: Redacted.make("apns-private-key"),
    bundleId: "com.example.t3",
    environment: "sandbox",
  },
  clerkSecretKey: Redacted.make("clerk-secret-key"),
  clerkPublishableKey: "pk_test_test",
  clerkJwtAudience: "t3-code-relay",
  apnsDeliveryJobSigningSecret: Redacted.make("apns-delivery-secret"),
  cloudMintPrivateKey: Redacted.make("cloud-mint-private-key"),
  cloudMintPublicKey: "cloud-mint-public-key",
  github: undefined,
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
};

describe("device listing compatibility", () => {
  it.effect("keeps v1 iOS-only while v2 returns every platform for the same account", () => {
    const iphone: RelayClientDeviceRecord = {
      deviceId: "iphone",
      label: "iPhone",
      platform: "ios",
      iosMajorVersion: 18,
      appVersion: "1.0.0",
      notifications: {
        enabled: true,
        notifyOnApproval: true,
        notifyOnInput: true,
        notifyOnCompletion: true,
        notifyOnFailure: true,
      },
      liveActivities: { enabled: true },
      updatedAt: "2026-09-09T00:00:00.000Z",
    };
    const android: RelayClientDeviceRecord = {
      ...iphone,
      deviceId: "android",
      label: "Android",
      platform: "android",
      iosMajorVersion: null,
      androidApiLevel: 36,
    };
    const handlers = clientApi.pipe(
      Layer.provide(
        Layer.succeed(UserDirectory.UserDirectory, {
          lookup: ({ userIds }) => {
            expect(userIds).toEqual(["user-1"]);
            return Effect.succeed(
              new Map([
                ["user-1", { displayName: "Stefan", imageUrl: null, email: "stefan@example.com" }],
              ]),
            );
          },
        }),
      ),
      HttpRouter.provideRequest(
        Layer.mergeAll(
          Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {}),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(RelayDb.RelayTransactions, {}),
        ),
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
          NodeCryptoLayer.layer,
          Layer.mock(RelayTokens.RelayTokens, { resolveDpopAccessTokenScopes: () => null }),
          Layer.mock(EnvironmentLinker.EnvironmentLinker, {}),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(Machines.Machines, {}),
          Layer.mock(Organizations.Organizations, {}),
          Layer.mock(Devices.Devices, {
            listForUser: ({ userId }) => {
              expect(userId).toBe("user-1");
              return Effect.succeed([iphone, android]);
            },
          }),
        ),
      ),
      Layer.provideMerge(
        Layer.succeed(RelayClientAuth, {
          clientBearer: (effect) =>
            Effect.provideService(effect, RelayClientPrincipal, {
              userId: "user-1",
              token: "test-token",
            }),
        }),
      ),
    );
    return Effect.gen(function* () {
      const app = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.client)).pipe(
              Layer.provide(handlers),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        ),
        (app) => Effect.promise(() => app.dispose()),
      );
      const identityResponse = yield* Effect.promise(() =>
        app.handler(
          new Request("https://relay.example.test/v1/client/identity?userId=someone-else", {
            headers: { authorization: "Bearer test-token" },
          }),
        ),
      );
      expect(identityResponse.status).toBe(200);
      expect(yield* Effect.promise(() => identityResponse.json())).toEqual({
        userId: "user-1",
        displayName: "Stefan",
        imageUrl: null,
        email: "stefan@example.com",
      });
      for (const [version, devices] of [
        ["v1", [iphone]],
        ["v2", [iphone, android]],
      ] as const) {
        const response = yield* Effect.promise(() =>
          app.handler(
            new Request(`https://relay.example.test/${version}/client/devices`, {
              headers: { authorization: "Bearer test-token" },
            }),
          ),
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(yield* Effect.promise(() => response.json())).toEqual({ devices });
      }
    }).pipe(Effect.scoped);
  });
});

describe("relay client authentication", () => {
  it.effect("preserves the existing Clerk session JWT path", () =>
    Effect.gen(function* () {
      vi.mocked(verifyToken).mockResolvedValue({
        sub: "user_session",
        aud: relaySettings.clerkJwtAudience,
      } as never);

      expect(yield* verifyRelayClientBearerToken(relaySettings, "session-token")).toEqual({
        sub: "user_session",
        mode: "clerk_session_bearer",
      });
      expect(verifyToken).toHaveBeenCalledWith("session-token", {
        secretKey: "clerk-secret-key",
        audience: relaySettings.clerkJwtAudience,
      });
      expect(createClerkClient).not.toHaveBeenCalled();
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          vi.mocked(verifyToken).mockReset();
          vi.mocked(createClerkClient).mockReset();
        }),
      ),
    ),
  );

  it.effect("falls back to Clerk OAuth token verification for the headless CLI", () =>
    Effect.gen(function* () {
      vi.mocked(verifyToken).mockRejectedValue(new Error("not a session JWT"));
      vi.mocked(createClerkClient).mockReturnValue({
        authenticateRequest: vi.fn().mockResolvedValue({
          isAuthenticated: true,
          toAuth: () => ({ userId: "user_oauth" }),
        }),
      } as never);

      expect(yield* verifyRelayClientBearerToken(relaySettings, "oauth-token")).toEqual({
        sub: "user_oauth",
        mode: "clerk_oauth_bearer",
      });
      expect(createClerkClient).toHaveBeenCalledWith({
        secretKey: "clerk-secret-key",
        publishableKey: "pk_test_test",
      });
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          vi.mocked(verifyToken).mockReset();
          vi.mocked(createClerkClient).mockReset();
        }),
      ),
    ),
  );
});

describe("relay DPoP failure mapping", () => {
  it("maps verifier failures to safe client-facing categories", () => {
    const mappings = [
      ["time_window", "time_window"],
      ["key_mismatch", "key_mismatch"],
      ["method_mismatch", "request_mismatch"],
      ["url_mismatch", "request_mismatch"],
      ["access_token_hash_mismatch", "token_mismatch"],
      ["replayed", "replay"],
      ["missing_proof", "invalid_proof"],
      ["malformed_proof", "invalid_proof"],
      ["invalid_signature", "invalid_proof"],
      ["invalid_proof", "invalid_proof"],
    ] as const;

    for (const [code, expected] of mappings) {
      expect(relayDpopFailureReason(code)).toBe(expected);
    }
  });
});

const workflowVmRoutes = [
  "attempt",
  "review-secrets",
  "publishing",
  "follow-up/ready",
  "follow-up/environment",
  "follow-up-publishing",
] as const;

describe("relay environment authentication", () => {
  it.effect.each(workflowVmRoutes)(
    "authorizes only the assigned VM thread's workflow/%s requests",
    (endpoint) => {
      const principal = {
        credentialId: "vm-credential",
        environmentId: "workflow-vm",
        environmentPublicKey: "vm-public-key",
        threadVm: {
          allocationId: "workflow-allocation",
          threadId: ThreadId.make("workflow:" + "a".repeat(64)),
          repositoryId: "workflow-repository",
          generation: 1,
        },
      };
      const path = `/v1/environments/${principal.environmentId}/threads/${encodeURIComponent(principal.threadVm.threadId)}/workflow/${endpoint}`;
      const credentials: EnvironmentCredentials.EnvironmentCredentials["Service"] = {
        create: () => Effect.die("unused create"),
        authenticate: () => Effect.succeed(Option.some(principal)),
        revokeForEnvironmentPublicKey: () => Effect.die("unused revoke"),
      };

      return Effect.gen(function* () {
        const auth = yield* RelayEnvironmentAuth;
        for (const [method, url, expected] of [
          ["POST", path, true],
          ["POST", path.replace("workflow-vm", "other-vm"), false],
          [
            "POST",
            path.replace(encodeURIComponent(principal.threadVm.threadId), "other-thread"),
            false,
          ],
          ["GET", path, false],
          ["PUT", path, false],
          ["POST", path + "/extra", false],
        ] as const) {
          let reachedHandler = false;
          const allowed = yield* auth
            .environmentBearer(
              Effect.gen(function* () {
                expect(yield* RelayEnvironmentPrincipal).toEqual(principal);
                reachedHandler = true;
                return HttpServerResponse.empty();
              }),
              {
                credential: Redacted.make("vm-credential"),
                endpoint: {} as never,
                group: {} as never,
              },
            )
            .pipe(
              Effect.as(true),
              Effect.catchTag("RelayAuthInvalidError", (error) => {
                expect(error.reason).toBe("not_authorized");
                return Effect.succeed(false);
              }),
              Effect.provideService(
                HttpServerRequest.HttpServerRequest,
                HttpServerRequest.fromWeb(new Request("https://relay.test" + url, { method })),
              ),
            );
          expect(allowed).toBe(expected);
          expect(reachedHandler).toBe(expected);
        }
      }).pipe(
        Effect.provideService(HttpServerRequest.ParsedSearchParams, {}),
        Effect.provideService(HttpRouter.RouteContext, { params: {}, route: {} as never }),
        Effect.provide(
          relayEnvironmentAuthLayer.pipe(
            Layer.provide(
              Layer.succeed(EnvironmentCredentials.EnvironmentCredentials, credentials),
            ),
          ),
        ),
        Effect.scoped,
      );
    },
  );

  it.effect("preserves credential lookup persistence failures as internal errors", () => {
    const failure = new EnvironmentCredentials.EnvironmentCredentialAuthenticatePersistenceError({
      stage: "lookup-credential",
      cause: "database unavailable",
    });
    const credentials: EnvironmentCredentials.EnvironmentCredentials["Service"] = {
      create: () => Effect.die("unused create"),
      authenticate: () => Effect.fail(failure),
      revokeForEnvironmentPublicKey: () => Effect.die("unused revoke"),
    };

    return Effect.gen(function* () {
      const auth = yield* RelayEnvironmentAuth;
      const error = yield* Effect.flip(
        auth.environmentBearer(Effect.succeed(HttpServerResponse.empty()), {
          credential: Redacted.make("environment-credential"),
          endpoint: {} as never,
          group: {} as never,
        }),
      );

      expect(Predicate.isTagged(error, "RelayInternalError")).toBe(true);
      if (Predicate.isTagged(error, "RelayInternalError")) {
        expect(error.reason).toBe("persistence_failed");
      }
    }).pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(new Request("https://relay.test/v1/server/link")),
      ),
      Effect.provideService(HttpServerRequest.ParsedSearchParams, {}),
      Effect.provideService(HttpRouter.RouteContext, {
        params: {},
        route: {} as never,
      }),
      Effect.provide(
        relayEnvironmentAuthLayer.pipe(
          Layer.provide(Layer.succeed(EnvironmentCredentials.EnvironmentCredentials, credentials)),
        ),
      ),
      Effect.scoped,
    );
  });
});

function relayUnlinkTestLayer(input?: {
  readonly withTransaction?: RelayDb.RelayTransactions["Service"]["withTransaction"];
  readonly getForUser?: EnvironmentLinks.EnvironmentLinks["Service"]["getForUser"];
  readonly revokeForUser?: EnvironmentLinks.EnvironmentLinks["Service"]["revokeForUser"];
  readonly revokeCredential?: EnvironmentCredentials.EnvironmentCredentials["Service"]["revokeForEnvironmentPublicKey"];
  readonly prepareDeprovision?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["prepareDeprovision"];
  readonly deprovision?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["deprovision"];
  readonly provision?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["provision"];
  readonly reconcileOrigin?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["reconcileOrigin"];
  readonly release?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["release"];
}) {
  return Layer.mergeAll(
    Layer.succeed(
      RelayDb.RelayTransactions,
      RelayDb.RelayTransactions.of({
        withTransaction: input?.withTransaction ?? ((effect) => effect),
      }),
    ),
    Layer.succeed(
      EnvironmentLinks.EnvironmentLinks,
      EnvironmentLinks.EnvironmentLinks.of({
        upsert: () => Effect.die("unused upsert"),
        listDeliveryUsersForEnvironment: () => Effect.die("unused listDeliveryUsersForEnvironment"),
        listPublicKeysForEnvironment: () => Effect.die("unused listPublicKeysForEnvironment"),
        listForUser: () => Effect.die("unused listForUser"),
        getForUser: input?.getForUser ?? (() => Effect.succeed(null)),
        revokeForUser: input?.revokeForUser ?? (() => Effect.succeed(false)),
      }),
    ),
    Layer.succeed(
      EnvironmentCredentials.EnvironmentCredentials,
      EnvironmentCredentials.EnvironmentCredentials.of({
        create: () => Effect.die("unused create"),
        authenticate: () => Effect.die("unused authenticate"),
        revokeForEnvironmentPublicKey: input?.revokeCredential ?? (() => Effect.succeed(false)),
      }),
    ),
    Layer.succeed(
      ManagedEndpointProvider.ManagedEndpointProvider,
      ManagedEndpointProvider.ManagedEndpointProvider.of({
        provision: input?.provision ?? (() => Effect.die("unused provision")),
        reconcileOrigin: input?.reconcileOrigin ?? (() => Effect.succeed("ready")),
        prepareDeprovision: input?.prepareDeprovision ?? (() => Effect.succeed(null)),
        deprovision: input?.deprovision ?? (() => Effect.succeed(true)),
        release: input?.release ?? (() => Effect.die("unused release")),
      }),
    ),
  );
}

const linkedEnvironmentRecord = {
  environmentId: EnvironmentId.make("environment-1"),
  label: "Environment 1",
  endpoint: {
    httpBaseUrl: "https://environment-1.example.test/",
    wsBaseUrl: "wss://environment-1.example.test/ws",
    providerKind: "cloudflare_tunnel",
  },
  environmentPublicKey: "public-key",
  linkedAt: "2026-07-28T00:00:00.000Z",
  source: "link",
} as const;

describe("relay managed tunnel recovery", () => {
  it.effect("binds recovery requests to the host, cloud user, and T3 service origin", () =>
    Effect.gen(function* () {
      const keyPair = NodeCrypto.generateKeyPairSync("ed25519", {
        privateKeyEncoding: { format: "pem", type: "pkcs8" },
        publicKeyEncoding: { format: "pem", type: "spki" },
      });
      const now = yield* DateTime.now;
      const issuedAt = Math.floor(now.epochMilliseconds / 1_000);
      const proof = yield* signRelayJwt({
        privateKey: keyPair.privateKey,
        typ: RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
        payload: {
          iss: "t3-env:environment-1",
          aud: "https://relay.example.test",
          sub: "environment-1",
          jti: "recovery-proof",
          iat: issuedAt,
          exp: issuedAt + 60,
          action: "recover",
          environmentId: "environment-1",
          cloudUserId: "user-1",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        },
      });
      const request = {
        action: "recover" as const,
        proof,
        userId: "user-1",
        environmentId: "environment-1",
        environmentPublicKey: keyPair.publicKey,
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      };

      yield* verifyEnvironmentTunnelRecoveryProof(request);

      const wrongOwner = yield* Effect.flip(
        verifyEnvironmentTunnelRecoveryProof({ ...request, userId: "user-2" }),
      );
      expect(wrongOwner).toMatchObject({ _tag: "Unauthorized" });

      const wrongOrigin = yield* Effect.flip(
        verifyEnvironmentTunnelRecoveryProof({
          ...request,
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 5432 },
        }),
      );
      expect(wrongOrigin).toMatchObject({ _tag: "Unauthorized" });

      const wrongAction = yield* Effect.flip(
        verifyEnvironmentTunnelRecoveryProof({
          action: "register",
          proof,
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: keyPair.publicKey,
          tunnelId: "existing-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      );
      expect(wrongAction).toMatchObject({ _tag: "Unauthorized" });
    }).pipe(Effect.provideService(RelayConfiguration.RelayConfiguration, relaySettings)),
  );

  it.effect("rejects a signed registration proof for a different origin", () =>
    Effect.gen(function* () {
      const keyPair = NodeCrypto.generateKeyPairSync("ed25519", {
        privateKeyEncoding: { format: "pem", type: "pkcs8" },
        publicKeyEncoding: { format: "pem", type: "spki" },
      });
      const now = yield* DateTime.now;
      const issuedAt = Math.floor(now.epochMilliseconds / 1_000);
      const proof = yield* signRelayJwt({
        privateKey: keyPair.privateKey,
        typ: RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
        payload: {
          iss: "t3-env:environment-1",
          aud: "https://relay.example.test",
          sub: "environment-1",
          jti: "registration-origin-proof",
          iat: issuedAt,
          exp: issuedAt + 60,
          action: "register",
          environmentId: "environment-1",
          cloudUserId: "user-1",
          tunnelId: "existing-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        },
      });

      const error = yield* Effect.flip(
        verifyEnvironmentTunnelRecoveryProof({
          action: "register",
          proof,
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: keyPair.publicKey,
          tunnelId: "existing-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 5432 },
        }),
      );

      expect(error).toMatchObject({ _tag: "Unauthorized" });
    }).pipe(Effect.provideService(RelayConfiguration.RelayConfiguration, relaySettings)),
  );

  it.effect("registers recovery for an existing tunnel without provisioning it", () => {
    let recoveryEnabledFor: {
      readonly userId: string;
      readonly environmentId: string;
      readonly tunnelId: string;
      readonly environmentPublicKey: string;
      readonly origin: { readonly localHttpHost: string; readonly localHttpPort: number };
    } | null = null;

    return Effect.gen(function* () {
      expect(
        yield* registerEnvironmentTunnelRecovery({
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "public-key",
          tunnelId: "existing-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      ).toEqual({ status: "ready" });
      expect(recoveryEnabledFor).toEqual({
        userId: "user-1",
        environmentId: "environment-1",
        tunnelId: "existing-tunnel",
        environmentPublicKey: "public-key",
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      });
    }).pipe(
      Effect.provide(
        Layer.merge(
          relayUnlinkTestLayer({
            getForUser: () => Effect.succeed(linkedEnvironmentRecord),
            provision: () => Effect.die("registration must not provision a tunnel"),
          }),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations)({
            enableRecovery: (input) =>
              Effect.sync(() => {
                recoveryEnabledFor = input;
                return true;
              }),
          }),
        ),
      ),
    );
  });

  it.effect("requests recovery without enabling a stale tunnel", () => {
    let recoveryEnabled = false;

    return Effect.gen(function* () {
      expect(
        yield* registerEnvironmentTunnelRecovery({
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "public-key",
          tunnelId: "deleted-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      ).toEqual({ status: "recovery_required" });
      expect(recoveryEnabled).toBe(false);
    }).pipe(
      Effect.provide(
        Layer.merge(
          relayUnlinkTestLayer({
            getForUser: () => Effect.succeed(linkedEnvironmentRecord),
            reconcileOrigin: () => Effect.succeed("recovery_required"),
          }),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations)({
            enableRecovery: () =>
              Effect.sync(() => {
                recoveryEnabled = true;
                return true;
              }),
          }),
        ),
      ),
    );
  });

  it.effect("rejects recovery registration for a different environment key", () => {
    let recoveryEnabled = false;

    return Effect.gen(function* () {
      const error = yield* Effect.flip(
        registerEnvironmentTunnelRecovery({
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "different-public-key",
          tunnelId: "existing-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      );

      expect(error).toMatchObject({ _tag: "Unauthorized" });
      expect(recoveryEnabled).toBe(false);
    }).pipe(
      Effect.provide(
        Layer.merge(
          relayUnlinkTestLayer({
            getForUser: () => Effect.succeed(linkedEnvironmentRecord),
          }),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations)({
            enableRecovery: () =>
              Effect.sync(() => {
                recoveryEnabled = true;
                return true;
              }),
          }),
        ),
      ),
    );
  });

  it.effect("rejects recovery registration when the recorded tunnel changed", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        registerEnvironmentTunnelRecovery({
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "public-key",
          tunnelId: "stale-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      );

      expect(error).toMatchObject({ _tag: "Unauthorized" });
    }).pipe(
      Effect.provide(
        Layer.merge(
          relayUnlinkTestLayer({
            getForUser: () => Effect.succeed(linkedEnvironmentRecord),
          }),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations)({
            enableRecovery: () => Effect.succeed(false),
          }),
        ),
      ),
    ),
  );

  it.effect("recovers a linked environment and marks its tunnel as recoverable", () => {
    let recoveryEnabledFor: {
      readonly userId: string;
      readonly environmentId: string;
      readonly tunnelId: string;
      readonly environmentPublicKey: string;
    } | null = null;
    const runtime = {
      providerKind: "cloudflare_tunnel" as const,
      connectorToken: "replacement-token",
      tunnelId: "replacement-tunnel",
    };

    return Effect.gen(function* () {
      expect(
        yield* recoverEnvironmentTunnelRecord({
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "public-key",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      ).toEqual({
        endpoint: linkedEnvironmentRecord.endpoint,
        endpointRuntime: runtime,
      });
      expect(recoveryEnabledFor).toEqual({
        userId: "user-1",
        environmentId: "environment-1",
        tunnelId: "replacement-tunnel",
        environmentPublicKey: "public-key",
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      });
    }).pipe(
      Effect.provide(
        Layer.merge(
          relayUnlinkTestLayer({
            getForUser: () => Effect.succeed(linkedEnvironmentRecord),
            provision: () =>
              Effect.succeed({
                endpoint: linkedEnvironmentRecord.endpoint,
                runtime,
              }),
          }),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations)({
            enableRecovery: (input) =>
              Effect.sync(() => {
                recoveryEnabledFor = input;
                return true;
              }),
          }),
        ),
      ),
    );
  });

  it.effect("rejects a credential from a different environment owner", () => {
    let provisioned = false;

    return Effect.gen(function* () {
      const error = yield* Effect.flip(
        recoverEnvironmentTunnelRecord({
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "different-public-key",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      );
      expect(error).toMatchObject({ _tag: "Unauthorized" });
      expect(provisioned).toBe(false);
    }).pipe(
      Effect.provide(
        Layer.merge(
          relayUnlinkTestLayer({
            getForUser: () => Effect.succeed(linkedEnvironmentRecord),
            provision: () =>
              Effect.sync(() => {
                provisioned = true;
                return {
                  endpoint: linkedEnvironmentRecord.endpoint,
                  runtime: { providerKind: "cloudflare_tunnel", connectorToken: "token" },
                };
              }),
          }),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations)({
            enableRecovery: () => Effect.die("unused"),
          }),
        ),
      ),
    );
  });

  it.effect("does not recover a publish-only environment", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        recoverEnvironmentTunnelRecord({
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "public-key",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      );
      expect(error).toMatchObject({ _tag: "Unauthorized" });
    }).pipe(
      Effect.provide(
        Layer.merge(
          relayUnlinkTestLayer({
            getForUser: () =>
              Effect.succeed({
                ...linkedEnvironmentRecord,
                endpoint: {
                  ...linkedEnvironmentRecord.endpoint,
                  providerKind: "manual" as const,
                },
              }),
          }),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations)({
            enableRecovery: () => Effect.die("unused"),
          }),
        ),
      ),
    ),
  );

  it.effect("rejects a recovered tunnel that changes the linked endpoint", () => {
    let recoveryEnabled = false;
    const cleaned: Array<string> = [];

    return Effect.gen(function* () {
      const error = yield* Effect.flip(
        recoverEnvironmentTunnelRecord({
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "public-key",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      );
      expect(error).toMatchObject({ _tag: "Unauthorized" });
      expect(recoveryEnabled).toBe(false);
      expect(cleaned).toEqual(["replacement-tunnel"]);
    }).pipe(
      Effect.provide(
        Layer.merge(
          relayUnlinkTestLayer({
            getForUser: () => Effect.succeed(linkedEnvironmentRecord),
            provision: () =>
              Effect.succeed({
                endpoint: {
                  httpBaseUrl: "https://different.example.test/",
                  wsBaseUrl: "wss://different.example.test/ws",
                  providerKind: "cloudflare_tunnel",
                },
                runtime: {
                  providerKind: "cloudflare_tunnel",
                  connectorToken: "token",
                  tunnelId: "replacement-tunnel",
                },
              }),
            prepareDeprovision: () => Effect.die("must keep the active allocation"),
            deprovision: () => Effect.die("must keep the active link DNS"),
            release: ({ expectedTunnelId }) =>
              Effect.sync(() => {
                if (expectedTunnelId) {
                  cleaned.push(expectedTunnelId);
                }
                return true;
              }),
          }),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations)({
            enableRecovery: () =>
              Effect.sync(() => {
                recoveryEnabled = true;
                return true;
              }),
          }),
        ),
      ),
    );
  });

  it.effect.each([
    { state: "removed", currentLink: null },
    {
      state: "publish-only",
      currentLink: {
        ...linkedEnvironmentRecord,
        endpoint: {
          ...linkedEnvironmentRecord.endpoint,
          providerKind: "manual" as const,
        },
      },
    },
  ])("removes a recovered tunnel when its link becomes $state", ({ currentLink }) => {
    let lookups = 0;
    const cleaned: Array<string> = [];
    const target = {
      userId: "user-1",
      environmentId: "environment-1",
      hostname: "environment-1.example.test",
      tunnelId: "replacement-tunnel",
      tunnelName: "environment-1-tunnel",
      dnsRecordId: "dns-1",
      readyAt: "2026-07-28T00:00:00.000Z",
      origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      updatedAt: "replacement-generation",
      generation: 3,
    } satisfies ManagedEndpointProvider.ManagedEndpointDeprovisionTarget;

    return Effect.gen(function* () {
      const error = yield* Effect.flip(
        recoverEnvironmentTunnelRecord({
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "public-key",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      );
      expect(error).toMatchObject({ _tag: "Unauthorized" });
      expect(cleaned).toEqual(["replacement-tunnel"]);
    }).pipe(
      Effect.provide(
        Layer.merge(
          relayUnlinkTestLayer({
            getForUser: () =>
              Effect.sync(() => (++lookups === 1 ? linkedEnvironmentRecord : currentLink)),
            provision: () =>
              Effect.succeed({
                endpoint: linkedEnvironmentRecord.endpoint,
                runtime: {
                  providerKind: "cloudflare_tunnel",
                  connectorToken: "replacement-token",
                  tunnelId: "replacement-tunnel",
                },
              }),
            prepareDeprovision: () => Effect.succeed(target),
            deprovision: ({ target: captured }) =>
              Effect.sync(() => {
                if (captured?.tunnelId) {
                  cleaned.push(captured.tunnelId);
                }
                return true;
              }),
          }),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations)({
            enableRecovery: () => Effect.succeed(false),
          }),
        ),
      ),
    );
  });
});

describe("relay environment unlink", () => {
  it.effect("revokes the link and its credentials in one database transaction", () => {
    const calls: Array<string> = [];
    return Effect.gen(function* () {
      expect(
        yield* revokeEnvironmentLinkRecord({
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "public-key",
        }),
      ).toBe(true);
      expect(calls).toEqual(["transaction", "link", "credential"]);
    }).pipe(
      Effect.provide(
        relayUnlinkTestLayer({
          withTransaction: (effect) => {
            calls.push("transaction");
            return effect;
          },
          revokeForUser: () =>
            Effect.sync(() => {
              calls.push("link");
              return true;
            }),
          revokeCredential: () =>
            Effect.sync(() => {
              calls.push("credential");
              return true;
            }),
        }),
      ),
    );
  });

  it.effect("commits database revocation before deprovisioning the managed endpoint", () => {
    const calls: Array<string> = [];
    const deprovisionTarget = {
      userId: "user-1",
      environmentId: "environment-1",
      hostname: "environment-1.example.test",
      tunnelId: "tunnel-1",
      tunnelName: "environment-1-tunnel",
      dnsRecordId: "dns-1",
      readyAt: "2026-07-28T00:00:00.000Z",
      origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      updatedAt: "generation-before-unlink",
      generation: 1,
    } satisfies ManagedEndpointProvider.ManagedEndpointDeprovisionTarget;

    return Effect.gen(function* () {
      expect(
        yield* unlinkEnvironmentRecord({
          userId: "user-1",
          environmentId: "environment-1",
        }),
      ).toBe(true);
      expect(calls).toEqual([
        "prepare",
        "lookup",
        "transaction",
        "link",
        "credential",
        "deprovision",
      ]);
    }).pipe(
      Effect.provide(
        relayUnlinkTestLayer({
          withTransaction: (effect) => {
            calls.push("transaction");
            return effect;
          },
          getForUser: () =>
            Effect.sync(() => {
              calls.push("lookup");
              return linkedEnvironmentRecord;
            }),
          revokeForUser: () =>
            Effect.sync(() => {
              calls.push("link");
              return true;
            }),
          revokeCredential: () =>
            Effect.sync(() => {
              calls.push("credential");
              return true;
            }),
          prepareDeprovision: () =>
            Effect.sync(() => {
              calls.push("prepare");
              return deprovisionTarget;
            }),
          deprovision: (request) =>
            Effect.sync(() => {
              expect(request.target).toBe(deprovisionTarget);
              calls.push("deprovision");
              return true;
            }),
        }),
      ),
    );
  });

  it.effect("does not deprovision when database revocation fails", () => {
    const calls: Array<string> = [];
    const failure = new EnvironmentCredentials.EnvironmentCredentialRevokePersistenceError({
      environmentId: "environment-1",
      cause: "database unavailable",
    });

    return Effect.gen(function* () {
      expect(
        yield* Effect.flip(
          unlinkEnvironmentRecord({
            userId: "user-1",
            environmentId: "environment-1",
          }),
        ),
      ).toBe(failure);
      expect(calls).toEqual(["prepare", "transaction", "link", "credential"]);
    }).pipe(
      Effect.provide(
        relayUnlinkTestLayer({
          withTransaction: (effect) => {
            calls.push("transaction");
            return effect;
          },
          getForUser: () => Effect.succeed(linkedEnvironmentRecord),
          revokeForUser: () =>
            Effect.sync(() => {
              calls.push("link");
              return true;
            }),
          revokeCredential: () =>
            Effect.sync(() => {
              calls.push("credential");
            }).pipe(Effect.andThen(Effect.fail(failure))),
          prepareDeprovision: () =>
            Effect.sync(() => {
              calls.push("prepare");
              return null;
            }),
          deprovision: () =>
            Effect.sync(() => {
              calls.push("deprovision");
              return true;
            }),
        }),
      ),
    );
  });

  it.effect("retries deprovisioning after the link is already revoked", () => {
    const calls: Array<string> = [];
    return Effect.gen(function* () {
      expect(
        yield* unlinkEnvironmentRecord({
          userId: "user-1",
          environmentId: "environment-1",
        }),
      ).toBe(false);
      expect(calls).toEqual(["prepare", "deprovision"]);
    }).pipe(
      Effect.provide(
        relayUnlinkTestLayer({
          prepareDeprovision: () =>
            Effect.sync(() => {
              calls.push("prepare");
              return null;
            }),
          deprovision: () =>
            Effect.sync(() => {
              calls.push("deprovision");
              return true;
            }),
        }),
      ),
    );
  });

  it.effect("retries unlink cleanup when a concurrent tunnel release wins the first claim", () => {
    let lookups = 0;
    const targets: Array<ManagedEndpointProvider.ManagedEndpointDeprovisionTarget | undefined> = [];
    const target = {
      userId: "user-1",
      environmentId: "environment-1",
      hostname: "environment-1.example.test",
      tunnelId: "tunnel-1",
      tunnelName: "environment-1-tunnel",
      dnsRecordId: "dns-1",
      readyAt: "2026-07-28T00:00:00.000Z",
      origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      updatedAt: "original-generation",
      generation: 1,
    } satisfies ManagedEndpointProvider.ManagedEndpointDeprovisionTarget;

    return Effect.gen(function* () {
      expect(
        yield* unlinkEnvironmentRecord({
          userId: "user-1",
          environmentId: "environment-1",
        }),
      ).toBe(true);
      expect(targets).toEqual([target, target]);
    }).pipe(
      Effect.provide(
        relayUnlinkTestLayer({
          getForUser: () => Effect.sync(() => (++lookups === 1 ? linkedEnvironmentRecord : null)),
          revokeForUser: () => Effect.succeed(true),
          prepareDeprovision: () => Effect.succeed(target),
          deprovision: ({ target: captured }) =>
            Effect.sync(() => {
              targets.push(captured ?? undefined);
              return targets.length > 1;
            }),
        }),
      ),
    );
  });
});

const queuedJobRecord = {
  jobId: RelayJobId.make("job-1"),
  ownerUserId: "user-1",
  status: "queued",
  environmentId: EnvironmentId.make("environment-1"),
  repositoryCanonicalKey: "github.com/acme/app",
  baseBranch: "main",
  threadId: null,
  detail: null,
  createdAt: "2026-08-05T00:00:00.000Z",
  updatedAt: "2026-08-05T00:00:00.000Z",
} satisfies Jobs.RelayJobRecord;

const createJobRequest = {
  environmentId: queuedJobRecord.environmentId,
  repositoryCanonicalKey: queuedJobRecord.repositoryCanonicalKey,
  baseBranch: queuedJobRecord.baseBranch,
  instruction: "Fix the flaky login test.",
} as const;

const unregisteredRepositoriesLayer = (input?: {
  readonly findByCanonicalKey?: Repositories.Repositories["Service"]["findByCanonicalKey"];
  readonly getAccess?: Repositories.Repositories["Service"]["getAccess"];
  readonly getMembershipForUser?: Organizations.Organizations["Service"]["getMembershipForUser"];
}) =>
  Layer.mergeAll(
    Layer.succeed(
      Repositories.Repositories,
      Repositories.Repositories.of({
        register: () => Effect.die("unused register"),
        getById: () => Effect.die("unused getById"),
        findByCanonicalKey: input?.findByCanonicalKey ?? (() => Effect.succeed(null)),
        listForOrganization: () => Effect.die("unused listForOrganization"),
        deleteRepository: () => Effect.die("unused deleteRepository"),
        addAlias: () => Effect.die("unused addAlias"),
        removeAlias: () => Effect.die("unused removeAlias"),
        listAccess: () => Effect.die("unused listAccess"),
        getAccess: input?.getAccess ?? (() => Effect.succeed(null)),
        listAccessForUser: () => Effect.die("unused listAccessForUser"),
        grantAccess: () => Effect.die("unused grantAccess"),
        revokeAccess: () => Effect.die("unused revokeAccess"),
        revokeAllAccessForUser: () => Effect.die("unused revokeAllAccessForUser"),
      }),
    ),
    Layer.succeed(
      Organizations.Organizations,
      Organizations.Organizations.of({
        ensureForUser: () => Effect.die("unused ensureForUser"),
        getMembershipForUser: input?.getMembershipForUser ?? (() => Effect.succeed(null)),
        listMembers: () => Effect.die("unused listMembers"),
        countAdmins: () => Effect.die("unused countAdmins"),
        countMembers: () => Effect.die("unused countMembers"),
        updateMemberRole: () => Effect.die("unused updateMemberRole"),
        removeMember: () => Effect.die("unused removeMember"),
        addMember: () => Effect.die("unused addMember"),
        rename: () => Effect.die("unused rename"),
        deleteOrganization: () => Effect.die("unused deleteOrganization"),
      }),
    ),
  );

function relayJobsTestLayer(input?: {
  readonly getForUser?: EnvironmentLinks.EnvironmentLinks["Service"]["getForUser"];
  readonly create?: Jobs.Jobs["Service"]["create"];
  readonly getById?: Jobs.Jobs["Service"]["getById"];
  readonly updateStatus?: Jobs.Jobs["Service"]["updateStatus"];
  readonly dispatchJob?: EnvironmentConnector.EnvironmentConnector["Service"]["dispatchJob"];
  readonly tenancy?: Layer.Layer<Repositories.Repositories | Organizations.Organizations>;
}) {
  return Layer.mergeAll(
    input?.tenancy ?? unregisteredRepositoriesLayer(),
    Layer.succeed(
      EnvironmentLinks.EnvironmentLinks,
      EnvironmentLinks.EnvironmentLinks.of({
        upsert: () => Effect.die("unused upsert"),
        listDeliveryUsersForEnvironment: () => Effect.die("unused listDeliveryUsersForEnvironment"),
        listPublicKeysForEnvironment: () => Effect.die("unused listPublicKeysForEnvironment"),
        listForUser: () => Effect.die("unused listForUser"),
        getForUser: input?.getForUser ?? (() => Effect.succeed(linkedEnvironmentRecord)),
        revokeForUser: () => Effect.die("unused revokeForUser"),
      }),
    ),
    Layer.succeed(
      Jobs.Jobs,
      Jobs.Jobs.of({
        create:
          input?.create ??
          ((created) =>
            Effect.succeed({
              ...queuedJobRecord,
              jobId: created.jobId,
              ownerUserId: created.ownerUserId,
              environmentId: created.environmentId,
              repositoryCanonicalKey: created.repositoryCanonicalKey,
              baseBranch: created.baseBranch,
            })),
        getById: input?.getById ?? (() => Effect.die("unused getById")),
        updateStatus:
          input?.updateStatus ??
          ((updated) =>
            Effect.succeed({
              ...queuedJobRecord,
              status: updated.status,
              detail: updated.detail,
            })),
      }),
    ),
    Layer.succeed(
      EnvironmentConnector.EnvironmentConnector,
      EnvironmentConnector.EnvironmentConnector.of({
        // Mirrors the live resolver's link leg so the harness's getForUser
        // option keeps deciding who may dispatch.
        resolveAccess: (accessInput) =>
          (input?.getForUser ?? (() => Effect.succeed(linkedEnvironmentRecord)))({
            userId: accessInput.userId,
            environmentId: accessInput.environmentId,
          }).pipe(
            Effect.flatMap((link) =>
              link === null
                ? Effect.fail(
                    new EnvironmentConnector.EnvironmentConnectNotAuthorized({
                      environmentId: accessInput.environmentId,
                      operation: accessInput.operation,
                      reason: "environment_link_not_found",
                    }),
                  )
                : Effect.succeed({
                    environmentId: link.environmentId,
                    environmentPublicKey: link.environmentPublicKey,
                    endpoint: link.endpoint,
                    allocationOwnerKey: accessInput.userId,
                    source: "link" as const,
                  }),
            ),
          ),
        connect: () => Effect.die("unused connect"),
        status: () => Effect.die("unused status"),
        dispatchJob: input?.dispatchJob ?? (() => Effect.succeed({ accepted: true })),
      }),
    ),
  );
}

describe("relay job dispatch", () => {
  it.effect("queues a job, dispatches it, and answers without the owner", () => {
    const calls: Array<string> = [];
    return Effect.gen(function* () {
      const job = yield* dispatchJobRecord({
        userId: "user-1",
        jobId: RelayJobId.make("job-1"),
        request: createJobRequest,
      });

      expect(calls).toEqual(["create", "dispatch", "update:dispatched"]);
      expect(job).toMatchObject({
        jobId: "job-1",
        status: "dispatched",
        environmentId: "environment-1",
        repositoryCanonicalKey: "github.com/acme/app",
        baseBranch: "main",
        detail: null,
      });
      // The denormalized owner is the relay's business, not the caller's.
      expect(Object.hasOwn(job, "ownerUserId")).toBe(false);
    }).pipe(
      Effect.provide(
        relayJobsTestLayer({
          create: (created) =>
            Effect.sync(() => {
              calls.push("create");
              return { ...queuedJobRecord, jobId: created.jobId };
            }),
          dispatchJob: (dispatched) =>
            Effect.sync(() => {
              calls.push("dispatch");
              expect(dispatched).toMatchObject({
                userId: "user-1",
                environmentId: "environment-1",
                jobId: "job-1",
                instruction: "Fix the flaky login test.",
              });
              return { accepted: true };
            }),
          updateStatus: (updated) =>
            Effect.sync(() => {
              calls.push(`update:${updated.status}`);
              return { ...queuedJobRecord, status: updated.status, detail: updated.detail };
            }),
        }),
      ),
    );
  });

  it.effect("records the dispatch failure on the job before failing the request", () => {
    const updates: Array<{ status: string; detail: string | null }> = [];
    const failure = new EnvironmentConnector.EnvironmentMintRequestTimedOut({
      environmentId: "environment-1",
      operation: "dispatch-job",
      timeoutMs: EnvironmentConnector.ENVIRONMENT_DISPATCH_JOB_REQUEST_TIMEOUT_MS,
    });

    return Effect.gen(function* () {
      expect(
        yield* Effect.flip(
          dispatchJobRecord({
            userId: "user-1",
            jobId: RelayJobId.make("job-1"),
            request: createJobRequest,
          }),
        ),
      ).toBe(failure);
      expect(updates).toEqual([{ status: "failed", detail: "environment_endpoint_timed_out" }]);
    }).pipe(
      Effect.provide(
        relayJobsTestLayer({
          dispatchJob: () => Effect.fail(failure),
          updateStatus: (updated) =>
            Effect.sync(() => {
              updates.push({ status: updated.status, detail: updated.detail });
              return { ...queuedJobRecord, status: updated.status, detail: updated.detail };
            }),
        }),
      ),
    );
  });

  it.effect("settles a signed refusal as a failed job rather than a failed request", () =>
    Effect.gen(function* () {
      const job = yield* dispatchJobRecord({
        userId: "user-1",
        jobId: RelayJobId.make("job-1"),
        request: createJobRequest,
      });

      expect(job).toMatchObject({
        jobId: "job-1",
        status: "failed",
        detail: ENVIRONMENT_REJECTED_JOB_DETAIL,
      });
    }).pipe(
      Effect.provide(
        relayJobsTestLayer({ dispatchJob: () => Effect.succeed({ accepted: false }) }),
      ),
    ),
  );

  it.effect("refuses to record a job for an environment the user has not linked", () => {
    let created = 0;
    return Effect.gen(function* () {
      const error = yield* Effect.flip(
        dispatchJobRecord({
          userId: "user-1",
          jobId: RelayJobId.make("job-1"),
          request: createJobRequest,
        }),
      );

      expect(Predicate.isTagged(error, "EnvironmentConnectNotAuthorized")).toBe(true);
      if (Predicate.isTagged(error, "EnvironmentConnectNotAuthorized")) {
        expect(error).toMatchObject({
          environmentId: "environment-1",
          operation: "dispatch-job",
          reason: "environment_link_not_found",
        });
      }
      expect(created).toBe(0);
    }).pipe(
      Effect.provide(
        relayJobsTestLayer({
          getForUser: () => Effect.succeed(null),
          create: (job) =>
            Effect.sync(() => {
              created += 1;
              return { ...queuedJobRecord, jobId: job.jobId };
            }),
          dispatchJob: () => Effect.die("must not dispatch an unlinked environment"),
        }),
      ),
    );
  });

  const registeredRepository: Repositories.RepositoryRecord = {
    repositoryId: "repository-1",
    organizationId: "organization-1",
    name: "app",
    canonicalKeys: [queuedJobRecord.repositoryCanonicalKey],
    createdAt: "2026-08-05T00:00:00.000Z",
  };

  const membershipIn = (
    organizationId: string,
    role: "member" | "admin",
  ): Organizations.OrganizationMembershipRecord => ({
    organization: { organizationId, name: "Acme", createdAt: "2026-08-05T00:00:00.000Z" },
    userId: "user-1",
    role,
    joinedAt: "2026-08-05T00:00:00.000Z",
  });

  it.effect("refuses a dispatch against a registered repository the caller has no role on", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        dispatchJobRecord({
          userId: "user-1",
          jobId: RelayJobId.make("job-1"),
          request: createJobRequest,
        }),
      );

      expect(error).toMatchObject({
        _tag: "RelayTenancyForbiddenError",
        reason: "no_repository_access",
      });
    }).pipe(
      Effect.provide(
        relayJobsTestLayer({
          tenancy: unregisteredRepositoriesLayer({
            findByCanonicalKey: () => Effect.succeed(registeredRepository),
            getMembershipForUser: () => Effect.succeed(membershipIn("organization-1", "member")),
            getAccess: () => Effect.succeed(null),
          }),
          create: () => Effect.die("must not record a job the caller may not dispatch"),
          dispatchJob: () => Effect.die("must not dispatch without repository access"),
        }),
      ),
    ),
  );

  it.effect("refuses a dispatch against another organization's repository", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        dispatchJobRecord({
          userId: "user-1",
          jobId: RelayJobId.make("job-1"),
          request: createJobRequest,
        }),
      );

      expect(error).toMatchObject({
        _tag: "RelayTenancyForbiddenError",
        reason: "no_repository_access",
      });
    }).pipe(
      Effect.provide(
        relayJobsTestLayer({
          tenancy: unregisteredRepositoriesLayer({
            findByCanonicalKey: () => Effect.succeed(registeredRepository),
            // An admin, but of a different organization.
            getMembershipForUser: () => Effect.succeed(membershipIn("organization-2", "admin")),
            getAccess: () => Effect.die("must not consult access outside the organization"),
          }),
          create: () => Effect.die("must not record a job for another organization"),
          dispatchJob: () => Effect.die("must not dispatch for another organization"),
        }),
      ),
    ),
  );

  it.effect("allows a developer to dispatch against their registered repository", () =>
    Effect.gen(function* () {
      const job = yield* dispatchJobRecord({
        userId: "user-1",
        jobId: RelayJobId.make("job-1"),
        request: createJobRequest,
      });

      expect(job).toMatchObject({ jobId: "job-1", status: "dispatched" });
    }).pipe(
      Effect.provide(
        relayJobsTestLayer({
          tenancy: unregisteredRepositoriesLayer({
            findByCanonicalKey: () => Effect.succeed(registeredRepository),
            getMembershipForUser: () => Effect.succeed(membershipIn("organization-1", "member")),
            getAccess: () => Effect.succeed("developer"),
          }),
        }),
      ),
    ),
  );

  it.effect("leaves an unregistered checkout dispatchable on a personal machine", () =>
    Effect.gen(function* () {
      const job = yield* dispatchJobRecord({
        userId: "user-1",
        jobId: RelayJobId.make("job-1"),
        request: createJobRequest,
      });

      expect(job).toMatchObject({ jobId: "job-1", status: "dispatched" });
    }).pipe(Effect.provide(relayJobsTestLayer())),
  );
});

describe("relay job reads", () => {
  it.effect("answers the owner's job without the owner", () =>
    Effect.gen(function* () {
      const job = yield* readJobForUser({
        userId: "user-1",
        jobId: RelayJobId.make("job-1"),
      });

      expect(job).toMatchObject({ jobId: "job-1", status: "queued" });
      expect(job !== null && Object.hasOwn(job, "ownerUserId")).toBe(false);
    }).pipe(Effect.provide(relayJobsTestLayer({ getById: () => Effect.succeed(queuedJobRecord) }))),
  );

  it.effect("hides a job owned by another user", () =>
    Effect.gen(function* () {
      expect(
        yield* readJobForUser({
          userId: "user-2",
          jobId: RelayJobId.make("job-1"),
        }),
      ).toBeNull();
    }).pipe(Effect.provide(relayJobsTestLayer({ getById: () => Effect.succeed(queuedJobRecord) }))),
  );

  it.effect("reads a missing job as no job", () =>
    Effect.gen(function* () {
      expect(
        yield* readJobForUser({
          userId: "user-1",
          jobId: RelayJobId.make("job-missing"),
        }),
      ).toBeNull();
    }).pipe(Effect.provide(relayJobsTestLayer({ getById: () => Effect.succeed(null) }))),
  );
});

describe("relay request tracing", () => {
  it.effect(
    "does not parent endpoint spans to an ambient parent captured while building handlers",
    () =>
      Effect.gen(function* () {
        const spans: Array<Tracer.NativeSpan> = [];
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        const ambientParent = Tracer.externalSpan({
          traceId: "00000000000000000000000000000001",
          spanId: "0000000000000001",
          sampled: true,
        });
        const endpoint = yield* withoutCapturedParentSpan(
          Effect.context<never>().pipe(
            Effect.map((capturedContext: Context.Context<never>) =>
              Effect.succeed(HttpServerResponse.empty({ status: 204 })).pipe(
                Effect.withSpan("relay.test.endpoint"),
                Effect.provideContext(capturedContext),
              ),
            ),
          ),
        ).pipe(Effect.provideService(Tracer.ParentSpan, ambientParent));
        const request = HttpServerRequest.fromWeb(
          new Request("https://relay.test/v1/mobile/devices?client=mobile", {
            method: "POST",
            headers: {
              authorization: "Bearer secret",
              dpop: "signed-proof",
            },
          }),
        );

        yield* traceRelayHttpRequestWith(endpoint, Layer.succeed(Tracer.Tracer, tracer)).pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        );

        expect(spans.map((span) => span.name)).toEqual(["http.server POST", "relay.test.endpoint"]);
        expect(spans[0]?.kind).toBe("server");
        expect(spans[0]?.attributes.get("url.path")).toBe("/v1/mobile/devices");
        expect(spans[0]?.attributes.get("http.response.status_code")).toBe(204);
        expect(spans[0]?.attributes.get("http.request.header.authorization")).toBe("<redacted>");
        expect(spans[0]?.attributes.get("http.request.header.dpop")).toBe("<redacted>");
        expect(Option.isNone(spans[0]!.parent)).toBe(true);
        expect(Option.getOrUndefined(spans[1]!.parent)?.spanId).toBe(spans[0]?.spanId);
      }),
  );

  it.effect.each(["linear", "jira", "workflow-linear"])(
    "keeps %s callback credentials out of HTTP traces while the handler receives them",
    (service) =>
      Effect.gen(function* () {
        const spans: Array<Tracer.NativeSpan> = [];
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        const callbackPath =
          service === "workflow-linear"
            ? WORKFLOW_LINEAR_CALLBACK_PATH
            : `/v1/user/issue-trackers/${service}/callback`;
        const request = HttpServerRequest.fromWeb(
          new Request(`https://relay.test${callbackPath}?code=private-code&state=private-state`),
        );
        const endpoint = Effect.gen(function* () {
          const original = yield* HttpServerRequest.HttpServerRequest;
          const query = new URL(original.url, "https://relay.test").searchParams;
          expect(query.get("code")).toBe("private-code");
          expect(query.get("state")).toBe("private-state");
          return HttpServerResponse.empty({ status: 200 });
        });
        yield* traceRelayHttpRequestWith(endpoint, Layer.succeed(Tracer.Tracer, tracer)).pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        );
        expect(spans[0]?.attributes.get("url.path")).toBe(callbackPath);
        expect(spans[0]?.attributes.get("url.query")).toBeUndefined();
        expect(spans[0]?.attributes.get("url.full")).not.toContain("private-");
      }),
  );

  it.effect("fails hung requests with a 504 before the client's 10s abort", () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const request = HttpServerRequest.fromWeb(
        new Request("https://relay.test/v1/mobile/devices", { method: "POST" }),
      );

      const fiber = yield* traceRelayHttpRequestWith(
        Effect.never,
        Layer.succeed(Tracer.Tracer, tracer),
      ).pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request), Effect.forkChild);
      yield* TestClock.adjust(Duration.millis(RELAY_REQUEST_DEADLINE_MS));
      const response = yield* Fiber.join(fiber);

      expect(response.status).toBe(504);
      expect(spans[0]?.attributes.get("relay.request.deadline_exceeded")).toBe(true);
      expect(spans[0]?.attributes.get("http.response.status_code")).toBe(504);
    }),
  );
  it.effect(
    "allows bounded checkpoint transfers beyond the interactive deadline and still times them out",
    () =>
      Effect.gen(function* () {
        const request = HttpServerRequest.fromWeb(
          new Request(
            "https://relay.test/v1/environments/source/threads/thread/artifacts/00000000-0000-4000-8000-000000000076",
            { method: "PUT" },
          ),
        );
        const completed = yield* Deferred.make<void>();
        const fiber = yield* traceRelayHttpRequestWith(
          Deferred.await(completed).pipe(Effect.as(HttpServerResponse.empty({ status: 200 }))),
          Layer.empty,
        ).pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
          Effect.forkChild,
        );
        yield* TestClock.adjust(Duration.millis(RELAY_REQUEST_DEADLINE_MS + 1));
        yield* Deferred.succeed(completed, undefined);
        expect((yield* Fiber.join(fiber)).status).toBe(200);
        const timedOut = yield* traceRelayHttpRequestWith(Effect.never, Layer.empty).pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
          Effect.forkChild,
        );
        yield* TestClock.adjust(Duration.millis(RELAY_CHECKPOINT_REQUEST_DEADLINE_MS));
        expect((yield* Fiber.join(timedOut)).status).toBe(504);
      }),
  );
});

it.effect("leaves Claude gateway inference streams without the relay deadline", () =>
  Effect.gen(function* () {
    const request = HttpServerRequest.fromWeb(
      new Request("https://relay.test/v1/vm-inference/claude/v1/messages?beta=true", {
        method: "POST",
      }),
    );
    const entered = yield* Deferred.make<void>();
    const completed = yield* Deferred.make<void>();
    const fiber = yield* traceRelayHttpRequestWith(
      Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(completed)),
        Effect.as(HttpServerResponse.empty({ status: 200 })),
      ),
      Layer.empty,
    ).pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request), Effect.forkChild);
    yield* Deferred.await(entered);
    yield* TestClock.adjust(Duration.millis(RELAY_MOVE_REQUEST_DEADLINE_MS + 1));
    expect(fiber.pollUnsafe() === undefined).toBe(true);
    yield* Deferred.succeed(completed, undefined);
    expect((yield* Fiber.join(fiber)).status).toBe(200);
  }),
);

it.effect("gives only verified move publication the bounded full-archive deadline", () =>
  Effect.gen(function* () {
    for (const [method, suffix, deadline] of [
      ["POST", "publish", RELAY_MOVE_REQUEST_DEADLINE_MS],
      ["GET", "publish", RELAY_REQUEST_DEADLINE_MS],
      ["POST", "ready", RELAY_REQUEST_DEADLINE_MS],
    ] as const) {
      const request = HttpServerRequest.fromWeb(
        new Request(
          `https://relay.test/v1/environments/source/threads/thread/moves/00000000-0000-4000-8000-000000000078/${suffix}`,
          { method },
        ),
      );
      const entered = yield* Deferred.make<void>();
      const fiber = yield* traceRelayHttpRequestWith(
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
        Layer.empty,
      ).pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request), Effect.forkChild);
      yield* Deferred.await(entered);
      if (deadline === RELAY_MOVE_REQUEST_DEADLINE_MS) {
        yield* TestClock.adjust(Duration.millis(RELAY_CHECKPOINT_REQUEST_DEADLINE_MS));
        expect(fiber.pollUnsafe() === undefined).toBe(true);
        yield* TestClock.adjust(Duration.millis(deadline - RELAY_CHECKPOINT_REQUEST_DEADLINE_MS));
      } else yield* TestClock.adjust(Duration.millis(deadline));
      expect((yield* Fiber.join(fiber)).status).toBe(504);
    }
  }),
);

it.effect(
  "applies preview handshake bounds instead of the relay API deadline only on the reserved host",
  () =>
    Effect.gen(function* () {
      for (const hostname of [
        "a".repeat(32) + ".previews.example.test",
        "relay.example.test",
        "previews.example.test.attacker.test",
      ]) {
        const completed = yield* Deferred.make<void>(),
          entered = yield* Deferred.make<void>();
        const request = HttpServerRequest.fromWeb(
          new Request(`https://${hostname}/v1/mobile/devices`),
        );
        const pending = yield* traceRelayHttpRequestWith(
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(completed)),
            Effect.as(HttpServerResponse.empty()),
          ),
          Layer.empty,
          "https://previews.example.test",
        ).pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
          Effect.forkChild,
        );
        yield* Deferred.await(entered);
        yield* TestClock.adjust(Duration.millis(RELAY_REQUEST_DEADLINE_MS + 1));
        yield* Deferred.succeed(completed, undefined);
        expect((yield* Fiber.join(pending)).status).toBe(
          hostname.endsWith(".previews.example.test") ? 204 : 504,
        );
      }
    }),
);

describe("relay routing fallback", () => {
  it.effect("publishes activity for escaped delegated thread IDs longer than 100 characters", () =>
    Effect.gen(function* () {
      const environmentId = "environment-1";
      const environmentPublicKey = "environment-public-key";
      const published: Array<
        Parameters<AgentActivityPublisher.AgentActivityPublisher["Service"]["publish"]>[0]
      > = [];
      const verified: Array<
        Parameters<
          EnvironmentPublishSignatures.EnvironmentPublishSignatures["Service"]["verify"]
        >[0]
      > = [];
      const publisher = Layer.succeed(AgentActivityPublisher.AgentActivityPublisher, {
        publish: (input) =>
          Effect.sync(() => {
            published.push(input);
            return { ok: true as const, deliveries: [] };
          }),
        replayForLiveActivityRegistration: () => Effect.succeed(null),
      });
      const signatures = Layer.succeed(EnvironmentPublishSignatures.EnvironmentPublishSignatures, {
        verify: (input) =>
          Effect.sync(() => {
            verified.push(input);
          }),
      });
      const auth = Layer.succeed(RelayEnvironmentAuth, {
        environmentBearer: (effect) =>
          effect.pipe(
            Effect.provideService(RelayEnvironmentPrincipal, {
              environmentId,
              environmentPublicKey,
            }),
          ),
      });
      const routes = HttpApiBuilder.layer(
        HttpApi.make("RelayApi").add(RelayApi.groups.server),
      ).pipe(
        Layer.provide(
          serverApi.pipe(
            HttpRouter.provideRequest(
              Layer.mergeAll(
                Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
                Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
                Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations, {}),
                Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
              ),
            ),
            Layer.provide([publisher, signatures]),
          ),
        ),
        Layer.provide(auth),
        Layer.provide([NodeServices.layer, NodeHttpPlatform.layer, Etag.layerWeak]),
      );
      const httpEffect = yield* HttpRouter.toHttpEffect(
        Layer.mergeAll(routes, relayNotFoundRoute, relayCors),
      ).pipe(Effect.provideService(HttpRouter.RouterConfig, RELAY_HTTP_ROUTER_CONFIG));
      const threadIds = [
        "b7c8c522-d244-43dc-875f-7224fce79912",
        "t".repeat(512),
        "thread:delegated-task:command%3Amcp%3Ab7c8c522-d244-43dc-875f-7224fce79912%3Adelegate-task%3Agreet-subagent-20260813",
      ];
      for (const threadId of threadIds) {
        const request = HttpServerRequest.fromWeb(
          new Request(
            `https://relay.test/v1/environments/${environmentId}/threads/${encodeURIComponent(threadId)}/agent-activity`,
            {
              method: "POST",
              headers: {
                authorization: "Bearer environment-credential",
                "content-type": "application/json",
              },
              body: '{"state":null,"proof":"signed-proof"}',
            },
          ),
        );
        const response = yield* httpEffect.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        );
        expect(response.status).toBe(200);
      }
      expect(published).toEqual(
        threadIds.map((threadId) => ({
          environmentId,
          environmentPublicKey,
          threadId,
          state: null,
        })),
      );
      expect(verified.map((input) => input.threadId)).toEqual(threadIds);
    }).pipe(Effect.scoped),
  );

  it.effect("redirects the relay root to the API docs", () =>
    Effect.gen(function* () {
      const request = HttpServerRequest.fromWeb(new Request("https://relay.test/"));
      const httpEffect = yield* HttpRouter.toHttpEffect(
        Layer.mergeAll(relayDocsRedirectRoute, relayNotFoundRoute, relayCors),
      );
      const response = yield* httpEffect.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
      );

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe("/docs");
      expect(response.headers["access-control-allow-origin"]).toBe("*");
    }).pipe(Effect.scoped),
  );

  it.effect("returns a CORS-compatible 404 response for unmatched paths", () =>
    Effect.gen(function* () {
      const request = HttpServerRequest.fromWeb(
        new Request("https://relay.test/v1/environmentsd", { method: "GET" }),
      );
      const httpEffect = yield* HttpRouter.toHttpEffect(Layer.merge(relayNotFoundRoute, relayCors));
      const response = yield* httpEffect.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
      );

      expect(response.status).toBe(404);
      expect(response.headers["access-control-allow-origin"]).toBe("*");
    }).pipe(Effect.scoped),
  );
});
