import {
  localVmClientConnectionsEnabled,
  makeDevThreadVmClientProxy,
} from "./dev-thread-vm-client-proxy.ts";
import { DevThreadVmClientEndpoint } from "../src/threads/ThreadVmClientConnection.ts";
import {
  authorizeThreadVmConnection,
  authorizeWorkflowVmViewerConnection,
} from "../src/threads/ThreadVmConnectionAccess.ts";
import { isWorkflowVmThread } from "../src/jobs/WorkflowVmBinding.ts";
import { WorkflowVmPrivateIngress } from "../src/machines/E2BThreadVmEndpoint.ts";
import { threadVmPreviewRoutes } from "../src/http/ThreadVmPreviewProxy.ts";
import { threadVmPreviewNode } from "../src/http/ThreadVmPreviewNode.ts";
import { threadMovesApi } from "../src/http/ThreadMovesApi.ts";
import { threadArtifactsApi } from "../src/http/ThreadArtifactsApi.ts";
import { threadVmsApi } from "../src/http/ThreadVmsApi.ts";
import {
  ThreadVmRuntimeConfiguration,
  reconcileThreadVmProvisioning,
  reconcileThreadVmActivity,
  reconcileThreadVmPauses,
  reconcileThreadVmResumes,
  reconcileThreadVmLeases,
  reconcileThreadVmBackups,
  reconcileThreadArtifacts,
  THREAD_VM_BACKUP_SWEEP_TIMEOUT,
} from "../src/threads/ThreadVmRuntime.ts";
import { ThreadArtifactObjectStorage } from "../src/threads/ThreadArtifactObjects.ts";
import {
  makeLocalThreadArtifactObjects,
  verifyLocalThreadArtifactRoot,
} from "../src/threads/ThreadArtifactLocalObjects.ts";
import * as Cause from "effect/Cause";
import { threadVmEnrollmentApi } from "../src/http/ThreadVmEnrollmentApi.ts";
import { threadEnvironmentApi } from "../src/http/ThreadEnvironmentApi.ts";
import { threadCommandsApi } from "../src/http/ThreadCommandsApi.ts";
import { threadHistoryApi } from "../src/http/ThreadHistoryApi.ts";
import { threadVmPolicyApi } from "../src/http/ThreadVmPolicyApi.ts";

import * as AutomaticVmStarts from "../src/workflowEvents/AutomaticVmStart.ts";
import * as WorkflowWake from "../src/jobs/WorkflowWake.ts";
import * as LinearIssues from "../src/boards/LinearIssues.ts";
import * as StageRuns from "../src/boards/StageRuns.ts";
import { deliverCardStatusWrites } from "../src/boards/CardStatusWrites.ts";
import { generateBoards } from "../src/boards/GenerateBoards.ts";
import { workflowEventsRoute } from "../src/http/WorkflowEventsRoute.ts";
import { claudeVmGatewayProxyRoute } from "../src/http/ClaudeVmGatewayProxy.ts";
import { repositoryAccessServerApi } from "../src/http/RepositoryAccessApi.ts";
import * as RepositoryPolicies from "../src/tenancy/RepositoryPolicies.ts";
/**
 * Runs the relay locally, on Node, against a plain Postgres.
 *
 * This is not a mock. The HTTP surface, the schemas, the authorization, the
 * services and the SQL are the deployed ones. Tunnel and DNS use real
 * Cloudflare credentials when configured; delivery queues have no local
 * equivalent:
 *
 *   - managed endpoints → unavailable until Cloudflare is configured
 *   - APNs/FCM delivery queues → drop, so publishing activity does not need a queue
 *
 * Clerk verification is real, using CLERK_SECRET_KEY from infra/relay/.env, so
 * tokens minted by the browser are checked exactly as production checks them.
 *
 * Usage, from the repository root:
 *
 *   node infra/relay/scripts/dev-server.ts
 *
 * Reads DEV_RELAY_PORT (default 8610), DEV_RELAY_DATABASE_URL,
 * DEV_RELAY_ISSUER (the public origin clients reach it on), and optionally
 * DEV_RELAY_CLOUD_MINT_PRIVATE_KEY_PATH (default .t3/relay-dev-cloud-mint-private.pem).
 */
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeURL from "node:url";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/unstable/http/HttpRouter";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import * as HttpApiScalar from "effect/unstable/httpapi/HttpApiScalar";
import * as Etag from "effect/unstable/http/Etag";
import * as FetchHttpClient from "effect/unstable/http/FetchHttpClient";
import * as PgClient from "@effect/sql-pg/PgClient";

import { RelayApi } from "@t3tools/contracts/relay";

import { loadOrCreateDevCloudMintKeyPair } from "./dev-cloud-mint-key-pair.ts";
import { loadDevThreadVmRuntimeSettings } from "./dev-thread-vm-template.ts";

import {
  RELAY_HTTP_ROUTER_CONFIG,
  clientApi,
  dpopClientApi,
  healthApi,
  jobsApi,
  metadataApi,
  mobileApi,
  relayClientAuthLayer,
  makeRelayCors,
  relayDocsRedirectRoute,
  relayDpopClientAuthLayer,
  relayEnvironmentAuthLayer,
  relayNotFoundRoute,
  serverApi,
  tokenApi,
} from "../src/http/Api.ts";
import { machineEnrollmentApi, machinesApi } from "../src/http/MachinesApi.ts";
import { organizationProjectsApi, projectCatalogServerApi } from "../src/http/ProjectCatalogApi.ts";
import { executorReleaseServerApi } from "../src/http/ExecutorReleaseApi.ts";
import { organizationSkillsServerApi } from "../src/http/OrganizationSkillsApi.ts";
import { providerAccountsServerApi } from "../src/http/ProviderAccountsApi.ts";
import { claudeVmGatewayApi } from "../src/http/ClaudeVmGatewayApi.ts";
import { codexVmConnectionsApi } from "../src/http/CodexVmConnectionsApi.ts";
import { threadVmCodexAuthApi } from "../src/http/ThreadVmCodexAuthApi.ts";
import { threadVmClaudeGatewayApi } from "../src/http/ThreadVmClaudePassApi.ts";
import * as ClaudeGatewayHttpNode from "../src/tenancy/ClaudeGatewayHttpNode.ts";
import * as CodexVmOAuth from "../src/tenancy/CodexVmOAuth.ts";
import { issueTrackersApi, issueTrackersServerApi } from "../src/http/IssueTrackersApi.ts";
import { turnAuthLayer } from "../src/issueTrackers/TurnAuthorization.ts";
import { workflowSourcesApi, workflowSourceCallbackRoute } from "../src/http/WorkflowSourcesApi.ts";
import { issueTrackerCallbackRoute } from "../src/http/IssueTrackerCallbackRoute.ts";
import * as IssueTrackerConnectionStore from "../src/issueTrackers/ConnectionStore.ts";
import * as IssueTrackerWriteOperationStore from "../src/issueTrackers/WriteOperationStore.ts";
import { sourceControlServerApi } from "../src/http/SourceControlApi.ts";
import { organizationApi, repositoriesApi } from "../src/http/TenancyApi.ts";
import * as Workflows from "../src/jobs/Workflows.ts";
import { workflowsApi } from "../src/http/WorkflowsApi.ts";
import { boardsApi } from "../src/http/BoardsApi.ts";
import { workflowVmPreparationLayer } from "../src/jobs/WorkflowVmPreparation.ts";
import { deliverPendingWorkflowJobs } from "../src/jobs/WorkflowDispatcher.ts";
import * as AgentActivityPublisher from "../src/agentActivity/AgentActivityPublisher.ts";
import * as AgentActivityRows from "../src/agentActivity/AgentActivityRows.ts";
import * as ApnsClient from "../src/agentActivity/ApnsClient.ts";
import * as ApnsDeliveries from "../src/agentActivity/ApnsDeliveries.ts";
import * as ApnsDeliveryQueue from "../src/agentActivity/ApnsDeliveryQueue.ts";
import * as ApnsProviderTokens from "../src/agentActivity/ApnsProviderTokens.ts";
import * as DeliveryAttempts from "../src/agentActivity/DeliveryAttempts.ts";
import * as Devices from "../src/agentActivity/Devices.ts";
import * as FcmAssertionSigner from "../src/agentActivity/FcmAssertionSigner.ts";
import * as FcmClient from "../src/agentActivity/FcmClient.ts";
import * as FcmDeliveries from "../src/agentActivity/FcmDeliveries.ts";
import * as FcmDeliveryQueueSender from "../src/agentActivity/FcmDeliveryQueueSender.ts";
import * as DpopProofs from "../src/auth/DpopProofs.ts";
import * as EnvironmentConnector from "../src/environments/EnvironmentConnector.ts";
import * as EnvironmentCredentials from "../src/environments/EnvironmentCredentials.ts";
import * as EnvironmentLinker from "../src/environments/EnvironmentLinker.ts";
import * as EnvironmentLinks from "../src/environments/EnvironmentLinks.ts";
import * as EnvironmentPublishSignatures from "../src/environments/EnvironmentPublishSignatures.ts";
import * as EnvironmentProjectCatalogSignatures from "../src/environments/EnvironmentProjectCatalogSignatures.ts";
import * as Invitations from "../src/tenancy/Invitations.ts";
import * as Jobs from "../src/jobs/Jobs.ts";
import * as LiveActivities from "../src/agentActivity/LiveActivities.ts";
import * as ManagedEndpointAllocations from "../src/environments/ManagedEndpointAllocations.ts";
import * as CloudflareApiEndpointClients from "../src/environments/CloudflareApiEndpointClients.ts";
import * as ManagedEndpointProvider from "../src/environments/ManagedEndpointProvider.ts";
import * as ManagedEndpointReaper from "../src/environments/ManagedEndpointReaper.ts";
import * as ManagedTunnelLimits from "../src/environments/ManagedTunnelLimits.ts";
import * as MachineEnroller from "../src/machines/MachineEnroller.ts";
import * as MachineLimits from "../src/machines/MachineLimits.ts";
import * as Machines from "../src/machines/Machines.ts";
import * as OrganizationProjectCatalog from "../src/projects/OrganizationProjectCatalog.ts";
import * as MobileRegistrations from "../src/agentActivity/MobileRegistrations.ts";
import * as Organizations from "../src/tenancy/Organizations.ts";
import * as RelayConfiguration from "../src/Config.ts";
import * as RelayDb from "../src/db.ts";
import * as RelayTokens from "../src/auth/RelayTokens.ts";
import * as Repositories from "../src/tenancy/Repositories.ts";
import * as GithubApp from "../src/tenancy/GithubApp.ts";
import * as GithubAppRecords from "../src/tenancy/GithubAppRecords.ts";
import * as GithubAppSetup from "../src/tenancy/GithubAppSetup.ts";
import * as GithubInstallations from "../src/tenancy/GithubInstallations.ts";
import * as OrganizationSkills from "../src/tenancy/OrganizationSkills.ts";
import * as ProviderAccounts from "../src/tenancy/ProviderAccounts.ts";
import * as RelaySecretBox from "../src/auth/SecretBox.ts";
import { githubAppSetupRoutes } from "../src/http/GithubAppSetupRoute.ts";
import * as UserDirectory from "../src/tenancy/UserDirectory.ts";
import * as WebCrypto from "../src/WebCrypto.ts";

const DEFAULT_PORT = 8610;
const DEFAULT_DATABASE_URL = "postgres://postgres:t3relay@127.0.0.1:5433/t3relay";

const nodeCryptoLayer = Layer.succeed(
  Crypto.Crypto,
  Crypto.make({
    randomBytes: (size) => globalThis.crypto.getRandomValues(new Uint8Array(size)),
    digest: (algorithm, data) =>
      Effect.promise(async () => {
        const input = new Uint8Array(data.length);
        input.set(data);
        return new Uint8Array(await globalThis.crypto.subtle.digest(algorithm, input.buffer));
      }),
  }),
);

/**
 * Without Cloudflare credentials the relay provisions no tunnels. Refusing is
 * the honest answer — the hostname it would hand out could not resolve to
 * anything. Reads report "nothing there" and deletes succeed, so teardown
 * paths stay usable. Set CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, and
 * RELAY_TUNNEL_ZONE_NAME (see infra/hetzner) to provision real endpoints.
 */
const unsupported = (operation: string) =>
  Effect.die(`This relay is not configured to ${operation}.`);

const tunnelClientStub: ManagedEndpointProvider.ManagedEndpointTunnelClient["Service"] = {
  get: () => unsupported("read Cloudflare tunnels"),
  list: () => Effect.succeed({ result: [] }),
  create: () => unsupported("provision Cloudflare tunnels"),
  putConfiguration: () => unsupported("configure Cloudflare tunnels"),
  getToken: () => unsupported("issue Cloudflare tunnel tokens"),
  delete: () => Effect.succeed(undefined),
};

const dnsClientStub: ManagedEndpointProvider.ManagedEndpointDnsClient["Service"] = {
  listRecords: () => Effect.succeed([]),
  createRecord: () => unsupported("manage DNS records"),
  updateRecord: () => unsupported("manage DNS records"),
  deleteRecord: () => Effect.succeed(undefined),
};

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(
      `${name} is required. Run this with infra/relay/.env loaded, for example:\n  node --env-file infra/relay/.env infra/relay/scripts/dev-server.ts`,
    );
  }
  return value;
}

/**
 * Managed endpoints need all three: an account-scoped token to create tunnels,
 * the account they live in, and the zone whose hostnames point at them. With
 * none of them set the relay refuses to provision, which is how a local dev
 * relay runs.
 */
const localVmConnections = localVmClientConnectionsEnabled(process.env);

const cloudflareEndpointEnv = (() => {
  const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const zoneName = process.env.RELAY_TUNNEL_ZONE_NAME?.trim();
  if (!apiToken && !accountId && !zoneName) return undefined;
  if (!apiToken || !accountId || !zoneName) {
    throw new Error(
      "Managed endpoints need CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, and RELAY_TUNNEL_ZONE_NAME together. Set all three, or none to run without tunnels.",
    );
  }
  return { apiToken: Redacted.make(apiToken), accountId, zoneName };
})();

/**
 * Inactive tunnel cleanup, same switch as the Worker (RELAY_TUNNEL_CLEANUP_MODE:
 * off, dry-run, enabled). Off by default; a relay without Cloudflare
 * credentials has nothing to sweep either way.
 */
const managedEndpointCleanupMode = Schema.decodeUnknownSync(
  RelayConfiguration.ManagedEndpointCleanupMode,
)(process.env.RELAY_TUNNEL_CLEANUP_MODE?.trim() || "off");

const port = Number(process.env.DEV_RELAY_PORT ?? DEFAULT_PORT);
if (localVmConnections && (!Number.isInteger(port) || port < 1 || port > 65535)) {
  throw new Error("Local VM connections require a fixed valid DEV_RELAY_PORT.");
}
const databaseUrl = process.env.DEV_RELAY_DATABASE_URL?.trim() || DEFAULT_DATABASE_URL;
const relayIssuer = process.env.DEV_RELAY_ISSUER?.trim() || `http://127.0.0.1:${port}`;
const deploymentId = process.env.DEV_RELAY_DEPLOYMENT_ID;
if (deploymentId !== undefined && !/^[a-f0-9]{32}$/u.test(deploymentId)) {
  throw new Error("DEV_RELAY_DEPLOYMENT_ID must be a 32-character lowercase hexadecimal value.");
}
const cloudMintKeyPair = loadOrCreateDevCloudMintKeyPair(
  process.env.DEV_RELAY_CLOUD_MINT_PRIVATE_KEY_PATH?.trim() ||
    NodeURL.fileURLToPath(
      new URL("../../../.t3/relay-dev-cloud-mint-private.pem", import.meta.url),
    ),
);

const linearWorkflow = RelayConfiguration.workflowLinearConfiguration(
  process.env.LINEAR_WORKFLOW_CLIENT_ID,
  process.env.LINEAR_WORKFLOW_ORGANIZATION_ID,
  process.env.LINEAR_WORKFLOW_CLIENT_SECRET?.trim()
    ? Redacted.make(process.env.LINEAR_WORKFLOW_CLIENT_SECRET)
    : undefined,
);

const relayConfigurationLayer = Layer.succeed(
  RelayConfiguration.RelayConfiguration,
  RelayConfiguration.RelayConfiguration.of({
    relayIssuer,
    // Never exercised: nothing in the organization surface sends a push.
    // APNS_ENABLED=false turns Apple delivery off outright, as on the Worker.
    apns:
      process.env.APNS_ENABLED?.trim() === "false"
        ? null
        : {
            environment: "sandbox",
            teamId: process.env.APNS_TEAM_ID ?? "dev-team",
            keyId: process.env.APNS_KEY_ID ?? "dev-key",
            bundleId: process.env.APNS_BUNDLE_ID ?? "dev.bundle",
            privateKey: Redacted.make("dev-apns-private-key"),
          },
    ...(process.env.FCM_SERVICE_ACCOUNT?.trim()
      ? { fcmServiceAccount: Redacted.make(process.env.FCM_SERVICE_ACCOUNT.trim()) }
      : {}),
    apnsDeliveryJobSigningSecret: Redacted.make("dev-apns-delivery-secret"),
    // The real key, so tokens are verified exactly as production verifies them.
    clerkSecretKey: Redacted.make(required("CLERK_SECRET_KEY")),
    clerkPublishableKey: required("CLERK_PUBLISHABLE_KEY"),
    clerkJwtAudience: process.env.CLERK_JWT_AUDIENCE?.trim() || "t3-code-relay",
    cloudMintPrivateKey: Redacted.make(cloudMintKeyPair.privateKey),
    cloudMintPublicKey: cloudMintKeyPair.publicKey,
    linearWorkflowWebhook: RelayConfiguration.workflowWebhookConfiguration(
      linearWorkflow,
      process.env.LINEAR_WORKFLOW_WEBHOOK_SECRET?.trim()
        ? Redacted.make(process.env.LINEAR_WORKFLOW_WEBHOOK_SECRET)
        : undefined,
      process.env.LINEAR_WORKFLOW_WEBHOOK_GENERATION,
      process.env.LINEAR_WORKFLOW_ADMISSION_ENABLED === "true",
    ),
    linearWorkflow,
    github:
      process.env.GITHUB_APP_ID && process.env.GITHUB_APP_SLUG && process.env.GITHUB_APP_PRIVATE_KEY
        ? {
            appId: process.env.GITHUB_APP_ID.trim(),
            appSlug: process.env.GITHUB_APP_SLUG.trim(),
            // create-github-app.ts writes the PEM quoted with `\n` escapes.
            // Node's --env-file expands that; Docker's --env-file (production)
            // hands it over verbatim, so undo it here for both.
            privateKey: Redacted.make(
              process.env.GITHUB_APP_PRIVATE_KEY.trim().replace(/^"|"$/g, "").replace(/\\n/g, "\n"),
            ),
          }
        : undefined,
    managedEndpointBaseDomain: cloudflareEndpointEnv?.zoneName,
    managedEndpointNamespace: cloudflareEndpointEnv
      ? process.env.MANAGED_ENDPOINT_NAMESPACE?.trim() || "prod"
      : undefined,
    // What enrolled executors keep themselves current with: the same
    // repository and branch a push deploys this relay from.
    executorSource: {
      gitUrl:
        process.env.MACHINE_SOURCE_GIT_URL?.trim() ||
        "https://github.com/WP-Nova-GmbH/launchpad.git",
      ref: process.env.MACHINE_SOURCE_GIT_REF?.trim() || "main",
    },
    managedEndpointCleanupMode,
  }),
);

const relayDbLayer = Layer.effect(RelayDb.RelayDb, PgDrizzle.makeWithDefaults()).pipe(
  Layer.provide(PgClient.layer({ url: Redacted.make(databaseUrl) })),
);

/**
 * Real Cloudflare clients when credentials are configured, refusing stubs
 * otherwise. The zone id is resolved from its name at startup, so operators
 * configure the hostname they already know.
 */
const managedEndpointClientsLayer =
  cloudflareEndpointEnv === undefined
    ? Layer.merge(
        ManagedEndpointProvider.layerTunnelClient(tunnelClientStub),
        ManagedEndpointProvider.layerDnsClient(dnsClientStub),
      )
    : Layer.unwrap(
        Effect.gen(function* () {
          const zoneId = yield* CloudflareApiEndpointClients.resolveZoneId({
            apiToken: cloudflareEndpointEnv.apiToken,
            zoneName: cloudflareEndpointEnv.zoneName,
          });
          yield* Effect.logInfo("Managed endpoints enabled", {
            zone: cloudflareEndpointEnv.zoneName,
          });
          return CloudflareApiEndpointClients.layerCloudflareApi({
            apiToken: cloudflareEndpointEnv.apiToken,
            accountId: cloudflareEndpointEnv.accountId,
            zoneId,
          });
        }),
      ).pipe(Layer.provide(FetchHttpClient.layer));

const runtimeLayerBase = WorkflowWake.layer
  .pipe(Layer.provideMerge(workflowVmPreparationLayer))
  .pipe(
    Layer.provideMerge(AutomaticVmStarts.layer),
    Layer.provideMerge(LinearIssues.stageIssueReaderLayer),
    Layer.provideMerge(MobileRegistrations.layer),
  )
  .pipe(
    Layer.provideMerge(AgentActivityPublisher.layer),
    Layer.provideMerge(
      EnvironmentConnector.layer.pipe(Layer.provideMerge(RepositoryPolicies.controlLayer)),
    ),
    Layer.provideMerge(EnvironmentLinker.layer),
    Layer.provideMerge(MachineEnroller.layer),
    Layer.provideMerge(MachineLimits.layer),
    Layer.provideMerge(
      Layer.merge(EnvironmentPublishSignatures.layer, ManagedEndpointReaper.layer),
    ),
    Layer.provideMerge(EnvironmentProjectCatalogSignatures.layer),
    Layer.provideMerge(ManagedEndpointProvider.layer),
    // Shared by the provider and the reaper, so the zone is resolved once.
    Layer.provideMerge(managedEndpointClientsLayer),
    Layer.provideMerge(DpopProofs.layer),
    Layer.provideMerge(ApnsDeliveries.layer),
    Layer.provideMerge(
      FcmDeliveries.layer.pipe(
        Layer.provide(
          Layer.succeed(FcmDeliveryQueueSender.FcmDeliveryQueueSender, {
            // Dropped like the APNs job: no queue locally, nobody to push to.
            send: () => Effect.void,
          }),
        ),
        Layer.provideMerge(
          FcmClient.layer.pipe(
            Layer.provide(FcmAssertionSigner.layer),
            Layer.provide(Layer.succeed(WebCrypto.WebCrypto, { subtle: globalThis.crypto.subtle })),
          ),
        ),
      ),
    ),
    Layer.provideMerge(ApnsClient.layer.pipe(Layer.provideMerge(ApnsProviderTokens.layer))),
    Layer.provideMerge(
      ApnsDeliveryQueue.layer.pipe(
        Layer.provide(
          Layer.succeed(
            ApnsDeliveryQueue.ApnsDeliveryQueueSender,
            ApnsDeliveryQueue.ApnsDeliveryQueueSender.of({
              // Dropped rather than queued: there is no queue locally, and a
              // push nobody receives is not worth a dependency.
              send: () => Effect.void,
            }),
          ),
        ),
      ),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        AgentActivityRows.layer,
        Jobs.layer,
        Workflows.layer,
        Organizations.layer,
        Invitations.layer,
        Repositories.layer,
        UserDirectory.layer,
        GithubApp.layer,
        GithubInstallations.layer,
        ProviderAccounts.layer,
        CodexVmOAuth.layer,
        ClaudeGatewayHttpNode.layerNode,
        IssueTrackerConnectionStore.layer,
        IssueTrackerWriteOperationStore.layer,
        OrganizationSkills.layer,
        Machines.layer,
        OrganizationProjectCatalog.layer,
      ),
    ),
    Layer.provideMerge(Devices.layer),
    Layer.provideMerge(EnvironmentCredentials.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        EnvironmentLinks.layer,
        ManagedEndpointAllocations.layer,
        ManagedTunnelLimits.layer,
      ),
    ),
  )
  .pipe(
    // Split only because `pipe` takes at most twenty arguments.
    Layer.provideMerge(
      Layer.effect(
        ThreadArtifactObjectStorage,
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root =
            process.env.DEV_RELAY_ARTIFACT_ROOT?.trim() ||
            NodeURL.fileURLToPath(new URL("../../../.t3/relay-artifacts", import.meta.url));
          yield* verifyLocalThreadArtifactRoot(fs, root);
          return makeLocalThreadArtifactObjects(fs, root);
        }),
      ),
    ),
    Layer.provideMerge(LiveActivities.layer),
    Layer.provideMerge(DeliveryAttempts.layer),
    Layer.provideMerge(RelayTokens.layer),
    Layer.provideMerge(GithubAppSetup.layer),
    Layer.provideMerge(Layer.mergeAll(GithubAppRecords.layer, RelaySecretBox.layer)),
    Layer.provideMerge(RelayDb.RelayTransactions.layer.pipe(Layer.provideMerge(relayDbLayer))),
    Layer.provideMerge(relayConfigurationLayer),
    Layer.provideMerge(nodeCryptoLayer),
    Layer.provideMerge(FetchHttpClient.layer),
  );

const runtimeLayer = localVmConnections
  ? Layer.mergeAll(
      Layer.succeed(RelayConfiguration.RelayTokenResourceAliases, [`http://127.0.0.1:${port}`]),
      Layer.effect(
        DevThreadVmClientEndpoint,
        Effect.gen(function* () {
          const { settings } = yield* ThreadVmRuntimeConfiguration;
          if (!settings)
            return yield* Effect.die(
              "Local VM connections require private E2B runtime configuration.",
            );
          return yield* makeDevThreadVmClientProxy({
            compute: settings.compute,
            authorize: (userId, threadId) =>
              Effect.gen(function* () {
                const sql = (yield* RelayDb.RelayDb).$client;
                return yield* (yield* isWorkflowVmThread(sql, threadId))
                  ? authorizeWorkflowVmViewerConnection(userId, threadId)
                  : authorizeThreadVmConnection(userId, threadId);
              }),
          });
        }),
      ),
    ).pipe(Layer.provideMerge(runtimeLayerBase))
  : runtimeLayerBase;

const relayApiLayer = Layer.mergeAll(
  healthApi,
  metadataApi,
  mobileApi,
  clientApi,
  organizationApi,
  threadVmPolicyApi,
  threadHistoryApi,
  threadCommandsApi,
  threadArtifactsApi,
  threadMovesApi,
  threadEnvironmentApi,
  threadVmEnrollmentApi,
  threadVmsApi,
  repositoriesApi,
  organizationProjectsApi,
  machinesApi,
  machineEnrollmentApi,
  tokenApi,
  dpopClientApi,
  jobsApi,
  workflowsApi,
  boardsApi,
  serverApi,
  projectCatalogServerApi,
  sourceControlServerApi,
  repositoryAccessServerApi,
  providerAccountsServerApi,
  codexVmConnectionsApi,
  claudeVmGatewayApi,
  threadVmCodexAuthApi,
  threadVmClaudeGatewayApi,
  issueTrackersApi,
  workflowSourcesApi,
  issueTrackersServerApi,
  organizationSkillsServerApi,
  executorReleaseServerApi,
);

const appLayer = relayApiLayer.pipe(
  Layer.provideMerge(relayClientAuthLayer),
  Layer.provideMerge(relayDpopClientAuthLayer),
  Layer.provideMerge(relayEnvironmentAuthLayer),
  Layer.provideMerge(turnAuthLayer),
  Layer.provide(runtimeLayer),
);

const makeRouterLayer = (previewBaseUrl?: string) =>
  Layer.mergeAll(
    Layer.mergeAll(
      HttpApiBuilder.layer(RelayApi, { openapiPath: "/openapi.json" }).pipe(
        Layer.provide(appLayer),
      ),
      HttpApiScalar.layer(RelayApi, { path: "/docs" }),
      relayDocsRedirectRoute,
      githubAppSetupRoutes.pipe(Layer.provide(runtimeLayer)),
      issueTrackerCallbackRoute.pipe(Layer.provide(runtimeLayer)),
      workflowSourceCallbackRoute.pipe(Layer.provide(runtimeLayer)),
      workflowEventsRoute.pipe(Layer.provide(runtimeLayer)),
      claudeVmGatewayProxyRoute.pipe(Layer.provide(runtimeLayer)),
    ).pipe(Layer.provide([Etag.layerWeak, makeRelayCors(previewBaseUrl)])),
    relayNotFoundRoute,
    threadVmPreviewRoutes.pipe(Layer.provide(Layer.merge(runtimeLayer, threadVmPreviewNode))),
  );

/**
 * The Worker sweeps inactive tunnels from a cron; here a fiber does the same
 * every five minutes for the life of the server, and only when cleanup is
 * switched on — off means no sweep, not a sweep that does nothing.
 */
const managedEndpointSweepLayer =
  managedEndpointCleanupMode === "off"
    ? Layer.empty
    : Layer.effectDiscard(
        ManagedEndpointReaper.ManagedEndpointReaper.pipe(
          Effect.flatMap((reaper) => reaper.sweep.pipe(Effect.timeout("2 minutes"))),
          Effect.tap((result) =>
            result.scanned > 0
              ? Effect.logInfo("Finished managed tunnel cleanup", result)
              : Effect.void,
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to clean up inactive managed tunnels", { cause }),
          ),
          Effect.repeat(Schedule.spaced("5 minutes")),
          Effect.forkScoped,
        ),
      );

const main = Effect.gen(function* () {
  const nodeHttp = yield* Effect.promise(() => import("node:http"));
  const createServer = () => {
    const server = nodeHttp.createServer();
    if (deploymentId !== undefined) {
      server.on("request", (request, response) => {
        if (request.url?.split("?", 1)[0] !== "/health") return;
        response.setHeader("x-launchpad-deployment-id", deploymentId);
        response.setHeader("cache-control", "no-store");
      });
    }
    return server;
  };
  const threadVmSettings = yield* loadDevThreadVmRuntimeSettings;
  yield* Effect.logInfo("Development relay listening", { port, issuer: relayIssuer });
  // Handler requirements are deferred to the serve step rather than discharged
  // by the group layers, so this is where the runtime has to be supplied.
  return yield* Layer.launch(
    Layer.mergeAll(
      HttpRouter.serve(makeRouterLayer(threadVmSettings?.previewBaseUrl)),
      managedEndpointSweepLayer,
      threadVmSettings
        ? Layer.effectDiscard(
            reconcileThreadVmProvisioning(threadVmSettings).pipe(
              Effect.timeout("90 seconds"),
              Effect.catchCause((cause) =>
                Cause.hasInterrupts(cause)
                  ? Effect.interrupt
                  : Effect.logWarning(
                      "Thread VM provisioning is pending; durable claims will be retried.",
                    ),
              ),
              Effect.repeat(Schedule.spaced("2 seconds")),
              Effect.forkScoped,
            ),
          )
        : Layer.empty,
      threadVmSettings
        ? Layer.effectDiscard(
            reconcileThreadVmActivity(threadVmSettings).pipe(
              Effect.timeout("45 seconds"),
              Effect.catchCause((cause) =>
                Cause.hasInterrupts(cause)
                  ? Effect.interrupt
                  : Effect.logWarning("Thread VM activity inspection will retry."),
              ),
              Effect.repeat(Schedule.spaced("1 minute")),
              Effect.forkScoped,
            ),
          )
        : Layer.empty,
      threadVmSettings
        ? Layer.effectDiscard(
            reconcileThreadVmPauses(threadVmSettings).pipe(
              Effect.timeout("45 seconds"),
              Effect.catchCause((cause) =>
                Cause.hasInterrupts(cause)
                  ? Effect.interrupt
                  : Effect.logWarning("Thread VM pause reconciliation will retry."),
              ),
              Effect.repeat(Schedule.spaced("1 minute")),
              Effect.forkScoped,
            ),
          )
        : Layer.empty,
      threadVmSettings
        ? Layer.effectDiscard(
            reconcileThreadVmResumes(threadVmSettings).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterrupts(cause)
                  ? Effect.interrupt
                  : Effect.logWarning("Thread VM resume reconciliation failed."),
              ),
              Effect.repeat(Schedule.spaced("1 minute")),
              Effect.forkScoped,
            ),
          )
        : Layer.empty,
      threadVmSettings
        ? Layer.effectDiscard(
            reconcileThreadVmLeases(threadVmSettings).pipe(
              Effect.timeout("45 seconds"),
              Effect.catchCause((cause) =>
                Cause.hasInterrupts(cause)
                  ? Effect.interrupt
                  : Effect.logWarning("Thread VM lease renewal will retry."),
              ),
              Effect.repeat(Schedule.spaced("1 minute")),
              Effect.forkScoped,
            ),
          )
        : Layer.empty,
      threadVmSettings
        ? Layer.effectDiscard(
            reconcileThreadVmBackups(threadVmSettings).pipe(
              Effect.timeout(THREAD_VM_BACKUP_SWEEP_TIMEOUT),
              Effect.catchCause((cause) =>
                Cause.hasInterrupts(cause)
                  ? Effect.interrupt
                  : Effect.logWarning("Thread VM backup reconciliation will retry."),
              ),
              Effect.repeat(Schedule.spaced("1 minute")),
              Effect.forkScoped,
            ),
          )
        : Layer.empty,
      Layer.effectDiscard(
        reconcileThreadArtifacts().pipe(
          Effect.timeout("2 minutes"),
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.interrupt
              : Effect.logWarning("Thread artifact cleanup will retry."),
          ),
          Effect.repeat(Schedule.spaced("5 minutes")),
          Effect.forkScoped,
        ),
      ),
      Layer.effectDiscard(
        deliverPendingWorkflowJobs().pipe(
          Effect.ignoreCause({ log: true }),
          Effect.repeat(Schedule.spaced("10 seconds")),
          Effect.forkScoped,
        ),
      ),
      Layer.effectDiscard(
        StageRuns.sweep().pipe(
          Effect.ignoreCause({ log: true }),
          Effect.andThen(deliverCardStatusWrites()),
          Effect.ignoreCause({ log: true }),
          Effect.repeat(Schedule.spaced("10 seconds")),
          Effect.forkScoped,
        ),
      ),
      Layer.effectDiscard(
        generateBoards().pipe(
          Effect.ignoreCause({ log: true }),
          Effect.repeat(Schedule.spaced("1 minute")),
          Effect.forkScoped,
        ),
      ),
      Layer.effectDiscard(
        RepositoryPolicies.deliverPending().pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Policy delivery retry failed", { cause }),
          ),
          Effect.repeat(Schedule.spaced("30 seconds")),
          Effect.forkScoped,
        ),
      ),
    ).pipe(
      Layer.provide(NodeHttpServer.layer(createServer, { host: "127.0.0.1", port })),
      // Delegated thread ids exceed the router's default path parameter limit.
      Layer.provide(Layer.succeed(HttpRouter.RouterConfig, RELAY_HTTP_ROUTER_CONFIG)),
      Layer.provide(runtimeLayer),
      Layer.provide(
        Layer.succeed(
          WorkflowVmPrivateIngress,
          localVmConnections ? threadVmSettings?.compute : undefined,
        ),
      ),
      Layer.provide(Layer.succeed(ThreadVmRuntimeConfiguration, { settings: threadVmSettings })),
    ),
  );
});

NodeRuntime.runMain(main.pipe(Effect.provide(NodeServices.layer)));
