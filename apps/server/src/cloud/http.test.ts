import {
  WORKFLOW_PROTOCOL,
  type WorkflowControl,
  type WorkflowControlResult,
  type WorkflowVmDispatchBinding,
} from "@t3tools/contracts/workflows";
import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as Stream from "effect/Stream";
import {
  HttpClient,
  HttpClientResponse,
  HttpServerRequest,
  type HttpClientRequest,
} from "effect/unstable/http";

import {
  DESKTOP_UPDATE_RESTART_MARKER_FILE,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type OrchestrationProjectShell,
} from "@t3tools/contracts";
import { RelayClientTracer } from "@t3tools/shared/relayTracing";
import {
  normalizeRelayIssuer,
  RELAY_DISPATCH_JOB_REQUEST_TYP,
  RELAY_DISPATCH_JOB_RESPONSE_TYP,
  signRelayJwt,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfigModule from "../config.ts";
import { writeServiceState } from "../serviceLauncher.ts";
import {
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_STATE_FILE,
  SERVICE_STOP_MARKER_FILE,
  type ServiceUpdateRecord,
} from "./serviceProtocol.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { JobRequest } from "../jobs/Services/JobRunner.ts";
import type { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { CLOUD_CLI_DESIRED_LINK_SECRET } from "./CliState.ts";
import * as CliTokenManager from "./CliTokenManager.ts";
import {
  RelayManagedEndpointRecoveryRegistrationRequest,
  RelayOrganizationId,
  WORKFLOW_VM_DISPATCH_RESPONSE_MAX_BYTES,
  type RelayLinkProofRequest,
} from "@t3tools/contracts/relay";
import { THREAD_VM_IDENTITY_SECRET } from "../relay/ThreadVmEnrollment.ts";
import {
  encodeThreadVmInitialState,
  THREAD_VM_INITIAL_STATE_SECRET,
} from "../relay/ThreadVmInitialStateRecord.ts";
import {
  CLOUD_MACHINE_IDENTITY,
  encodeCloudMachineIdentityJson,
  CLOUD_ENDPOINT_CONFIRMED_ORIGIN,
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINKED_USER_ID,
  CLOUD_MINT_PUBLIC_KEY,
  decodeConfirmedOrigin,
  decodeRuntimeConfig,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "./config.ts";
import {
  cloudDispatchJobHandler,
  consumeCloudReplayGuards,
  isSupportedLinkProviderKind,
  linkProofScopes,
  pendingServiceUpdateExists,
  parseManagedEndpointLocalOrigin,
  reconcileDesiredCloudLink,
  reconcileDesiredCloudLinkIfStillDesired,
  recoverManagedCloudTunnel,
  registerManagedCloudTunnelRecovery,
  releaseManagedTunnelOnShutdown,
  startManagedCloudTunnelIfOriginConfirmed,
  type CloudDispatchJobDependencies,
} from "./http.ts";
import {
  managedTunnelStartupAction,
  retryManagedTunnelRegistration,
} from "./managedTunnelStartup.ts";
import { shouldRetryCloudLink } from "./relayResponse.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";
import { traceAuthenticatedRelayRequest, traceRelayRequest } from "./traceRelayRequest.ts";

const storeFailure = (tag: "AlreadyExists" | "PermissionDenied") =>
  new ServerSecretStore.SecretStorePersistError({
    resource: "cloud replay guard",
    cause: PlatformError.systemError({
      _tag: tag,
      module: "FileSystem",
      method: "open",
      pathOrDescriptor: "cloud-replay-guard.bin",
    }),
  });

const unusedSecretStoreOperation = () => Effect.die("unused secret-store operation");
const decodeManagedTunnelRecoveryRegistration = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayManagedEndpointRecoveryRegistrationRequest),
);

const decodeManagedTunnelLinkRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ managedTunnelsEnabled: Schema.Boolean })),
);

function makeSecretStore(
  create: ServerSecretStore.ServerSecretStore["Service"]["create"],
): ServerSecretStore.ServerSecretStore["Service"] {
  return {
    get: unusedSecretStoreOperation,
    set: unusedSecretStoreOperation,
    create,
    getOrCreateRandom: unusedSecretStoreOperation,
    remove: unusedSecretStoreOperation,
  };
}

it("preserves messages surfaced by cloud 500 responses", () => {
  const cause = new Error("cloud operation failed");

  expect([
    new EnvironmentAuth.ServerAuthLinkedCloudAccountVerificationError({ cause }).message,
    new EnvironmentAuth.ServerAuthLinkedCloudAccountReadError({ cause }).message,
    new EnvironmentAuth.ServerAuthLinkedCloudAccountMissingError({}).message,
    new EnvironmentAuth.ServerAuthCloudLinkJwtSigningError({ cause }).message,
    new EnvironmentAuth.ServerAuthCloudMintPublicKeyMissingError({}).message,
    new EnvironmentAuth.ServerAuthCloudRelayIssuerMissingError({}).message,
    new EnvironmentAuth.ServerAuthCloudHealthJwtSigningError({ cause }).message,
    new EnvironmentAuth.ServerAuthCloudMintJwtSigningError({ cause }).message,
  ]).toEqual([
    "Could not verify the linked cloud account.",
    "Could not read the linked cloud account.",
    "Cloud linked user is not installed for this environment.",
    "Failed to sign cloud link JWT.",
    "Cloud mint public key is not installed for this environment.",
    "Cloud relay issuer is not installed for this environment.",
    "Failed to sign cloud health JWT.",
    "Failed to sign cloud mint JWT.",
  ]);
});

describe("consumeCloudReplayGuards", () => {
  it.effect("reports already-created guards as replay conflicts", () =>
    Effect.gen(function* () {
      const consumed = yield* consumeCloudReplayGuards({
        secrets: makeSecretStore(() => Effect.fail(storeFailure("AlreadyExists"))),
        names: ["cloud-jti", "cloud-nonce"],
        value: new Uint8Array(),
      });

      expect(consumed).toBe(false);
    }),
  );

  it.effect("preserves replay-store availability failures", () =>
    Effect.gen(function* () {
      const failure = storeFailure("PermissionDenied");
      const error = yield* Effect.flip(
        consumeCloudReplayGuards({
          secrets: makeSecretStore(() => Effect.fail(failure)),
          names: ["cloud-jti", "cloud-nonce"],
          value: new Uint8Array(),
        }),
      );

      expect(error).toBe(failure);
    }),
  );
});

describe("relay request tracing", () => {
  it.effect("does not accept an unauthenticated request trace parent", () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.Span> = [];
      const productTracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const request = HttpServerRequest.fromWeb(
        new Request("https://environment.example.test/api/t3-cloud/mint-credential", {
          headers: {
            traceparent: "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01",
          },
        }),
      );

      yield* traceRelayRequest(Effect.void.pipe(Effect.withSpan("relay.mint.handler"))).pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        Effect.provideService(RelayClientTracer, Option.some(productTracer)),
      );

      expect(spans).toHaveLength(1);
      const span = spans[0]!;
      expect(span.traceId).not.toBe("0123456789abcdef0123456789abcdef");
      expect(Option.isNone(span.parent)).toBe(true);
    }),
  );

  it.effect("continues an authenticated relay trace with the product tracer", () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.Span> = [];
      const productTracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const request = HttpServerRequest.fromWeb(
        new Request("https://environment.example.test/api/t3-cloud/mint-credential", {
          headers: {
            traceparent: "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01",
          },
        }),
      );

      yield* traceAuthenticatedRelayRequest(
        Effect.void.pipe(Effect.withSpan("relay.mint.handler")),
      ).pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        Effect.provideService(RelayClientTracer, Option.some(productTracer)),
      );

      expect(spans).toHaveLength(1);
      const span = spans[0]!;
      expect(span.traceId).toBe("0123456789abcdef0123456789abcdef");
      expect(Option.getOrUndefined(span.parent)?.spanId).toBe("0123456789abcdef");
    }),
  );
});

describe("reconcileDesiredCloudLink", () => {
  it.effect("requires stored CLI authorization without exposing an HTTP endpoint", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(reconcileDesiredCloudLink("http://127.0.0.1:3774"));

      expect(error).toMatchObject({
        _tag: "EnvironmentHttpUnauthorizedError",
        message: "Run `t3 connect link` to authorize this environment.",
      });
    }).pipe(
      Effect.provideService(
        ServerSecretStore.ServerSecretStore,
        makeSecretStore(unusedSecretStoreOperation),
      ),
      Effect.provideService(
        ServerEnvironment.ServerEnvironment,
        ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: unusedSecretStoreOperation(),
          getDescriptor: unusedSecretStoreOperation(),
        }),
      ),
      Effect.provideService(
        ManagedEndpointRuntime.CloudManagedEndpointRuntime,
        ManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
          applyConfig: unusedSecretStoreOperation,
          recoveryRequests: Stream.empty,
          requestRecovery: () => Effect.void,
          withLinkStateLock: (effect) => effect,
        } satisfies ManagedEndpointRuntime.CloudManagedEndpointRuntime["Service"]),
      ),
      Effect.provideService(
        EnvironmentAuth.EnvironmentAuth,
        EnvironmentAuth.EnvironmentAuth.of({} as EnvironmentAuth.EnvironmentAuth["Service"]),
      ),
      Effect.provideService(
        CliTokenManager.CloudCliTokenManager,
        CliTokenManager.CloudCliTokenManager.of({
          get: unusedSecretStoreOperation(),
          getExisting: Effect.succeedNone,
          hasCredential: unusedSecretStoreOperation(),
          store: () => unusedSecretStoreOperation(),
          clear: unusedSecretStoreOperation(),
        }),
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => unusedSecretStoreOperation()),
      ),
      Effect.provide(NodeServices.layer),
    ),
  );
});

describe("parseManagedEndpointLocalOrigin", () => {
  it.each([
    {
      input: "http://127.0.0.1:80",
      httpBaseUrl: "http://127.0.0.1",
      wsBaseUrl: "ws://127.0.0.1",
      port: 80,
    },
    {
      input: "https://127.0.0.1:443",
      httpBaseUrl: "https://127.0.0.1",
      wsBaseUrl: "wss://127.0.0.1",
      port: 443,
    },
  ])("accepts an explicit default port in $input", ({ input, httpBaseUrl, wsBaseUrl, port }) => {
    expect(parseManagedEndpointLocalOrigin(input)).toEqual({
      httpBaseUrl,
      wsBaseUrl,
      origin: { localHttpHost: "127.0.0.1", localHttpPort: port },
    });
  });

  it.each([
    "ftp://127.0.0.1:3773",
    "http://user:password@127.0.0.1:3773",
    "http://127.0.0.1:3773/api",
    "http://127.0.0.1:3773?mode=test",
    "http://127.0.0.1:3773#fragment",
  ])("rejects non-origin URL %s", (input) => {
    expect(() => parseManagedEndpointLocalOrigin(input)).toThrow("Invalid local origin");
  });
});

describe("releaseManagedTunnelOnShutdown", () => {
  const cliToken: CliTokenManager.PersistedToken = {
    accessToken: "cli-access-token",
    refreshToken: "cli-refresh-token",
    expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
  };

  function makeMemorySecretStore(initial: Iterable<readonly [string, string]> = []) {
    const values = new Map<string, Uint8Array>(
      Array.from(initial, ([name, value]) => [name, new TextEncoder().encode(value)] as const),
    );
    const store: ServerSecretStore.ServerSecretStore["Service"] = {
      get: (name) => Effect.sync(() => Option.fromNullishOr(values.get(name))),
      set: (name, value) =>
        Effect.sync(() => {
          values.set(name, value);
        }),
      create: (name, value) =>
        Effect.sync(() => {
          values.set(name, value);
        }),
      getOrCreateRandom: unusedSecretStoreOperation,
      remove: (name) =>
        Effect.sync(() => {
          values.delete(name);
        }),
    };
    return { store, values };
  }

  interface ReleaseHarness {
    readonly store: ServerSecretStore.ServerSecretStore["Service"];
    readonly applyConfigCalls: Array<unknown>;
    readonly requests: Array<HttpClientRequest.HttpClientRequest>;
    readonly onRequest?: (request: HttpClientRequest.HttpClientRequest) => Effect.Effect<void>;
    readonly respond?: () => Response;
    readonly respondEffect?: Effect.Effect<Response>;
  }

  // Writes the launcher's durable state file into this test's baseDir with
  // the launcher's own writer; the release reads it to detect an in-flight
  // update handoff.
  const writeLauncherState = (update: ServiceUpdateRecord) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const config = yield* ServerConfigModule.ServerConfig;
      const statePath = path.join(config.baseDir, "runtime", SERVICE_STATE_FILE);
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "0.0.30",
          update,
        }),
      );
    });

  // Writes the marker the desktop app leaves just before it stops its backend
  // to install an update, and returns when it was written.
  const writeDesktopUpdateRestartMarker = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfigModule.ServerConfig;
    const runtimeDir = path.join(config.baseDir, "runtime");
    const markerPath = path.join(runtimeDir, DESKTOP_UPDATE_RESTART_MARKER_FILE);
    yield* fs.makeDirectory(runtimeDir, { recursive: true });
    yield* fs.writeFileString(markerPath, "");
    const { mtime } = yield* fs.stat(markerPath);
    return Option.getOrThrow(mtime).getTime();
  });

  const provideReleaseHarness =
    (harness: ReleaseHarness) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, harness.store),
        Effect.provideService(
          ServerEnvironment.ServerEnvironment,
          ServerEnvironment.ServerEnvironment.of({
            getEnvironmentId: Effect.succeed(EnvironmentId.make("env_123")),
            getDescriptor: Effect.die("unused"),
          }),
        ),
        Effect.provideService(
          ManagedEndpointRuntime.CloudManagedEndpointRuntime,
          ManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
            applyConfig: (config) =>
              Effect.sync(() => {
                harness.applyConfigCalls.push(config);
                return config === null
                  ? ({
                      status: "disabled",
                    } satisfies ManagedEndpointRuntime.CloudManagedEndpointRuntimeStatus)
                  : ({
                      status: "running",
                      providerKind: "cloudflare_tunnel",
                      pid: 123,
                    } satisfies ManagedEndpointRuntime.CloudManagedEndpointRuntimeStatus);
              }),
            recoveryRequests: Stream.empty,
            requestRecovery: () => Effect.void,
            withLinkStateLock: (effect) => effect,
          }),
        ),
        Effect.provideService(
          EnvironmentAuth.EnvironmentAuth,
          EnvironmentAuth.EnvironmentAuth.of({} as EnvironmentAuth.EnvironmentAuth["Service"]),
        ),
        Effect.provideService(
          CliTokenManager.CloudCliTokenManager,
          CliTokenManager.CloudCliTokenManager.of({
            get: unusedSecretStoreOperation(),
            getExisting: Effect.succeedSome(cliToken),
            hasCredential: unusedSecretStoreOperation(),
            store: () => unusedSecretStoreOperation(),
            clear: unusedSecretStoreOperation(),
          }),
        ),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              harness.requests.push(request);
            }).pipe(
              Effect.andThen(harness.onRequest?.(request) ?? Effect.void),
              Effect.andThen(
                harness.respondEffect ??
                  Effect.sync(() => (harness.respond ?? (() => Response.json({ ok: true })))()),
              ),
              Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
            ),
          ),
        ),
        // The release consults the launcher state file under the configured
        // baseDir, so every harness run gets a scoped temp baseDir.
        Effect.provide(
          ServerConfigModule.layerTest("/", { prefix: "t3-http-release-test-" }).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
        Effect.scoped,
      );

  // The persisted state of a CLI-managed link whose tunnel is releasable.
  const managedLinkSecrets = [
    [CLOUD_ENDPOINT_RUNTIME_CONFIG, "runtime-config"],
    [CLOUD_ENDPOINT_CONFIRMED_ORIGIN, "confirmed-origin"],
    [RELAY_URL_SECRET, "https://relay.example.test"],
    [CLOUD_CLI_DESIRED_LINK_SECRET, "managed"],
  ] as const;

  it.effect(
    "keeps cached link secrets and makes no provisioning requests when tunnels are disabled",
    () => {
      const { store, values } = makeMemorySecretStore(managedLinkSecrets);
      const initial = new Map(values);
      const applyConfigCalls: Array<unknown> = [];
      const requests: Array<HttpClientRequest.HttpClientRequest> = [];
      const disabled = {
        _tag: "EnvironmentCloudEndpointUnavailableError",
        endpointRuntimeStatus: { status: "disabled" },
      };
      return Effect.gen(function* () {
        expect(yield* startManagedCloudTunnelIfOriginConfirmed("http://127.0.0.1:3773")).toBe(
          false,
        );
        expect(
          yield* Effect.flip(registerManagedCloudTunnelRecovery("http://127.0.0.1:3773")),
        ).toMatchObject(disabled);
        expect(
          yield* Effect.flip(recoverManagedCloudTunnel("http://127.0.0.1:3773")),
        ).toMatchObject(disabled);
        expect(
          yield* Effect.flip(reconcileDesiredCloudLink("http://127.0.0.1:3773")),
        ).toMatchObject(disabled);
        expect(yield* releaseManagedTunnelOnShutdown()).toBe(false);
        expect(requests).toEqual([]);
        expect(applyConfigCalls).toEqual([]);
        expect(values).toEqual(initial);
      }).pipe(
        provideReleaseHarness({ store, applyConfigCalls, requests }),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { T3CODE_DISABLE_MANAGED_TUNNELS: "1" } }),
          ),
        ),
      );
    },
  );

  it.effect("still links a publish-only identity when managed tunnels are disabled", () => {
    const { store, values } = makeMemorySecretStore([
      [CLOUD_CLI_DESIRED_LINK_SECRET, "publish_only"],
    ]);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    const mintKeyPair = NodeCrypto.generateKeyPairSync("ed25519", {
      publicKeyEncoding: { format: "pem", type: "spki" },
      privateKeyEncoding: { format: "pem", type: "pkcs8" },
    });
    const descriptor = {
      environmentId: EnvironmentId.make("env_123"),
      label: "Test environment",
      platform: { os: "linux", arch: "arm64" },
      serverVersion: "0.0.0-test",
      capabilities: { repositoryIdentity: true },
    } as const;
    return Effect.gen(function* () {
      expect(yield* reconcileDesiredCloudLink("http://127.0.0.1:3773")).toBe("publish_only");
      expect(requests.map((request) => request.url)).toEqual([
        "http://127.0.0.1:8610/v1/client/environment-link-challenges",
        "http://127.0.0.1:8610/v1/client/environment-links",
      ]);
      for (const request of requests) {
        const body = request.body;
        expect(body._tag).toBe("Uint8Array");
        if (body._tag === "Uint8Array") {
          expect(
            yield* decodeManagedTunnelLinkRequest(new TextDecoder().decode(body.body)),
          ).toMatchObject({
            managedTunnelsEnabled: false,
          });
        }
      }
      expect(applyConfigCalls).toEqual([null]);
      expect(new TextDecoder().decode(values.get(CLOUD_LINKED_USER_ID))).toBe("user-123");
      expect(new TextDecoder().decode(values.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET))).toBe(
        "environment-credential",
      );
    }).pipe(
      Effect.provideService(
        ServerEnvironment.ServerEnvironment,
        ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: Effect.succeed(descriptor.environmentId),
          getDescriptor: Effect.succeed(descriptor),
        }),
      ),
      provideReleaseHarness({
        store,
        applyConfigCalls,
        requests,
        respond: () =>
          requests.length === 1
            ? Response.json({ challenge: "test-challenge", expiresAt: "2030-01-01T00:00:00Z" })
            : Response.json({
                ok: true,
                cloudUserId: "user-123",
                environmentId: "env_123",
                endpoint: {
                  httpBaseUrl: "http://127.0.0.1:3773",
                  wsBaseUrl: "ws://127.0.0.1:3773",
                  providerKind: "manual",
                },
                endpointRuntime: null,
                relayIssuer: "http://127.0.0.1:8610",
                environmentCredential: "environment-credential",
                cloudMintPublicKey: mintKeyPair.publicKey,
              }),
      }),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              T3CODE_DISABLE_MANAGED_TUNNELS: "1",
              T3CODE_RELAY_URL: "http://127.0.0.1:8610",
            },
          }),
        ),
      ),
    );
  });

  it.effect("does not recreate a link that was unlinked while startup registration retried", () => {
    const { store, values } = makeMemorySecretStore(managedLinkSecrets);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      // Registration started while this marker existed. Unlink removes it
      // before startup receives the relay's final not_linked response.
      values.delete(CLOUD_CLI_DESIRED_LINK_SECRET);

      expect(yield* reconcileDesiredCloudLinkIfStillDesired("http://127.0.0.1:3773")).toBeNull();
      expect(requests).toEqual([]);
      expect(applyConfigCalls).toEqual([]);
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });

  it.effect("stops the connector, releases the relay tunnel, and drops the dead token", () => {
    const { store, values } = makeMemorySecretStore(managedLinkSecrets);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      const released = yield* releaseManagedTunnelOnShutdown();

      expect(released).toBe(true);
      expect(applyConfigCalls).toEqual([null]);
      expect(requests).toHaveLength(1);
      const request = requests[0]!;
      expect(request.method).toBe("DELETE");
      expect(request.url).toBe(
        "https://relay.example.test/v1/client/environment-links/env_123/tunnel",
      );
      expect(request.headers.authorization).toBe("Bearer cli-access-token");
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(false);
      expect(values.has(CLOUD_ENDPOINT_CONFIRMED_ORIGIN)).toBe(false);
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });

  it.effect("does nothing for links without a stored managed tunnel runtime config", () => {
    const { store } = makeMemorySecretStore();
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      const released = yield* releaseManagedTunnelOnShutdown();

      expect(released).toBe(false);
      expect(applyConfigCalls).toEqual([]);
      expect(requests).toEqual([]);
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });

  it.effect("leaves the tunnel of a web/mobile-installed link untouched", () => {
    // A managed runtime config without a CLI-desired link: the environment was
    // linked by a web/mobile client, and nothing re-provisions the tunnel on
    // the next boot, so shutdown must not release it.
    const { store, values } = makeMemorySecretStore([
      [CLOUD_ENDPOINT_RUNTIME_CONFIG, "runtime-config"],
      [RELAY_URL_SECRET, "https://relay.example.test"],
    ]);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      const released = yield* releaseManagedTunnelOnShutdown();

      expect(released).toBe(false);
      expect(applyConfigCalls).toEqual([]);
      expect(requests).toEqual([]);
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(true);
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });

  it.effect("leaves the tunnel of a publish-only desired link untouched", () => {
    const { store, values } = makeMemorySecretStore([
      [CLOUD_ENDPOINT_RUNTIME_CONFIG, "runtime-config"],
      [RELAY_URL_SECRET, "https://relay.example.test"],
      [CLOUD_CLI_DESIRED_LINK_SECRET, "publish_only"],
    ]);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      const released = yield* releaseManagedTunnelOnShutdown();

      expect(released).toBe(false);
      expect(applyConfigCalls).toEqual([]);
      expect(requests).toEqual([]);
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(true);
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });

  it.effect("keeps the tunnel when shutdown hands off to a pending update", () => {
    const { store, values } = makeMemorySecretStore(managedLinkSecrets);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      yield* writeLauncherState({
        id: "update-1",
        fromVersion: "0.0.30",
        targetVersion: "0.0.31",
        dbPath: "/tmp/state.sqlite",
        status: "pending",
      });

      const released = yield* releaseManagedTunnelOnShutdown();

      // The launcher restarts a server immediately, so the tunnel is not
      // orphaned; keeping it avoids the hostname route re-propagation that
      // dominates update downtime. The stored config must survive so the
      // next boot respawns the connector against the same tunnel.
      expect(released).toBe(false);
      expect(applyConfigCalls).toEqual([]);
      expect(requests).toEqual([]);
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(true);
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });

  it.effect("keeps the tunnel once when the desktop app restarts it for an update", () => {
    const { store, values } = makeMemorySecretStore(managedLinkSecrets);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      yield* TestClock.setTime(yield* writeDesktopUpdateRestartMarker);

      expect(yield* releaseManagedTunnelOnShutdown()).toBe(false);
      expect(requests).toEqual([]);
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(true);

      // The shutdown consumed the marker, so a later quit releases the tunnel.
      expect(yield* releaseManagedTunnelOnShutdown()).toBe(true);
      expect(requests).toHaveLength(1);
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });

  it.effect("releases the tunnel when the desktop update marker is stale", () => {
    const { store } = makeMemorySecretStore(managedLinkSecrets);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      const writtenAt = yield* writeDesktopUpdateRestartMarker;
      yield* TestClock.setTime(writtenAt + Duration.toMillis(Duration.minutes(2)));

      expect(yield* releaseManagedTunnelOnShutdown()).toBe(true);
      expect(requests).toHaveLength(1);
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });

  it.effect("still releases a pending update when the launcher is stopping", () => {
    // `t3 service uninstall` or `systemctl stop` during the pending window:
    // the launcher writes its stop marker before signalling the child, so no
    // replacement server is coming and the tunnel must not be kept.
    const { store, values } = makeMemorySecretStore(managedLinkSecrets);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      yield* writeLauncherState({
        id: "update-1",
        fromVersion: "0.0.30",
        targetVersion: "0.0.31",
        dbPath: "/tmp/state.sqlite",
        status: "pending",
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfigModule.ServerConfig;
      yield* fs.writeFileString(path.join(config.baseDir, "runtime", SERVICE_STOP_MARKER_FILE), "");

      expect(yield* pendingServiceUpdateExists).toBe(true);
      const released = yield* releaseManagedTunnelOnShutdown();

      expect(released).toBe(true);
      expect(requests).toHaveLength(1);
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(false);
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });

  it.effect("still releases when the recorded update already settled", () => {
    const { store, values } = makeMemorySecretStore(managedLinkSecrets);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      yield* writeLauncherState({
        id: "update-1",
        fromVersion: "0.0.30",
        targetVersion: "0.0.31",
        status: "committed",
      });

      const released = yield* releaseManagedTunnelOnShutdown();

      expect(released).toBe(true);
      expect(requests).toHaveLength(1);
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(false);
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });

  it.effect("keeps a runtime config that a fast restart replaced mid-release", () => {
    const { store, values } = makeMemorySecretStore(managedLinkSecrets);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    const freshConfig = new TextEncoder().encode("fresh-runtime-config");

    return Effect.gen(function* () {
      const released = yield* releaseManagedTunnelOnShutdown();

      expect(released).toBe(true);
      // The finalizer only drops the config it released; the one written by
      // the restarted process while the DELETE was in flight stays.
      expect(values.get(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(freshConfig);
    }).pipe(
      provideReleaseHarness({
        store,
        applyConfigCalls,
        requests,
        respond: () => {
          // A restarted process reconciled and stored a fresh connector config
          // while this shutdown's release request was in flight.
          values.set(CLOUD_ENDPOINT_RUNTIME_CONFIG, freshConfig);
          return Response.json({ ok: true });
        },
      }),
    );
  });

  it.effect("keeps the stored connector token when the relay skipped the release", () => {
    // ok:false means a concurrent provision owns the recorded tunnel, so the
    // stored runtime config (possibly freshly written by that provision) must
    // survive.
    const { store, values } = makeMemorySecretStore(managedLinkSecrets);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      const released = yield* releaseManagedTunnelOnShutdown();

      expect(released).toBe(false);
      expect(requests).toHaveLength(1);
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(true);
    }).pipe(
      provideReleaseHarness({
        store,
        applyConfigCalls,
        requests,
        respond: () => Response.json({ ok: false }),
      }),
    );
  });

  it.effect("keeps the stored connector token when the relay release request fails", () => {
    const { store, values } = makeMemorySecretStore(managedLinkSecrets);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      const result = yield* Effect.result(releaseManagedTunnelOnShutdown());

      expect(result._tag).toBe("Failure");
      expect(requests).toHaveLength(1);
      // The tunnel still exists, so the stored token stays valid across the
      // restart and the next boot can bring the connector back immediately.
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(true);
    }).pipe(
      provideReleaseHarness({
        store,
        applyConfigCalls,
        requests,
        respond: () => Response.json({ ok: false }, { status: 503 }),
      }),
    );
  });

  it.effect("registers an existing tunnel and starts the confirmed connector", () => {
    const { store } = makeMemorySecretStore([
      [
        CLOUD_ENDPOINT_RUNTIME_CONFIG,
        '{"providerKind":"cloudflare_tunnel","connectorToken":"existing-token","tunnelId":"existing-tunnel"}',
      ],
      [RELAY_URL_SECRET, "https://relay.example.test"],
      [CLOUD_LINKED_USER_ID, "user-123"],
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "environment-credential"],
    ]);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      expect(yield* registerManagedCloudTunnelRecovery("http://127.0.0.1:3773")).toMatchObject({
        status: "ready",
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]?.method).toBe("POST");
      expect(requests[0]?.url).toBe(
        "https://relay.example.test/v1/environments/env_123/tunnel/recovery",
      );
      expect(requests[0]?.headers.authorization).toBe("Bearer environment-credential");
      const body = requests[0]?.body;
      expect(body?._tag).toBe("Uint8Array");
      if (body?._tag === "Uint8Array") {
        expect(
          yield* decodeManagedTunnelRecoveryRegistration(new TextDecoder().decode(body.body)),
        ).toMatchObject({
          cloudUserId: "user-123",
          tunnelId: "existing-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        });
      }
      expect(applyConfigCalls).toHaveLength(1);
    }).pipe(
      provideReleaseHarness({
        store,
        applyConfigCalls,
        requests,
        respond: () => Response.json({ status: "ready" }),
      }),
    );
  });

  it.effect("reconciles a changed port after a relay outage outlasts the startup fallback", () => {
    const config = {
      providerKind: "cloudflare_tunnel" as const,
      connectorToken: "existing-token",
      tunnelId: "existing-tunnel",
    };
    const { store } = makeMemorySecretStore([
      [CLOUD_ENDPOINT_RUNTIME_CONFIG, JSON.stringify(config)],
      [
        CLOUD_ENDPOINT_CONFIRMED_ORIGIN,
        JSON.stringify({
          config,
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      ],
      [RELAY_URL_SECRET, "https://relay.example.test"],
      [CLOUD_LINKED_USER_ID, "user-123"],
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "environment-credential"],
    ]);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    let relayAvailable = false;
    const localOrigin = "http://127.0.0.1:4884";

    return Effect.gen(function* () {
      const fallbackStarted = yield* Deferred.make<void>();
      const firstFailure = yield* Deferred.make<void>();
      expect(yield* startManagedCloudTunnelIfOriginConfirmed(localOrigin)).toBe(false);
      const registration = yield* Effect.forkChild(
        retryManagedTunnelRegistration(
          registerManagedCloudTunnelRecovery(localOrigin).pipe(
            Effect.tapError(() => Deferred.succeed(firstFailure, undefined)),
          ),
          shouldRetryCloudLink,
          startManagedCloudTunnelIfOriginConfirmed(localOrigin, {
            requireConfirmedOrigin: false,
          }).pipe(
            Effect.orDie,
            Effect.tap((started) => {
              expect(started).toBe(true);
              return Deferred.succeed(fallbackStarted, undefined);
            }),
            Effect.asVoid,
          ),
        ),
        { startImmediately: true },
      );
      yield* Deferred.await(firstFailure);
      yield* TestClock.adjust("15 minutes");
      yield* Effect.raceFirst(
        Deferred.await(fallbackStarted),
        Fiber.join(registration).pipe(
          Effect.andThen(Effect.die("Registration ended before starting the fallback")),
        ),
      );
      expect(applyConfigCalls).toEqual([config]);
      const attemptsBeforeRecovery = requests.length;

      relayAvailable = true;
      yield* TestClock.adjust("1 minute");
      expect(yield* Fiber.join(registration)).toMatchObject({ status: "ready" });
      expect(requests.length).toBeGreaterThan(attemptsBeforeRecovery);
      const marker = yield* store.get(CLOUD_ENDPOINT_CONFIRMED_ORIGIN);
      expect(Option.isSome(marker)).toBe(true);
      if (Option.isSome(marker)) {
        expect(
          Option.getOrThrow(decodeConfirmedOrigin(new TextDecoder().decode(marker.value))),
        ).toEqual({
          config,
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 4884 },
        });
      }
    }).pipe(
      provideReleaseHarness({
        store,
        applyConfigCalls,
        requests,
        respond: () =>
          relayAvailable
            ? Response.json({ status: "ready" })
            : Response.json({ message: "relay unavailable" }, { status: 503 }),
      }),
    );
  });

  it.effect(
    "starts a connector with a marker for the current origin without contacting relay",
    () => {
      const configJson =
        '{"providerKind":"cloudflare_tunnel","connectorToken":"existing-token","tunnelId":"existing-tunnel"}';
      const config = {
        providerKind: "cloudflare_tunnel" as const,
        connectorToken: "existing-token",
        tunnelId: "existing-tunnel",
      };
      const { store } = makeMemorySecretStore([
        [CLOUD_ENDPOINT_RUNTIME_CONFIG, configJson],
        [
          CLOUD_ENDPOINT_CONFIRMED_ORIGIN,
          `{"config":${configJson},"origin":{"localHttpHost":"127.0.0.1","localHttpPort":3773}}`,
        ],
      ]);
      const applyConfigCalls: Array<unknown> = [];
      const requests: Array<HttpClientRequest.HttpClientRequest> = [];

      return Effect.gen(function* () {
        expect(yield* startManagedCloudTunnelIfOriginConfirmed("http://127.0.0.1:3773")).toBe(true);
        expect(applyConfigCalls).toEqual([config]);
        expect(requests).toEqual([]);
      }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
    },
  );

  it.effect.each([
    { name: "missing", marker: undefined, origin: "http://127.0.0.1:3773" },
    {
      name: "stale",
      marker:
        '{"config":{"providerKind":"cloudflare_tunnel","connectorToken":"existing-token","tunnelId":"existing-tunnel"},"origin":{"localHttpHost":"127.0.0.1","localHttpPort":3773}}',
      origin: "http://127.0.0.1:4884",
    },
  ])("does not start a connector with a $name origin marker", ({ marker, origin }) => {
    const entries: Array<readonly [string, string]> = [
      [
        CLOUD_ENDPOINT_RUNTIME_CONFIG,
        '{"providerKind":"cloudflare_tunnel","connectorToken":"existing-token","tunnelId":"existing-tunnel"}',
      ],
    ];
    if (marker !== undefined) entries.push([CLOUD_ENDPOINT_CONFIRMED_ORIGIN, marker]);
    const { store } = makeMemorySecretStore(entries);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      expect(yield* startManagedCloudTunnelIfOriginConfirmed(origin)).toBe(false);
      expect(applyConfigCalls).toEqual([]);
      expect(requests).toEqual([]);
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });

  it.effect(
    "starts the stored connector without a marker when confirmation is not required",
    () => {
      const config = {
        providerKind: "cloudflare_tunnel" as const,
        connectorToken: "existing-token",
        tunnelId: "existing-tunnel",
      };
      const { store } = makeMemorySecretStore([
        [CLOUD_ENDPOINT_RUNTIME_CONFIG, JSON.stringify(config)],
      ]);
      const applyConfigCalls: Array<unknown> = [];
      const requests: Array<HttpClientRequest.HttpClientRequest> = [];

      return Effect.gen(function* () {
        expect(
          yield* startManagedCloudTunnelIfOriginConfirmed("http://127.0.0.1:3773", {
            requireConfirmedOrigin: false,
          }),
        ).toBe(true);
        expect(applyConfigCalls).toEqual([config]);
        expect(requests).toEqual([]);
      }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
    },
  );

  it.effect.each(["replaced", "removed"] as const)(
    "does not activate a tunnel when its runtime config is %s during registration",
    (mutation) => {
      const originalConfig =
        '{"providerKind":"cloudflare_tunnel","connectorToken":"existing-token","tunnelId":"existing-tunnel"}';
      const { store, values } = makeMemorySecretStore([
        [CLOUD_ENDPOINT_RUNTIME_CONFIG, originalConfig],
        [RELAY_URL_SECRET, "https://relay.example.test"],
        [CLOUD_LINKED_USER_ID, "user-123"],
        [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "environment-credential"],
      ]);
      const applyConfigCalls: Array<unknown> = [];
      const requests: Array<HttpClientRequest.HttpClientRequest> = [];

      return Effect.gen(function* () {
        expect(yield* registerManagedCloudTunnelRecovery("http://127.0.0.1:3773")).toEqual({
          status: "superseded",
        });
        expect(applyConfigCalls).toEqual([]);
        expect(values.has(CLOUD_ENDPOINT_CONFIRMED_ORIGIN)).toBe(false);
      }).pipe(
        provideReleaseHarness({
          store,
          applyConfigCalls,
          requests,
          respond: () => {
            if (mutation === "replaced") {
              values.set(
                CLOUD_ENDPOINT_RUNTIME_CONFIG,
                new TextEncoder().encode(
                  '{"providerKind":"cloudflare_tunnel","connectorToken":"fresh-token","tunnelId":"fresh-tunnel"}',
                ),
              );
            } else {
              values.delete(CLOUD_ENDPOINT_RUNTIME_CONFIG);
            }
            return Response.json({ status: "ready" });
          },
        }),
      );
    },
  );

  it.effect("requests startup recovery for a legacy config without a recorded tunnel ID", () => {
    const { store } = makeMemorySecretStore([
      [
        CLOUD_ENDPOINT_RUNTIME_CONFIG,
        '{"providerKind":"cloudflare_tunnel","connectorToken":"token"}',
      ],
      [RELAY_URL_SECRET, "https://relay.example.test"],
      [CLOUD_LINKED_USER_ID, "user-123"],
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "environment-credential"],
    ]);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      const registration = yield* registerManagedCloudTunnelRecovery("http://127.0.0.1:3773");
      expect(registration).toEqual({
        status: "recovery_required",
        config: { providerKind: "cloudflare_tunnel", connectorToken: "token" },
      });
      expect(
        managedTunnelStartupAction({
          wantsCliLink: false,
          registration,
        }),
      ).toEqual({
        action: "request_recovery",
        config: { providerKind: "cloudflare_tunnel", connectorToken: "token" },
      });
      expect(requests).toEqual([]);
      expect(applyConfigCalls).toEqual([]);
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });

  it.effect("recovers a web-linked tunnel with its environment credential", () => {
    const oldConfig =
      '{"providerKind":"cloudflare_tunnel","connectorToken":"old-token","tunnelId":"old-tunnel"}';
    const nextConfig = {
      providerKind: "cloudflare_tunnel",
      connectorToken: "new-token",
      tunnelId: "new-tunnel",
    } as const;
    const { store, values } = makeMemorySecretStore([
      [CLOUD_ENDPOINT_RUNTIME_CONFIG, oldConfig],
      [RELAY_URL_SECRET, "https://relay.example.test"],
      [CLOUD_LINKED_USER_ID, "user-123"],
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "environment-credential"],
    ]);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      expect(yield* recoverManagedCloudTunnel("http://127.0.0.1:3773")).toBe(true);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.method).toBe("POST");
      expect(requests[0]?.url).toBe("https://relay.example.test/v1/environments/env_123/tunnel");
      expect(requests[0]?.headers.authorization).toBe("Bearer environment-credential");
      expect(applyConfigCalls).toEqual([nextConfig]);
      expect(
        Option.getOrNull(
          decodeRuntimeConfig(new TextDecoder().decode(values.get(CLOUD_ENDPOINT_RUNTIME_CONFIG))),
        ),
      ).toEqual(nextConfig);
    }).pipe(
      provideReleaseHarness({
        store,
        applyConfigCalls,
        requests,
        respond: () =>
          Response.json({
            endpoint: {
              httpBaseUrl: "https://environment.example.test/",
              wsBaseUrl: "wss://environment.example.test/ws",
              providerKind: "cloudflare_tunnel",
            },
            endpointRuntime: nextConfig,
          }),
      }),
    );
  });

  it.effect("allows managed tunnel provisioning to take longer than ten seconds", () =>
    Effect.gen(function* () {
      const oldConfig =
        '{"providerKind":"cloudflare_tunnel","connectorToken":"old-token","tunnelId":"old-tunnel"}';
      const nextConfig = {
        providerKind: "cloudflare_tunnel" as const,
        connectorToken: "new-token",
        tunnelId: "new-tunnel",
      };
      const { store } = makeMemorySecretStore([
        [CLOUD_ENDPOINT_RUNTIME_CONFIG, oldConfig],
        [RELAY_URL_SECRET, "https://relay.example.test"],
        [CLOUD_LINKED_USER_ID, "user-123"],
        [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "environment-credential"],
      ]);
      const applyConfigCalls: Array<unknown> = [];
      const requests: Array<HttpClientRequest.HttpClientRequest> = [];
      const requestStarted = yield* Deferred.make<void>();
      const response = yield* Deferred.make<Response>();
      const recovery = yield* recoverManagedCloudTunnel("http://127.0.0.1:3773").pipe(
        provideReleaseHarness({
          store,
          applyConfigCalls,
          requests,
          onRequest: () => Deferred.succeed(requestStarted, undefined),
          respondEffect: Deferred.await(response),
        }),
        Effect.forkChild({ startImmediately: true }),
      );

      yield* Deferred.await(requestStarted);
      expect(requests).toHaveLength(1);
      yield* TestClock.adjust("11 seconds");
      yield* Effect.yieldNow;
      yield* Deferred.succeed(
        response,
        Response.json({
          endpoint: {
            httpBaseUrl: "https://environment.example.test/",
            wsBaseUrl: "wss://environment.example.test/ws",
            providerKind: "cloudflare_tunnel",
          },
          endpointRuntime: nextConfig,
        }),
      );

      expect(yield* Fiber.join(recovery)).toBe(true);
      expect(requests).toHaveLength(1);
      expect(applyConfigCalls).toEqual([nextConfig]);
    }),
  );

  it.effect("does not recover an environment without a managed tunnel credential", () => {
    const { store } = makeMemorySecretStore([
      [CLOUD_ENDPOINT_RUNTIME_CONFIG, "old-config"],
      [RELAY_URL_SECRET, "https://relay.example.test"],
    ]);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      expect(yield* recoverManagedCloudTunnel("http://127.0.0.1:3773")).toBe(false);
      expect(applyConfigCalls).toEqual([]);
      expect(requests).toEqual([]);
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });

  it.effect("ignores recovery requests for a tunnel that has already been replaced", () => {
    const { store } = makeMemorySecretStore([
      [
        CLOUD_ENDPOINT_RUNTIME_CONFIG,
        '{"providerKind":"cloudflare_tunnel","connectorToken":"current-token","tunnelId":"current-tunnel"}',
      ],
      [RELAY_URL_SECRET, "https://relay.example.test"],
      [CLOUD_LINKED_USER_ID, "user-123"],
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "environment-credential"],
    ]);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      expect(
        yield* recoverManagedCloudTunnel("http://127.0.0.1:3773", {
          providerKind: "cloudflare_tunnel",
          connectorToken: "old-token",
          tunnelId: "old-tunnel",
        }),
      ).toBe(false);
      expect(requests).toEqual([]);
      expect(applyConfigCalls).toEqual([]);
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });

  it.effect.each([
    { status: 401, errorTag: "EnvironmentHttpUnauthorizedError" },
    { status: 403, errorTag: "EnvironmentHttpForbiddenError" },
    { status: 409, errorTag: "EnvironmentHttpBadRequestError" },
  ])("preserves a permanent $status relay recovery failure", ({ status, errorTag }) => {
    const { store } = makeMemorySecretStore([
      [CLOUD_ENDPOINT_RUNTIME_CONFIG, "old-config"],
      [RELAY_URL_SECRET, "https://relay.example.test"],
      [CLOUD_LINKED_USER_ID, "user-123"],
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "environment-credential"],
    ]);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      const error = yield* Effect.flip(recoverManagedCloudTunnel("http://127.0.0.1:3773"));

      expect(error._tag).toBe(errorTag);
      expect(requests).toHaveLength(1);
      expect(applyConfigCalls).toEqual([]);
    }).pipe(
      provideReleaseHarness({
        store,
        applyConfigCalls,
        requests,
        respond: () => Response.json({}, { status }),
      }),
    );
  });

  it.effect("keeps a tunnel configuration replaced during recovery", () => {
    const { store, values } = makeMemorySecretStore([
      [CLOUD_ENDPOINT_RUNTIME_CONFIG, "old-config"],
      [RELAY_URL_SECRET, "https://relay.example.test"],
      [CLOUD_LINKED_USER_ID, "user-123"],
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "environment-credential"],
    ]);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    const freshConfig = new TextEncoder().encode("fresh-config");

    return Effect.gen(function* () {
      expect(yield* recoverManagedCloudTunnel("http://127.0.0.1:3773")).toBe(false);
      expect(values.get(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(freshConfig);
      expect(applyConfigCalls).toEqual([]);
    }).pipe(
      provideReleaseHarness({
        store,
        applyConfigCalls,
        requests,
        respond: () => {
          values.set(CLOUD_ENDPOINT_RUNTIME_CONFIG, freshConfig);
          return Response.json({
            endpoint: {
              httpBaseUrl: "https://environment.example.test/",
              wsBaseUrl: "wss://environment.example.test/ws",
              providerKind: "cloudflare_tunnel",
            },
            endpointRuntime: {
              providerKind: "cloudflare_tunnel",
              connectorToken: "replacement-token",
            },
          });
        },
      }),
    );
  });
});

describe("cloudDispatchJobHandler", () => {
  const RELAY_ISSUER = "https://relay.example.test";
  const ENVIRONMENT_ID = EnvironmentId.make("env_dispatch");
  const LINKED_CLOUD_USER_ID = "cloud-user-1";
  const REPOSITORY_CANONICAL_KEY = "github.com/acme/widgets";
  const WORKSPACE_ROOT = "/workspaces/widgets";
  const PROJECT_ID = ProjectId.make("project-widgets");
  const NOW = "2026-05-01T00:00:00.000Z";
  // Mirrors the secret `environmentKeys.ts` stores the environment key pair
  // under; seeding it lets the test verify the response proof's signature.
  const ENVIRONMENT_KEY_PAIR_SECRET = "cloud-link-ed25519-key-pair";

  const relayKeyPair = NodeCrypto.generateKeyPairSync("ed25519", {
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  });
  const environmentKeyPair = NodeCrypto.generateKeyPairSync("ed25519", {
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  });

  const encode = (value: string) => new TextEncoder().encode(value);
  const encodeSecretRecord = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

  function makeDispatchSecretStore(): ServerSecretStore.ServerSecretStore["Service"] {
    const values = new Map<string, Uint8Array>([
      [CLOUD_MINT_PUBLIC_KEY, encode(relayKeyPair.publicKey)],
      [RELAY_ISSUER_SECRET, encode(RELAY_ISSUER)],
      [CLOUD_LINKED_USER_ID, encode(LINKED_CLOUD_USER_ID)],
      [
        ENVIRONMENT_KEY_PAIR_SECRET,
        encode(
          JSON.stringify({
            privateKey: environmentKeyPair.privateKey,
            publicKey: environmentKeyPair.publicKey,
          }),
        ),
      ],
    ]);
    return {
      get: (name) => Effect.sync(() => Option.fromNullishOr(values.get(name))),
      set: (name, value) =>
        Effect.sync(() => {
          values.set(name, value);
        }),
      create: (name, value) =>
        values.has(name)
          ? Effect.fail(storeFailure("AlreadyExists"))
          : Effect.sync(() => {
              values.set(name, value);
            }),
      getOrCreateRandom: unusedSecretStoreOperation,
      remove: (name) =>
        Effect.sync(() => {
          values.delete(name);
        }),
    };
  }

  const projectShell = {
    id: PROJECT_ID,
    title: "Widgets",
    workspaceRoot: WORKSPACE_ROOT,
    defaultModelSelection: { instanceId: "codex", model: "gpt-5.3-codex" },
    scripts: [],
    createdAt: NOW,
    updatedAt: NOW,
  } as unknown as OrchestrationProjectShell;

  interface DispatchHarness {
    readonly dependencies: CloudDispatchJobDependencies;
    readonly runs: Array<JobRequest>;
    readonly started: Deferred.Deferred<void>;
  }

  const makeDispatchHarness = (options?: {
    /** What each checkout's git remote canonically resolves to. */
    readonly canonicalKey?: string | null;
  }) =>
    Effect.gen(function* () {
      const runs: Array<JobRequest> = [];
      const started = yield* Deferred.make<void>();
      const canonicalKey =
        options?.canonicalKey === undefined ? REPOSITORY_CANONICAL_KEY : options.canonicalKey;
      const dependencies: CloudDispatchJobDependencies = {
        secrets: makeDispatchSecretStore(),
        environment: ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: Effect.succeed(ENVIRONMENT_ID),
          getDescriptor: Effect.die("unused environment descriptor"),
        }),
        jobRunner: {
          run: (request) =>
            Effect.gen(function* () {
              runs.push(request);
              yield* Deferred.succeed(started, undefined);
              return {
                jobId: request.jobId,
                status: "completed",
                threadId: null,
                branch: null,
                worktreePath: null,
                pullRequestUrl: null,
                steps: [],
                failedStepId: null,
              };
            }),
        },
        // Only `getShellSnapshot` is reached from the dispatch path.
        snapshotQuery: {
          getShellSnapshot: () =>
            Effect.succeed({
              snapshotSequence: 1,
              projects: [projectShell],
              threads: [],
              updatedAt: NOW,
            }),
        } as unknown as ProjectionSnapshotQuery["Service"],
        repositoryIdentity: {
          resolve: (cwd) =>
            Effect.succeed(
              cwd === WORKSPACE_ROOT && canonicalKey !== null
                ? {
                    canonicalKey,
                    locator: {
                      source: "git-remote",
                      remoteName: "origin",
                      remoteUrl: `https://${canonicalKey}.git`,
                    },
                    rootPath: cwd,
                  }
                : null,
            ),
        },
      };
      return { dependencies, runs, started } satisfies DispatchHarness;
    });

  let dispatchJti = 0;
  const signDispatchProof = (options?: {
    readonly audience?: string;
    readonly repositoryCanonicalKey?: string;
    readonly subject?: string;
    readonly workflowControl?: WorkflowControl;
    readonly workflowOrigin?: unknown;
    readonly workflowVmBinding?: WorkflowVmDispatchBinding;
    readonly requestedBy?: string;
    readonly jobId?: string;
  }) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const iat = Math.floor(now.epochMilliseconds / 1_000);
      dispatchJti += 1;
      return yield* signRelayJwt({
        privateKey: relayKeyPair.privateKey,
        typ: RELAY_DISPATCH_JOB_REQUEST_TYP,
        payload: {
          iss: normalizeRelayIssuer(RELAY_ISSUER),
          aud: options?.audience ?? `t3-env:${ENVIRONMENT_ID}`,
          sub: options?.subject ?? LINKED_CLOUD_USER_ID,
          jti: `dispatch-${dispatchJti}`,
          iat,
          exp: iat + 120,
          environmentId: ENVIRONMENT_ID,
          jobId: options?.jobId ?? "job-1",
          repositoryCanonicalKey: options?.repositoryCanonicalKey ?? REPOSITORY_CANONICAL_KEY,
          baseBranch: "main",
          instruction: "Add a health check endpoint",
          ...(options?.workflowControl ? { workflowControl: options.workflowControl } : {}),
          ...(options?.workflowVmBinding ? { workflowVmBinding: options.workflowVmBinding } : {}),
          ...(options?.workflowOrigin === undefined
            ? {}
            : { workflowOrigin: options.workflowOrigin }),
          ...(options?.requestedBy === undefined ? {} : { requestedBy: options.requestedBy }),
        },
      });
    });

  const provideDispatchHarness = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(
          new Request("https://environment.example.test/api/t3-connect/dispatch-job", {
            method: "POST",
          }),
        ),
      ),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    );

  const seedWorkflowVmGuest = (h: DispatchHarness, cardId?: string) =>
    Effect.gen(function* () {
      const binding = {
        jobId: "job-1",
        ...(cardId === undefined ? {} : { cardId }),
        organizationId: "org-1",
        repositoryId: "repo-1",
        threadId: ThreadId.make(`workflow:${cardId ?? "job-1"}`),
        allocationId: "allocation-1",
        environmentId: ENVIRONMENT_ID,
        generation: 1,
        operationId: "operation-1",
        projectId: PROJECT_ID,
      };
      const { threadId, allocationId, repositoryId, generation, operationId } = binding;
      const scope = { threadId, allocationId, repositoryId, generation };
      const revision = "a".repeat(40);
      yield* h.dependencies.secrets.set(
        THREAD_VM_IDENTITY_SECRET,
        encode(
          yield* encodeSecretRecord({
            scope,
            operationId,
            environmentId: ENVIRONMENT_ID,
            relayUrl: RELAY_ISSUER,
            relayIssuer: RELAY_ISSUER,
            environmentCredential: "guest-credential",
            cloudMintPublicKey: relayKeyPair.publicKey,
          }),
        ),
      );
      yield* h.dependencies.secrets.set(
        THREAD_VM_INITIAL_STATE_SECRET,
        encode(
          yield* encodeThreadVmInitialState({
            input: {
              title: "VM job",
              modelSelection: projectShell.defaultModelSelection!,
              createdAt: NOW,
              workflow: {
                jobId: binding.jobId,
                ...(cardId === undefined ? {} : { cardId }),
                organizationId: RelayOrganizationId.make(binding.organizationId),
                installationId: "github-app",
                baseBranch: "main",
              },
              workspace: {
                operationId,
                scope,
                canonicalKey: REPOSITORY_CANONICAL_KEY,
                branch: cardId === undefined ? "t3-job/job-1" : `launchpad/${cardId}`,
                revision,
              },
            },
            workspaceRoot: WORKSPACE_ROOT,
            receipt: {
              version: 1,
              operationId,
              scope,
              environmentId: ENVIRONMENT_ID,
              projectId: PROJECT_ID,
              workspaceRoot: WORKSPACE_ROOT,
              revision,
              sequence: 1,
              execution: "frozen",
            },
          }),
        ),
      );
      return { binding, threadId, revision };
    });

  it.effect("signs bounded workflow controls only for the guest's exact setup binding", () =>
    Effect.gen(function* () {
      const h = yield* makeDispatchHarness();
      const { binding, threadId, revision } = yield* seedWorkflowVmGuest(h);
      const calls: unknown[] = [];
      let workflowResult: WorkflowControlResult = {
        protocol: WORKFLOW_PROTOCOL,
        outcome: "missing",
        detail: null,
        progress: null,
      };
      const dependencies = {
        ...h.dependencies,
        workflowRunner: {
          handle: (request: import("../jobs/RepositoryWorkflowRunner.ts").WorkflowRequest) => {
            calls.push(request);
            return Effect.succeed(workflowResult);
          },
        },
      } satisfies CloudDispatchJobDependencies;
      const workflowControl: WorkflowControl = {
        operation: "status",
        organizationId: binding.organizationId,
        repositoryId: binding.repositoryId,
        projectId: binding.projectId,
      };
      for (const candidate of [
        undefined,
        { ...binding, allocationId: "another-allocation" },
        { ...binding, generation: 2 },
      ]) {
        const proof = yield* signDispatchProof({
          workflowControl,
          workflowOrigin: { kind: "manual", userId: LINKED_CLOUD_USER_ID },
          ...(candidate ? { workflowVmBinding: candidate } : {}),
        });
        expect(
          (yield* Effect.flip(cloudDispatchJobHandler(dependencies, { proof }, true)))._tag,
        ).toBe("EnvironmentHttpUnauthorizedError");
      }
      expect(calls).toEqual([]);
      const proof = yield* signDispatchProof({
        workflowControl,
        workflowVmBinding: binding,
        workflowOrigin: { kind: "manual", userId: LINKED_CLOUD_USER_ID },
      });
      expect(
        (yield* cloudDispatchJobHandler(dependencies, { proof }, true)).workflowResult?.outcome,
      ).toBe("missing");
      expect(calls).toEqual([
        expect.objectContaining({
          workflowVm: {
            binding,
            workspaceRoot: WORKSPACE_ROOT,
            baseBranch: "main",
            baseSha: revision,
          },
        }),
      ]);

      const responses = Array.from({ length: 100 }, (_, index) => ({
        checkpointId: `answered-${index}`,
        stepId: "input",
        generation: index,
        operation: "input" as const,
        userId: LINKED_CLOUD_USER_ID,
        createdAt: NOW,
        text: index === 0 ? "Original reply" : `${"\u0001".repeat(490)}🧪`,
      }));
      const checkpoint = {
        checkpointId: "current-checkpoint",
        kind: "input" as const,
        stepId: "input",
        generation: 100,
        role: "member" as const,
        question: `é${"\u0001".repeat(31_997)}🧪`,
      };
      const detail = "界".repeat(64 * 1024);
      workflowResult = {
        protocol: WORKFLOW_PROTOCOL,
        outcome: "accepted",
        detail,
        progress: {
          threadId,
          revision: 100,
          status: "awaiting_input",
          detail,
          checkpoint,
          responses,
        },
      };
      const retry = yield* signDispatchProof({
        workflowControl: {
          ...workflowControl,
          operation: "input",
          checkpointId: responses[0]!.checkpointId,
          expectedRevision: 1,
          text: responses[0]!.text,
        },
        workflowVmBinding: binding,
        workflowOrigin: { kind: "manual", userId: LINKED_CLOUD_USER_ID },
      });
      const bounded = yield* cloudDispatchJobHandler(dependencies, { proof: retry }, true);
      const now = yield* DateTime.now;
      const signed = yield* verifyRelayJwt({
        publicKey: environmentKeyPair.publicKey,
        token: bounded.proof,
        typ: RELAY_DISPATCH_JOB_RESPONSE_TYP,
        issuer: `t3-env:${ENVIRONMENT_ID}`,
        audience: normalizeRelayIssuer(RELAY_ISSUER),
        nowEpochSeconds: Math.floor(now.epochMilliseconds / 1_000),
      });
      expect(
        (yield* Effect.promise(() => Response.json(bounded).arrayBuffer())).byteLength,
      ).toBeLessThanOrEqual(WORKFLOW_VM_DISPATCH_RESPONSE_MAX_BYTES);
      expect(signed.workflowResult).toEqual(bounded.workflowResult);
      expect(bounded.workflowResult?.detail?.length).toBeLessThan(detail.length);
      expect(bounded.workflowResult?.progress).toMatchObject({ checkpoint, revision: 100 });
      const retained = bounded.workflowResult?.progress?.responses ?? [];
      expect(retained.length).toBeLessThan(responses.length);
      expect(retained.at(0)).toEqual(responses.at(0));
      expect(retained.at(-1)).toEqual(responses.at(-1));
    }).pipe(provideDispatchHarness),
  );

  it.effect("accepts a job for a repository this environment already holds", () =>
    Effect.gen(function* () {
      const harness = yield* makeDispatchHarness();
      const proof = yield* signDispatchProof();

      const response = yield* cloudDispatchJobHandler(harness.dependencies, { proof });

      expect(response.accepted).toBe(true);
      // The response comes back on acceptance, not on completion, so the run is
      // observed through the fork rather than the handler's result.
      yield* Deferred.await(harness.started).pipe(Effect.timeout("2 seconds"));
      expect(harness.runs).toHaveLength(1);
      expect(harness.runs[0]).toMatchObject({
        jobId: "job-1",
        projectId: PROJECT_ID,
        baseBranch: "main",
        instruction: "Add a health check endpoint",
      });
      expect(harness.runs[0]?.workflow.steps.map((step) => step.id)).toEqual([
        "implement",
        "review",
        "push",
        "open-pull-request",
      ]);

      // The environment→relay direction is the opposite of the request's.
      const now = yield* DateTime.now;
      const responsePayload = yield* verifyRelayJwt({
        publicKey: environmentKeyPair.publicKey,
        token: response.proof,
        typ: RELAY_DISPATCH_JOB_RESPONSE_TYP,
        issuer: `t3-env:${ENVIRONMENT_ID}`,
        audience: normalizeRelayIssuer(RELAY_ISSUER),
        nowEpochSeconds: Math.floor(now.epochMilliseconds / 1_000),
      });
      expect(responsePayload).toMatchObject({
        environmentId: ENVIRONMENT_ID,
        jobId: "job-1",
        accepted: true,
      });
    }).pipe(provideDispatchHarness),
  );

  it.effect(
    "verifies automation subjects and signed origins without creating a human session",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeDispatchHarness();
        yield* harness.dependencies.secrets.set(
          CLOUD_MACHINE_IDENTITY,
          encode(
            yield* encodeCloudMachineIdentityJson({
              machineId: "machine-1",
              organizationId: "org-1",
              role: "agent_executor",
            }),
          ),
        );
        const origin = {
          kind: "automation",
          organizationId: "org-1",
          repositoryId: "repo-1",
          workflowId: "flow",
          source: {
            provider: "linear",
            applicationId: "app",
            workspaceId: "ws",
            connectionId: "connection",
            grantId: "grant",
          },
          occurrenceId: "event",
        } as const;
        const control: WorkflowControl = {
          operation: "status",
          organizationId: "org-1",
          repositoryId: "repo-1",
          projectId: PROJECT_ID,
        };
        const calls: unknown[] = [];
        const dependencies = {
          ...harness.dependencies,
          workflowRunner: {
            handle: (request: import("../jobs/RepositoryWorkflowRunner.ts").WorkflowRequest) => {
              calls.push(request);
              return Effect.succeed({
                protocol: 8 as const,
                outcome: "missing" as const,
                detail: null,
                progress: null,
              });
            },
          },
        };
        for (const options of [
          { subject: "user_alice", workflowOrigin: origin },
          { subject: "workflow:other-job", workflowOrigin: origin },
          { subject: "workflow:job-1", workflowOrigin: { ...origin, repositoryId: "other" } },
          {
            subject: "workflow:job-1",
            workflowOrigin: { ...origin, source: { provider: "linear" } },
          },
          { subject: "workflow:job-1" },
        ]) {
          const proof = yield* signDispatchProof({ ...options, workflowControl: control });
          expect(
            (yield* Effect.flip(cloudDispatchJobHandler(dependencies, { proof }, true)))._tag,
          ).toBe("EnvironmentHttpUnauthorizedError");
        }
        expect(calls).toEqual([]);
        const personal = yield* signDispatchProof({
          subject: "workflow:job-1",
          workflowOrigin: origin,
          workflowControl: control,
        });
        expect(
          (yield* Effect.flip(cloudDispatchJobHandler(dependencies, { proof: personal })))._tag,
        ).toBe("EnvironmentHttpUnauthorizedError");
        const proof = yield* signDispatchProof({
          subject: "workflow:job-1",
          workflowOrigin: origin,
          workflowControl: control,
          requestedBy: "bob",
        });
        const response = yield* cloudDispatchJobHandler(dependencies, { proof }, true);
        expect(response.workflowResult?.protocol).toBe(8);
        expect(calls).toEqual([expect.objectContaining({ origin, requestedBy: "bob" })]);
        expect(calls[0]).not.toHaveProperty("userId");
        expect(
          (yield* Effect.flip(cloudDispatchJobHandler(dependencies, { proof }, true)))._tag,
        ).toBe("EnvironmentHttpConflictError");
      }).pipe(provideDispatchHarness),
  );

  const boardOrigin = {
    kind: "board",
    organizationId: "org-1",
    repositoryId: "repo-1",
    workflowId: "flow",
    boardId: "board",
    cardId: "card",
    visitId: "visit",
  } as const;
  const boardStatus: WorkflowControl = {
    operation: "status",
    organizationId: "org-1",
    repositoryId: "repo-1",
    projectId: PROJECT_ID,
  };

  it.effect("verifies board subjects and origins only on the job's workflow VM", () =>
    Effect.gen(function* () {
      const origin = boardOrigin;
      const workflowControl = boardStatus;
      const calls: unknown[] = [];
      const missing: WorkflowControlResult = {
        protocol: WORKFLOW_PROTOCOL,
        outcome: "missing",
        detail: null,
        progress: null,
      };
      const withRunner = (harness: DispatchHarness) =>
        ({
          ...harness.dependencies,
          workflowRunner: {
            handle: (request: import("../jobs/RepositoryWorkflowRunner.ts").WorkflowRequest) => {
              calls.push(request);
              return Effect.succeed(missing);
            },
          },
        }) satisfies CloudDispatchJobDependencies;
      const machine = yield* makeDispatchHarness();
      yield* machine.dependencies.secrets.set(
        CLOUD_MACHINE_IDENTITY,
        encode(
          yield* encodeCloudMachineIdentityJson({
            machineId: "machine-1",
            organizationId: "org-1",
            role: "agent_executor",
          }),
        ),
      );
      const onMachine = yield* signDispatchProof({
        subject: "workflow:job-1",
        workflowOrigin: origin,
        workflowControl,
      });
      expect(
        (yield* Effect.flip(
          cloudDispatchJobHandler(withRunner(machine), { proof: onMachine }, true),
        ))._tag,
      ).toBe("EnvironmentHttpUnauthorizedError");
      const guest = yield* makeDispatchHarness();
      const { binding } = yield* seedWorkflowVmGuest(guest);
      for (const options of [
        { subject: LINKED_CLOUD_USER_ID, workflowOrigin: origin },
        { subject: "workflow:job-1", workflowOrigin: { ...origin, organizationId: "other" } },
      ]) {
        const proof = yield* signDispatchProof({
          ...options,
          workflowControl,
          workflowVmBinding: binding,
        });
        expect(
          (yield* Effect.flip(cloudDispatchJobHandler(withRunner(guest), { proof }, true)))._tag,
        ).toBe("EnvironmentHttpUnauthorizedError");
      }
      expect(calls).toEqual([]);
      const proof = yield* signDispatchProof({
        subject: "workflow:job-1",
        workflowOrigin: origin,
        workflowControl,
        workflowVmBinding: binding,
        requestedBy: "bob",
      });
      yield* cloudDispatchJobHandler(withRunner(guest), { proof }, true);
      expect(calls).toEqual([
        expect.objectContaining({ origin, requestedBy: "bob", workflowVm: expect.anything() }),
      ]);
      expect(calls[0]).not.toHaveProperty("userId");
    }).pipe(provideDispatchHarness),
  );

  it.effect("accepts each job of the installed card on a card VM and no other card or job", () =>
    Effect.gen(function* () {
      const calls: Array<import("../jobs/RepositoryWorkflowRunner.ts").WorkflowRequest> = [];
      const guest = yield* makeDispatchHarness();
      const { binding, revision } = yield* seedWorkflowVmGuest(guest, "card");
      const dependencies = {
        ...guest.dependencies,
        workflowRunner: {
          handle: (request: import("../jobs/RepositoryWorkflowRunner.ts").WorkflowRequest) => {
            calls.push(request);
            return Effect.succeed({
              protocol: WORKFLOW_PROTOCOL,
              outcome: "missing" as const,
              detail: null,
              progress: null,
            });
          },
        },
      } satisfies CloudDispatchJobDependencies;
      const dispatch = (
        jobId: string,
        candidate: WorkflowVmDispatchBinding,
        subject: string = candidate.threadId,
      ) =>
        signDispatchProof({
          jobId,
          subject,
          workflowOrigin: boardOrigin,
          workflowControl: boardStatus,
          workflowVmBinding: candidate,
        }).pipe(Effect.flatMap((proof) => cloudDispatchJobHandler(dependencies, { proof }, true)));
      const { cardId: _cardId, ...classic } = binding;
      for (const [jobId, candidate, subject] of [
        ["job-2", { ...binding, jobId: "job-2", cardId: "other-card" }, undefined],
        ["job-2", { ...classic, jobId: "job-2" }, undefined],
        ["job-2", { ...binding, jobId: "job-2" }, "workflow:job-2"],
        ["job-2", { ...binding, jobId: "job-3" }, undefined],
      ] as const) {
        expect((yield* Effect.flip(dispatch(jobId, candidate, subject)))._tag).toBe(
          "EnvironmentHttpUnauthorizedError",
        );
      }
      expect(calls).toEqual([]);
      for (const jobId of ["job-1", "job-2"]) yield* dispatch(jobId, { ...binding, jobId });
      expect(calls.map((call) => [call.jobId, call.workflowVm])).toEqual(
        ["job-1", "job-2"].map((jobId) => [
          jobId,
          {
            binding: { ...binding, jobId },
            workspaceRoot: WORKSPACE_ROOT,
            baseBranch: "main",
            baseSha: revision,
          },
        ]),
      );
    }).pipe(provideDispatchHarness),
  );

  it.effect(
    "keeps workflow controls on the enrolled organization endpoint and signs their progress/nonce",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeDispatchHarness();
        const control: WorkflowControl = {
          operation: "status",
          organizationId: "org-1",
          repositoryId: "repo-1",
          projectId: PROJECT_ID,
        };
        const personalProof = yield* signDispatchProof({ workflowControl: control });
        expect(
          (yield* Effect.flip(
            cloudDispatchJobHandler(harness.dependencies, { proof: personalProof }, true),
          ))._tag,
        ).toBe("EnvironmentHttpUnauthorizedError");
        yield* harness.dependencies.secrets.set(
          CLOUD_MACHINE_IDENTITY,
          encode(
            yield* encodeCloudMachineIdentityJson({
              machineId: "machine-1",
              organizationId: "org-1",
              role: "agent_executor",
            }),
          ),
        );
        const workflowResult = {
          protocol: 4 as const,
          outcome: "accepted" as const,
          detail: null,
          progress: {
            revision: 4,
            status: "awaiting_review" as const,
            threadId: ThreadId.make("workflow-thread"),
            detail: null,
            checkpoint: null,
            approvalPending: true,
            retryableApproval: false,
          },
        };
        const dependencies = {
          ...harness.dependencies,
          workflowRunner: { handle: () => Effect.succeed(workflowResult) },
        };
        const proof = yield* signDispatchProof({ workflowControl: control });
        const response = yield* cloudDispatchJobHandler(dependencies, { proof }, true);
        expect(response.workflowResult).toEqual(workflowResult);
        expect(harness.runs).toEqual([]);
        const signed = yield* verifyRelayJwt({
          publicKey: environmentKeyPair.publicKey,
          token: response.proof,
          typ: RELAY_DISPATCH_JOB_RESPONSE_TYP,
          issuer: `t3-env:${ENVIRONMENT_ID}`,
          audience: normalizeRelayIssuer(RELAY_ISSUER),
          nowEpochSeconds: Math.floor((yield* DateTime.now).epochMilliseconds / 1000),
        });
        expect(signed).toMatchObject({ workflowResult, requestId: `dispatch-${dispatchJti}` });
        const replay = yield* Effect.flip(cloudDispatchJobHandler(dependencies, { proof }, true));
        expect(replay._tag).toBe("EnvironmentHttpConflictError");
        const wrongEndpoint = yield* signDispatchProof({ workflowControl: control });
        expect(
          (yield* Effect.flip(cloudDispatchJobHandler(dependencies, { proof: wrongEndpoint })))
            ._tag,
        ).toBe("EnvironmentHttpUnauthorizedError");
        const anotherOrg = yield* signDispatchProof({
          workflowControl: { ...control, organizationId: "org-2" },
        });
        expect(
          (yield* Effect.flip(cloudDispatchJobHandler(dependencies, { proof: anotherOrg }, true)))
            ._tag,
        ).toBe("EnvironmentHttpUnauthorizedError");
      }).pipe(provideDispatchHarness),
  );

  it.effect("refuses an unregistered repository instead of failing", () =>
    Effect.gen(function* () {
      // ADR-0006: an executor only works on repositories it already has, so a
      // job for a checkout it does not hold is answered, not errored.
      const harness = yield* makeDispatchHarness({ canonicalKey: "github.com/acme/other" });
      const proof = yield* signDispatchProof();

      const response = yield* cloudDispatchJobHandler(harness.dependencies, { proof });

      expect(response.accepted).toBe(false);
      expect(harness.runs).toEqual([]);

      const now = yield* DateTime.now;
      const responsePayload = yield* verifyRelayJwt({
        publicKey: environmentKeyPair.publicKey,
        token: response.proof,
        typ: RELAY_DISPATCH_JOB_RESPONSE_TYP,
        issuer: `t3-env:${ENVIRONMENT_ID}`,
        audience: normalizeRelayIssuer(RELAY_ISSUER),
        nowEpochSeconds: Math.floor(now.epochMilliseconds / 1_000),
      });
      expect(responsePayload).toMatchObject({ jobId: "job-1", accepted: false });
    }).pipe(provideDispatchHarness),
  );

  it.effect("refuses a checkout with no remote to resolve", () =>
    Effect.gen(function* () {
      const harness = yield* makeDispatchHarness({ canonicalKey: null });
      const proof = yield* signDispatchProof();

      const response = yield* cloudDispatchJobHandler(harness.dependencies, { proof });

      expect(response.accepted).toBe(false);
      expect(harness.runs).toEqual([]);
    }).pipe(provideDispatchHarness),
  );

  it.effect("rejects a proof minted for another environment", () =>
    Effect.gen(function* () {
      const harness = yield* makeDispatchHarness();
      const proof = yield* signDispatchProof({ audience: "t3-env:env_somebody_else" });

      const error = yield* Effect.flip(cloudDispatchJobHandler(harness.dependencies, { proof }));

      expect(error).toMatchObject({
        _tag: "EnvironmentHttpUnauthorizedError",
        message: "Invalid cloud job dispatch request.",
      });
      expect(harness.runs).toEqual([]);
    }).pipe(provideDispatchHarness),
  );

  it.effect("rejects a proof dispatched on behalf of another account", () =>
    Effect.gen(function* () {
      // The mint and health legs both bind `sub` to this install's linked
      // account; a dispatch that did not would let a proof minted for someone
      // else's link drive this machine.
      const harness = yield* makeDispatchHarness();
      const proof = yield* signDispatchProof({ subject: "cloud-user-someone-else" });

      const error = yield* Effect.flip(cloudDispatchJobHandler(harness.dependencies, { proof }));

      expect(error).toMatchObject({
        _tag: "EnvironmentHttpUnauthorizedError",
        message: "Invalid cloud job dispatch request.",
      });
      expect(harness.runs).toEqual([]);
    }).pipe(provideDispatchHarness),
  );

  it.effect("consumes a dispatch proof exactly once", () =>
    Effect.gen(function* () {
      const harness = yield* makeDispatchHarness();
      const proof = yield* signDispatchProof();

      const first = yield* cloudDispatchJobHandler(harness.dependencies, { proof });
      expect(first.accepted).toBe(true);

      const replay = yield* Effect.flip(cloudDispatchJobHandler(harness.dependencies, { proof }));
      expect(replay).toMatchObject({
        _tag: "EnvironmentHttpConflictError",
        message: "Cloud job dispatch request was already consumed.",
      });
      expect(harness.runs).toHaveLength(1);
    }).pipe(provideDispatchHarness),
  );
});

describe("link proof provider kinds", () => {
  const proofRequest = (
    providerKind: RelayLinkProofRequest["endpoint"]["providerKind"],
  ): RelayLinkProofRequest => ({
    challenge: "challenge",
    relayIssuer: "https://relay.example.test",
    endpoint: {
      httpBaseUrl: "http://127.0.0.1:7331",
      wsBaseUrl: "ws://127.0.0.1:7331",
      providerKind,
    },
    origin: { localHttpHost: "127.0.0.1", localHttpPort: 7331 },
  });

  it("accepts managed and manual endpoints but not t3_relay", () => {
    expect(isSupportedLinkProviderKind(proofRequest("cloudflare_tunnel"))).toBe(true);
    expect(isSupportedLinkProviderKind(proofRequest("manual"))).toBe(true);
    expect(isSupportedLinkProviderKind(proofRequest("t3_relay"))).toBe(false);
  });

  it("only claims the managed-tunnel scope for tunnel links", () => {
    expect(linkProofScopes(proofRequest("cloudflare_tunnel"))).toEqual([
      "agent_activity_notifications",
      "managed_tunnels",
    ]);
    expect(linkProofScopes(proofRequest("manual"))).toEqual(["agent_activity_notifications"]);
  });
});
