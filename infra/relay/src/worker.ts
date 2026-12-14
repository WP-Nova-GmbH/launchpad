import { threadVmPreviewRoutes } from "./http/ThreadVmPreviewProxy.ts";
import { threadVmPreviewCloudflare } from "./http/ThreadVmPreviewCloudflare.ts";
import { threadMovesApi } from "./http/ThreadMovesApi.ts";
import { threadArtifactsApi } from "./http/ThreadArtifactsApi.ts";
import { threadVmsApi } from "./http/ThreadVmsApi.ts";
import {
  loadThreadVmRuntimeSettings,
  ThreadVmRuntimeConfiguration,
  reconcileThreadVmProvisioning,
  reconcileThreadVmActivity,
  reconcileThreadVmPauses,
  reconcileThreadVmResumes,
  reconcileThreadVmLeases,
  reconcileThreadVmBackups,
  reconcileThreadArtifacts,
  THREAD_VM_BACKUP_SWEEP_TIMEOUT,
} from "./threads/ThreadVmRuntime.ts";
import {
  makeThreadArtifactObjects,
  ThreadArtifactObjectStorage,
} from "./threads/ThreadArtifactObjects.ts";
import { threadVmEnrollmentApi } from "./http/ThreadVmEnrollmentApi.ts";
import { threadEnvironmentApi } from "./http/ThreadEnvironmentApi.ts";
import { threadCommandsApi } from "./http/ThreadCommandsApi.ts";
import { threadHistoryApi } from "./http/ThreadHistoryApi.ts";
import { threadVmPolicyApi } from "./http/ThreadVmPolicyApi.ts";

import * as AutomaticVmStarts from "./workflowEvents/AutomaticVmStart.ts";
import * as WorkflowWake from "./jobs/WorkflowWake.ts";
import * as LinearIssues from "./boards/LinearIssues.ts";
import { deliverCardStatusWrites } from "./boards/CardStatusWrites.ts";
import { generateBoards } from "./boards/GenerateBoards.ts";
import { workflowVmPreparationLayer } from "./jobs/WorkflowVmPreparation.ts";
import { workflowEventsRoute } from "./http/WorkflowEventsRoute.ts";
import { claudeVmGatewayProxyRoute } from "./http/ClaudeVmGatewayProxy.ts";
import { repositoryAccessServerApi } from "./http/RepositoryAccessApi.ts";
import * as RepositoryPolicies from "./tenancy/RepositoryPolicies.ts";
import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import * as Drizzle from "alchemy/Drizzle/Postgres";
import * as Config from "effect/Config";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Stream from "effect/Stream";
import * as Etag from "effect/unstable/http/Etag";
import * as HttpPlatform from "effect/unstable/http/HttpPlatform";
import * as HttpRouter from "effect/unstable/http/HttpRouter";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import * as HttpApiScalar from "effect/unstable/httpapi/HttpApiScalar";

import { RelayApi } from "@t3tools/contracts/relay";

import {
  clientApi,
  dpopClientApi,
  healthApi,
  jobsApi,
  metadataApi,
  mobileApi,
  RELAY_HTTP_ROUTER_CONFIG,
  relayClientAuthLayer,
  relayDpopClientAuthLayer,
  makeRelayCors,
  relayDocsRedirectRoute,
  relayEnvironmentAuthLayer,
  relayNotFoundRoute,
  serverApi,
  traceRelayHttpRequestWith,
  tokenApi,
  withoutCapturedParentSpan,
} from "./http/Api.ts";
import { machineEnrollmentApi, machinesApi } from "./http/MachinesApi.ts";
import { organizationProjectsApi, projectCatalogServerApi } from "./http/ProjectCatalogApi.ts";
import { executorReleaseServerApi } from "./http/ExecutorReleaseApi.ts";
import { organizationSkillsServerApi } from "./http/OrganizationSkillsApi.ts";
import { providerAccountsServerApi } from "./http/ProviderAccountsApi.ts";
import { claudeVmGatewayApi } from "./http/ClaudeVmGatewayApi.ts";
import { codexVmConnectionsApi } from "./http/CodexVmConnectionsApi.ts";
import { threadVmCodexAuthApi } from "./http/ThreadVmCodexAuthApi.ts";
import { threadVmClaudeGatewayApi } from "./http/ThreadVmClaudePassApi.ts";
import * as ClaudeGatewayHttp from "./tenancy/ClaudeGatewayHttp.ts";
import * as CodexVmOAuth from "./tenancy/CodexVmOAuth.ts";
import { issueTrackersApi, issueTrackersServerApi } from "./http/IssueTrackersApi.ts";
import { turnAuthLayer } from "./issueTrackers/TurnAuthorization.ts";
import { workflowSourcesApi, workflowSourceCallbackRoute } from "./http/WorkflowSourcesApi.ts";
import { issueTrackerCallbackRoute } from "./http/IssueTrackerCallbackRoute.ts";
import * as IssueTrackerConnectionStore from "./issueTrackers/ConnectionStore.ts";
import * as IssueTrackerWriteOperationStore from "./issueTrackers/WriteOperationStore.ts";
import { sourceControlServerApi } from "./http/SourceControlApi.ts";
import { organizationApi, repositoriesApi } from "./http/TenancyApi.ts";
import { ManagedEndpointZone, RelayApiZone, RelayDeploymentConfig } from "./zone.ts";
import { makeRelayTraceLayer, RelayObservability } from "./observability.ts";
import * as DeliveryAttempts from "./agentActivity/DeliveryAttempts.ts";
import * as AgentActivityRows from "./agentActivity/AgentActivityRows.ts";
import * as Devices from "./agentActivity/Devices.ts";
import * as DpopProofs from "./auth/DpopProofs.ts";
import * as RelayTokens from "./auth/RelayTokens.ts";
import * as EnvironmentCredentials from "./environments/EnvironmentCredentials.ts";
import * as EnvironmentLinks from "./environments/EnvironmentLinks.ts";
import * as Jobs from "./jobs/Jobs.ts";
import * as Workflows from "./jobs/Workflows.ts";
import { workflowsApi } from "./http/WorkflowsApi.ts";
import { boardsApi } from "./http/BoardsApi.ts";
import { deliverPendingWorkflowJobs } from "./jobs/WorkflowDispatcher.ts";
import * as StageRuns from "./boards/StageRuns.ts";
import * as ManagedEndpointAllocations from "./environments/ManagedEndpointAllocations.ts";
import * as LiveActivities from "./agentActivity/LiveActivities.ts";
import * as RelayDb from "./db.ts";
import {
  RelayApnsDeliveryDeadLetterQueue,
  RelayApnsDeliveryQueue,
  RelayFcmDeliveryQueue,
  RelayFcmDeliveryDeadLetterQueue,
} from "./queues.ts";
import * as WebCrypto from "./WebCrypto.ts";
import * as FcmAssertionSigner from "./agentActivity/FcmAssertionSigner.ts";
import * as FcmClient from "./agentActivity/FcmClient.ts";
import * as FcmDeliveryQueueSender from "./agentActivity/FcmDeliveryQueueSender.ts";
import * as FcmDeliveries from "./agentActivity/FcmDeliveries.ts";
import * as FcmDeliveryQueueConsumer from "./agentActivity/FcmDeliveryQueueConsumer.ts";
import * as RelayConfiguration from "./Config.ts";
import * as AgentActivityPublisher from "./agentActivity/AgentActivityPublisher.ts";
import * as ApnsClient from "./agentActivity/ApnsClient.ts";
import * as ApnsProviderTokens from "./agentActivity/ApnsProviderTokens.ts";
import * as ApnsDeliveryQueue from "./agentActivity/ApnsDeliveryQueue.ts";
import * as ApnsDeliveries from "./agentActivity/ApnsDeliveries.ts";
import * as EnvironmentConnector from "./environments/EnvironmentConnector.ts";
import * as EnvironmentLinker from "./environments/EnvironmentLinker.ts";
import * as EnvironmentPublishSignatures from "./environments/EnvironmentPublishSignatures.ts";
import * as EnvironmentProjectCatalogSignatures from "./environments/EnvironmentProjectCatalogSignatures.ts";
import * as ManagedEndpointProvider from "./environments/ManagedEndpointProvider.ts";
import * as ManagedEndpointReaper from "./environments/ManagedEndpointReaper.ts";
import * as ManagedTunnelLimits from "./environments/ManagedTunnelLimits.ts";
import * as MobileRegistrations from "./agentActivity/MobileRegistrations.ts";
import * as MachineEnroller from "./machines/MachineEnroller.ts";
import * as MachineLimits from "./machines/MachineLimits.ts";
import * as Machines from "./machines/Machines.ts";
import * as OrganizationProjectCatalog from "./projects/OrganizationProjectCatalog.ts";
import * as Invitations from "./tenancy/Invitations.ts";
import * as Organizations from "./tenancy/Organizations.ts";
import * as Repositories from "./tenancy/Repositories.ts";
import * as GithubApp from "./tenancy/GithubApp.ts";
import * as GithubAppRecords from "./tenancy/GithubAppRecords.ts";
import * as GithubAppSetup from "./tenancy/GithubAppSetup.ts";
import * as GithubInstallations from "./tenancy/GithubInstallations.ts";
import * as OrganizationSkills from "./tenancy/OrganizationSkills.ts";
import * as ProviderAccounts from "./tenancy/ProviderAccounts.ts";
import * as RelaySecretBox from "./auth/SecretBox.ts";
import { githubAppSetupRoutes } from "./http/GithubAppSetupRoute.ts";
import * as UserDirectory from "./tenancy/UserDirectory.ts";

const webcryptoLayer = Layer.succeed(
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

const httpPlatformNotSupportedLayer = Layer.succeed(HttpPlatform.HttpPlatform, {
  platform: "web",
  compression: {
    algorithms: new Set<HttpPlatform.CompressionAlgorithm>(),
    compressResponse: (response) => Effect.succeed(response),
  },
  fileResponse: () => Effect.die("Relay API does not serve filesystem responses"),
  fileWebResponse: () => Effect.die("Relay API does not serve file responses"),
});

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

const CloudMintKeyPair = Alchemy.KeyPair("CloudMintKeyPair");
const ApnsDeliveryJobSigningSecret = Alchemy.makeRandom("ApnsDeliveryJobSigningSecret", {
  bytes: 32,
});
const ThreadArtifactsBucket = Cloudflare.R2.Bucket("ThreadArtifactsBucket").pipe(
  RemovalPolicy.retain(),
);

export class Api extends Cloudflare.Worker<Api, {}>()("Api") {}

export const ApiLive = Api.make(
  RelayDeploymentConfig.pipe(
    Effect.map(({ relayPublicDomain }) => ({
      main: import.meta.filename,
      compatibility: {
        date: "2026-05-22",
        flags: ["nodejs_compat"],
      },
      domain: relayPublicDomain,
    })),
    Effect.orDie,
  ),
  Effect.gen(function* () {
    //
    // 1. Provision Infrastructure for the Worker to use
    //
    const { relayPublicOrigin, stage } = yield* RelayDeploymentConfig;
    const apnsDeliveryQueue = yield* RelayApnsDeliveryQueue;
    const apnsDeliveryDeadLetterQueue = yield* RelayApnsDeliveryDeadLetterQueue;
    const fcmDeliveryQueue = yield* RelayFcmDeliveryQueue;
    const fcmDeliveryDeadLetterQueue = yield* RelayFcmDeliveryDeadLetterQueue;
    const cloudMintKeyPair = yield* CloudMintKeyPair;
    const relayApiZone = yield* RelayApiZone;
    const managedEndpointZone = yield* ManagedEndpointZone;
    const randomApnsDeliveryJobSigningSecret = yield* ApnsDeliveryJobSigningSecret;
    const observability = yield* RelayObservability;

    //
    // 2. Create bindings
    //
    const apnsEnabled = yield* Config.Boolean("APNS_ENABLED").pipe(Config.withDefault(true));
    const apnsCredentials = apnsEnabled
      ? {
          environment: yield* Config.schema(RelayConfiguration.ApnsEnvironment, "APNS_ENVIRONMENT"),
          teamId: yield* Config.String("APNS_TEAM_ID"),
          keyId: yield* Config.String("APNS_KEY_ID"),
          bundleId: yield* Config.String("APNS_BUNDLE_ID"),
          privateKey: yield* Config.Redacted("APNS_PRIVATE_KEY"),
        }
      : null;
    const fcmServiceAccount = Option.getOrUndefined(
      Option.filter(
        yield* Config.option(Config.Redacted("FCM_SERVICE_ACCOUNT")),
        (value) => Redacted.value(value).trim().length > 0,
      ),
    );
    const apnsDeliveryJobSigningSecret = yield* randomApnsDeliveryJobSigningSecret;
    const apnsDeliveryQueueSender = yield* Cloudflare.Queues.WriteQueue(apnsDeliveryQueue);
    const fcmDeliveryQueueSender = yield* Cloudflare.Queues.WriteQueue(fcmDeliveryQueue);

    const axiomDatasetName = yield* observability.traces.name;
    const axiomIngestToken = yield* observability.workerIngestToken.token;
    const axiomTracesEndpoint = yield* observability.traces.otelTracesEndpoint;

    // Optional: a deployment without a GitHub App simply hides the surface.
    const linearWorkflow = RelayConfiguration.workflowLinearConfiguration(
      Option.getOrUndefined(yield* Config.String("LINEAR_WORKFLOW_CLIENT_ID").pipe(Config.option)),
      Option.getOrUndefined(
        yield* Config.String("LINEAR_WORKFLOW_ORGANIZATION_ID").pipe(Config.option),
      ),
      Option.getOrUndefined(
        yield* Config.Redacted("LINEAR_WORKFLOW_CLIENT_SECRET").pipe(Config.option),
      ),
    );
    const linearWebhookSecret = yield* Config.Redacted("LINEAR_WORKFLOW_WEBHOOK_SECRET").pipe(
      Config.option,
    );
    const linearWebhookGeneration = yield* Config.String("LINEAR_WORKFLOW_WEBHOOK_GENERATION").pipe(
      Config.option,
    );
    const linearAdmissionEnabled = yield* Config.Boolean("LINEAR_WORKFLOW_ADMISSION_ENABLED").pipe(
      Config.withDefault(false),
    );
    const githubAppId = yield* Config.String("GITHUB_APP_ID").pipe(Config.option);
    const githubAppSlug = yield* Config.String("GITHUB_APP_SLUG").pipe(Config.option);
    const githubAppPrivateKey = yield* Config.Redacted("GITHUB_APP_PRIVATE_KEY").pipe(
      Config.option,
    );

    const executorSourceGitUrl = yield* Config.String("MACHINE_SOURCE_GIT_URL").pipe(
      Config.withDefault("https://github.com/WP-Nova-GmbH/launchpad.git"),
    );
    // Executors follow this ref of the same source they were bootstrapped from.
    const executorSourceRef = yield* Config.String("MACHINE_SOURCE_GIT_REF").pipe(
      Config.withDefault("main"),
    );

    const clerkSecretKey = yield* Config.Redacted("CLERK_SECRET_KEY");
    const clerkPublishableKey = yield* Config.String("CLERK_PUBLISHABLE_KEY");
    const clerkJwtAudience = yield* Config.String("CLERK_JWT_AUDIENCE");

    const cloudMintPrivateKey = yield* cloudMintKeyPair.privateKey;
    const cloudMintPublicKey = yield* cloudMintKeyPair.publicKey;
    const hyperdrive = yield* Cloudflare.Hyperdrive.Connect(yield* RelayDb.RelayHyperdrive);
    const db = yield* Drizzle.Postgres(hyperdrive.connectionString);

    const managedEndpointTunnelBinding = yield* Cloudflare.Tunnel.ReadWriteTunnel();
    // Keep Worker custom-domain reconciliation ordered after API zone provisioning.
    yield* yield* relayApiZone.zoneId;
    const managedEndpointDnsBinding = yield* Cloudflare.DNS.ReadWriteDns(managedEndpointZone);
    const managedEndpointZoneName = yield* managedEndpointZone.name;
    const managedEndpointCleanupMode = yield* RelayConfiguration.managedEndpointCleanupModeConfig;

    //
    // 3. Runtime layers and app construction
    //
    const alchemyRuntimeContext: Alchemy.BaseRuntimeContext = yield* Cloudflare.Worker;
    const artifactBucket = yield* Cloudflare.R2.ReadWriteBucket(ThreadArtifactsBucket);

    const vmSettings = yield* loadThreadVmRuntimeSettings;
    const threadVmSettings =
      vmSettings && stage === "prod"
        ? { ...vmSettings, workflowExecutionEnabled: false }
        : vmSettings;
    const loadSettings = Effect.gen(function* () {
      return RelayConfiguration.RelayConfiguration.of({
        relayIssuer: relayPublicOrigin,
        ...(fcmServiceAccount ? { fcmServiceAccount } : {}),
        apns: apnsCredentials,
        apnsDeliveryJobSigningSecret: yield* apnsDeliveryJobSigningSecret,
        clerkSecretKey,
        clerkPublishableKey,
        clerkJwtAudience,
        cloudMintPrivateKey: yield* cloudMintPrivateKey,
        cloudMintPublicKey: yield* cloudMintPublicKey,
        linearWorkflowWebhook: RelayConfiguration.workflowWebhookConfiguration(
          linearWorkflow,
          Option.getOrUndefined(linearWebhookSecret),
          Option.getOrUndefined(linearWebhookGeneration),
          linearAdmissionEnabled,
        ),
        linearWorkflow,
        github:
          Option.isSome(githubAppId) &&
          Option.isSome(githubAppSlug) &&
          Option.isSome(githubAppPrivateKey)
            ? {
                appId: githubAppId.value,
                appSlug: githubAppSlug.value,
                privateKey: githubAppPrivateKey.value,
              }
            : undefined,
        managedEndpointBaseDomain: yield* managedEndpointZoneName,
        managedEndpointNamespace: stage,
        executorSource: { gitUrl: executorSourceGitUrl, ref: executorSourceRef },
        managedEndpointCleanupMode,
      });
    });

    const relayTraceLayer = Layer.unwrap(
      Effect.all({
        tracesDatasetName: axiomDatasetName,
        tracesEndpoint: axiomTracesEndpoint,
        ingestToken: axiomIngestToken,
      }).pipe(Effect.map(makeRelayTraceLayer)),
    );

    const runtimeLayer = WorkflowWake.layer
      .pipe(
        Layer.provideMerge(AutomaticVmStarts.layer),
        Layer.provideMerge(LinearIssues.stageIssueReaderLayer),
        Layer.provideMerge(workflowVmPreparationLayer),
        Layer.provideMerge(
          Layer.succeed(ThreadVmRuntimeConfiguration, { settings: threadVmSettings }),
        ),
      )
      .pipe(
        Layer.provideMerge(MobileRegistrations.layer),
        Layer.provideMerge(AgentActivityPublisher.layer),
        Layer.provideMerge(EnvironmentConnector.layer),
        Layer.provideMerge(RepositoryPolicies.controlLayer),
        Layer.provideMerge(EnvironmentLinker.layer),
        Layer.provideMerge(MachineEnroller.layer),
        Layer.provideMerge(MachineLimits.layer),
        Layer.provideMerge(
          Layer.merge(EnvironmentPublishSignatures.layer, ManagedEndpointReaper.layer),
        ),
        Layer.provideMerge(EnvironmentProjectCatalogSignatures.layer),
        Layer.provideMerge(
          ManagedEndpointProvider.layerCloudflareBindings(
            managedEndpointTunnelBinding,
            managedEndpointDnsBinding,
            alchemyRuntimeContext,
          ),
        ),
        Layer.provideMerge(DpopProofs.layer),
        Layer.provideMerge(ApnsDeliveries.layer),
        Layer.provideMerge(
          FcmDeliveries.layer.pipe(
            Layer.provide(
              Layer.succeed(FcmDeliveryQueueSender.FcmDeliveryQueueSender, {
                send: (body) =>
                  fcmDeliveryQueueSender
                    .send(body)
                    .pipe(Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext)),
              }),
            ),
            Layer.provideMerge(
              FcmClient.layer.pipe(
                Layer.provide(FcmAssertionSigner.layer),
                Layer.provide(
                  Layer.succeed(WebCrypto.WebCrypto, { subtle: globalThis.crypto.subtle }),
                ),
              ),
            ),
          ),
        ),
        Layer.provideMerge(ApnsClient.layer.pipe(Layer.provideMerge(ApnsProviderTokens.layer))),
        Layer.provideMerge(
          ApnsDeliveryQueue.layerCloudflareQueues(apnsDeliveryQueueSender, alchemyRuntimeContext),
        ),
        // Row stores that need nothing but RelayDb.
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
            ClaudeGatewayHttp.layerFetch,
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
          Layer.succeed(
            ThreadArtifactObjectStorage,
            makeThreadArtifactObjects(artifactBucket, alchemyRuntimeContext),
          ),
        ),
        Layer.provideMerge(LiveActivities.layer),
        Layer.provideMerge(DeliveryAttempts.layer),
        Layer.provideMerge(RelayTokens.layer),
        Layer.provideMerge(GithubAppSetup.layer),
        // Below GithubApp and the setup: the App created from settings is what they read.
        Layer.provideMerge(Layer.mergeAll(GithubAppRecords.layer, RelaySecretBox.layer)),
        Layer.provideMerge(
          RelayDb.RelayTransactions.layer.pipe(
            Layer.provideMerge(Layer.succeed(RelayDb.RelayDb, db)),
          ),
        ),
        Layer.provideMerge(Layer.effect(RelayConfiguration.RelayConfiguration, loadSettings)),
        Layer.provideMerge(webcryptoLayer),
      );

    const appLayer = relayApiLayer.pipe(
      Layer.provideMerge(relayClientAuthLayer),
      Layer.provideMerge(relayDpopClientAuthLayer),
      Layer.provideMerge(relayEnvironmentAuthLayer),
      Layer.provideMerge(turnAuthLayer),
      Layer.provide(runtimeLayer),
    );

    yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
      apnsDeliveryQueue,
      {
        batchSize: 10,
        maxRetries: 5,
        maxWaitTime: "5 seconds",
        retryDelay: "30 seconds",
        deadLetterQueue: apnsDeliveryDeadLetterQueue.queueName as unknown as string,
      },
      (stream) =>
        stream.pipe(
          Stream.withSpan("relay.apn_delivery_queue.process_batch"),
          Stream.runForEach((message) =>
            ApnsDeliveries.ApnsDeliveries.pipe(
              Effect.flatMap((deliveries) => deliveries.processSignedJob(message.body)),
              Effect.withSpan("relay.apn_delivery_queue.process_message"),
            ),
          ),
          Effect.provide(runtimeLayer),
        ),
    );

    yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
      fcmDeliveryQueue,
      {
        batchSize: 10,
        maxRetries: 5,
        maxWaitTime: "1 second",
        retryDelay: "30 seconds",
        deadLetterQueue: fcmDeliveryDeadLetterQueue.queueName as unknown as string,
      },
      (stream) =>
        stream.pipe(
          Stream.withSpan("relay.fcm_delivery_queue.process_batch"),
          Stream.runForEach(FcmDeliveryQueueConsumer.processMessage),
          Effect.provide(runtimeLayer),
        ),
    );

    if (threadVmSettings) {
      yield* Cloudflare.Workers.cron("* * * * *", () =>
        reconcileThreadVmProvisioning(threadVmSettings).pipe(
          Effect.timeout("90 seconds"),
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.interrupt
              : Effect.logWarning(
                  "Thread VM provisioning is pending; durable claims will be retried.",
                ),
          ),
          Effect.provide(Layer.merge(runtimeLayer, relayTraceLayer)),
        ),
      );
      yield* Cloudflare.Workers.cron("* * * * *", () =>
        reconcileThreadVmActivity(threadVmSettings).pipe(
          Effect.timeout("45 seconds"),
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.interrupt
              : Effect.logWarning("Thread VM activity inspection will retry."),
          ),
          Effect.provide(Layer.merge(runtimeLayer, relayTraceLayer)),
        ),
      );
      yield* Cloudflare.Workers.cron("* * * * *", () =>
        reconcileThreadVmPauses(threadVmSettings).pipe(
          Effect.timeout("45 seconds"),
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.interrupt
              : Effect.logWarning("Thread VM pause reconciliation will retry."),
          ),
          Effect.provide(Layer.merge(runtimeLayer, relayTraceLayer)),
        ),
      );
      yield* Cloudflare.Workers.cron("* * * * *", () =>
        reconcileThreadVmResumes(threadVmSettings).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.interrupt
              : Effect.logWarning("Thread VM resume reconciliation failed."),
          ),
          Effect.provide(Layer.merge(runtimeLayer, relayTraceLayer)),
        ),
      );
      yield* Cloudflare.Workers.cron("* * * * *", () =>
        reconcileThreadVmLeases(threadVmSettings).pipe(
          Effect.timeout("45 seconds"),
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.interrupt
              : Effect.logWarning("Thread VM lease renewal will retry."),
          ),
          Effect.provide(Layer.merge(runtimeLayer, relayTraceLayer)),
        ),
      );
      yield* Cloudflare.Workers.cron("* * * * *", () =>
        reconcileThreadVmBackups(threadVmSettings).pipe(
          Effect.timeout(THREAD_VM_BACKUP_SWEEP_TIMEOUT),
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.interrupt
              : Effect.logWarning("Thread VM backup reconciliation will retry."),
          ),
          Effect.provide(Layer.merge(runtimeLayer, relayTraceLayer)),
        ),
      );
    }

    yield* Cloudflare.Workers.cron("*/5 * * * *", () =>
      reconcileThreadArtifacts().pipe(
        Effect.timeout("2 minutes"),
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logWarning("Thread artifact cleanup will retry."),
        ),
        Effect.provide(Layer.merge(runtimeLayer, relayTraceLayer)),
      ),
    );

    yield* Cloudflare.Workers.cron("* * * * *", () =>
      deliverPendingWorkflowJobs().pipe(
        Effect.ignoreCause({ log: true }),
        Effect.andThen(StageRuns.sweep()),
        Effect.ignoreCause({ log: true }),
        Effect.andThen(deliverCardStatusWrites()),
        Effect.ignoreCause({ log: true }),
        Effect.andThen(generateBoards()),
        Effect.ignoreCause({ log: true }),
        Effect.provide(runtimeLayer),
      ),
    );
    yield* Cloudflare.Workers.cron("*/5 * * * *", () =>
      Effect.all(
        [
          RepositoryPolicies.deliverPending().pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Policy delivery retry failed", { cause }),
            ),
          ),
          DpopProofs.DpopProofReplay.pipe(
            Effect.flatMap((dpopProofs) => dpopProofs.pruneExpired),
            // Keep completed thread rows long enough to show their final state.
            Effect.andThen(
              Effect.all([AgentActivityRows.AgentActivityRows, DateTime.now]).pipe(
                Effect.flatMap(([activityRows, now]) =>
                  activityRows.pruneTerminal({
                    updatedBefore: DateTime.formatIso(DateTime.subtract(now, { minutes: 30 })),
                  }),
                ),
              ),
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : Effect.logWarning("Failed to prune expired relay state", { cause }),
            ),
          ),
          ManagedEndpointReaper.ManagedEndpointReaper.pipe(
            Effect.flatMap((reaper) => reaper.sweep.pipe(Effect.timeout("2 minutes"))),
            Effect.tap((result) =>
              result.scanned > 0
                ? Effect.logInfo("Finished managed tunnel cleanup", result)
                : Effect.void,
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : Effect.logWarning("Failed to clean up inactive managed tunnels", { cause }),
            ),
          ),
        ],
        { concurrency: 2, discard: true },
      ).pipe(
        Effect.withSpan("relay.cron.prune_expired_state"),
        // Export cron spans to Axiom like HTTP spans; the scope flushes them before the run ends.
        Effect.provide(Layer.merge(runtimeLayer, relayTraceLayer)),
      ),
    );

    const fetch = Layer.mergeAll(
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
      ).pipe(
        Layer.provide([
          Etag.layerWeak,
          httpPlatformNotSupportedLayer,
          makeRelayCors(threadVmSettings?.previewBaseUrl),
        ]),
      ),
      relayNotFoundRoute,
      threadVmPreviewRoutes.pipe(
        Layer.provide(Layer.merge(runtimeLayer, threadVmPreviewCloudflare)),
      ),
    ).pipe(
      HttpRouter.toHttpEffect,
      Effect.provideService(HttpRouter.RouterConfig, RELAY_HTTP_ROUTER_CONFIG),
      withoutCapturedParentSpan,
      Effect.flatMap((httpEffect) =>
        traceRelayHttpRequestWith(httpEffect, relayTraceLayer, threadVmSettings?.previewBaseUrl),
      ),
    );

    return { fetch };
  }).pipe(
    Effect.provide(
      Layer.empty.pipe(
        Layer.provideMerge(Cloudflare.Hyperdrive.ConnectBinding),
        Layer.provideMerge(Cloudflare.Workers.CronEventSourceLive),
        Layer.provideMerge(Cloudflare.Queues.WriteQueueBinding),
        Layer.provideMerge(Cloudflare.Queues.EventSourceLive),
        Layer.provideMerge(Cloudflare.R2.ReadWriteBucketBinding),
        Layer.provideMerge(Cloudflare.Tunnel.ReadWriteTunnelBinding),
        Layer.provideMerge(Cloudflare.DNS.ReadWriteDnsHttp),
      ),
    ),
  ),
);

export default ApiLive;
