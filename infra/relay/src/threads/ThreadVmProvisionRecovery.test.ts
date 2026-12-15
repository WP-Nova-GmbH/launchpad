import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import * as PgClient from "@effect/sql-pg/PgClient";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Redacted from "effect/Redacted";
import { Template } from "e2b";
import { vi } from "vite-plus/test";
import * as RelayConfiguration from "../Config.ts";
import { RelayDb } from "../db.ts";
import { ThreadVmComputeError } from "../machines/E2BThreadVmCompute.ts";
import { ThreadArtifactObjectStorage } from "./ThreadArtifactObjects.ts";
import { makeLocalThreadArtifactObjects } from "./ThreadArtifactLocalObjects.ts";
import { makeThreadPlacementStore } from "./ThreadPlacementStore.ts";
import { makeThreadVmAllocationStore } from "./ThreadVmAllocationStore.ts";
import { makeThreadVmCapacityStore } from "./ThreadVmCapacityStore.ts";
import { makeThreadVmProvisionStore } from "./ThreadVmProvisionStore.ts";
import { makeThreadVmProvisionWorker } from "./ThreadVmProvisionWorker.ts";
import { reconcileThreadVmProvisioning } from "./ThreadVmRuntime.ts";
import { nativeCheckpointCatalogTestLayer } from "./testUtils/nativeCheckpointCatalog.ts";
import { nativeRestoreSecretBoxTestLayer } from "./testUtils/nativeRestoreCatalog.ts";

type Compute = Parameters<typeof makeThreadVmProvisionWorker>[1];

const provisionFixture = Effect.fnUntraced(function* (hostId: string = NodeCrypto.randomUUID()) {
  const sql = yield* PgClient.PgClient;
  const threadId = NodeCrypto.randomUUID(),
    ownerUserId = NodeCrypto.randomUUID(),
    allocationId = NodeCrypto.randomUUID(),
    operationId = NodeCrypto.randomUUID();
  yield* sql`INSERT INTO relay_organizations(organization_id,name,created_at,updated_at) VALUES('org','Tests','now','now') ON CONFLICT DO NOTHING`;
  yield* sql`INSERT INTO relay_repositories(repository_id,organization_id,name,created_at,updated_at) VALUES('repo','org','Tests','now','now') ON CONFLICT DO NOTHING`;
  yield* sql`INSERT INTO relay_organization_members(organization_id,user_id,role,created_at,updated_at) VALUES('org',${ownerUserId},'admin','now','now')`;
  yield* makeThreadPlacementStore(sql).enroll({
    threadId,
    environmentId: "local",
    projectId: "local-project",
    organizationId: "org",
    repositoryId: "repo",
    ownerUserId,
  });
  yield* makeThreadVmAllocationStore(sql).reserve({
    allocationId,
    threadId,
    ownerUserId,
    organizationId: "org",
    templateId: "template:build-verified",
  });
  yield* makeThreadVmCapacityStore(sql).configure(hostId, 100);
  const provisions = makeThreadVmProvisionStore(sql);
  yield* provisions.enqueue({ allocationId, operationId, generation: 2, hostId });
  const vm = {
    sandboxId: `vm-${allocationId}`,
    metadata: {
      "launchpad.managed": "thread-vm-v1",
      "launchpad.allocation_id": allocationId,
      "launchpad.operation_id": operationId,
      "launchpad.thread_id": threadId,
      "launchpad.generation": "2",
    },
  };
  let connects = 0;
  const compute = {
    create: () => Effect.succeed({ sandboxId: vm.sandboxId }),
    recoverIngress: (sandboxId: string) =>
      Effect.sync(() => {
        connects++;
        return { sandboxId, trafficAccessToken: Redacted.make("private-token") };
      }),
    findOperation: () => Effect.succeed([vm]),
  } satisfies Compute;
  return {
    sql,
    provisions,
    allocationId,
    operationId,
    vm,
    compute,
    connects: () => connects,
    worker: (client: Compute = compute) =>
      makeThreadVmProvisionWorker(sql, client, "template:build-verified", hostId),
    eligible: sql`UPDATE relay_thread_vm_provisions SET retry_at=clock_timestamp() WHERE allocation_id=${allocationId}`,
  };
});
type ProvisionFixture = Effect.Success<ReturnType<typeof provisionFixture>>;

const lostConnect = Effect.fnUntraced(function* (f: ProvisionFixture) {
  yield* f
    .worker({
      ...f.compute,
      recoverIngress: () =>
        Effect.fail(
          new ThreadVmComputeError({
            operation: "recover ingress",
            message: "Lost native reply",
            connectUncertain: true,
          }),
        ),
    })
    .runOne();
  expect((yield* f.provisions.get(f.allocationId))?.ingressRecoveryClaimId).toEqual(
    expect.any(String),
  );
  yield* f.eligible;
});
const ageConnect = (f: ProvisionFixture) =>
  f.sql`UPDATE relay_thread_vm_provisions SET retry_at=clock_timestamp(),
    ingress_recovery_dispatched_at=ingress_recovery_dispatched_at-interval '15 minutes'
    WHERE allocation_id=${f.allocationId}`;
const unknownCreate = Effect.fnUntraced(function* (f: ProvisionFixture) {
  const absent = { ...f.compute, findOperation: () => Effect.succeed([]) };
  yield* f
    .worker({
      ...absent,
      create: () =>
        Effect.fail(new ThreadVmComputeError({ operation: "create", message: "Lost reply" })),
    })
    .runOne();
  yield* f.eligible;
  return absent;
});
const createState = Effect.fnUntraced(function* (f: ProvisionFixture) {
  const [row] = yield* f.sql<{ phase: string; errorCode: string | null; allocation: string }>`
    SELECT p.phase,p.error_code AS "errorCode",a.state AS allocation
    FROM relay_thread_vm_provisions p JOIN relay_thread_vm_allocations a USING(allocation_id)
    WHERE p.allocation_id=${f.allocationId}`;
  const capacity = yield* makeThreadVmCapacityStore(f.sql).get(f.operationId);
  return { ...row, capacity: capacity?.state };
});

const sweepSettings = (hostId: string) => ({
  hostId,
  maxRunningVms: 2,
  publicRelayUrl: "https://relay.test",
  autoPauseEnabled: false,
  autoDeleteEnabled: false,
  templateBuildId: "verified",
  compute: {
    apiUrl: "https://compute.test",
    sandboxUrl: "https://proxy.test",
    apiKey: Redacted.make("secret"),
    templateId: "template:build-verified",
    timeoutMs: 600_000,
    hostAddresses: ["192.0.2.1"],
  },
});
const failDeferOf = (sql: PgClient.PgClient, allocationId: string) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      yield* sql.unsafe(`CREATE OR REPLACE FUNCTION fail_provision_defer() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected persistence failure'; END $$`);
      yield* sql.unsafe(`CREATE TRIGGER fail_provision_defer BEFORE UPDATE ON relay_thread_vm_provisions
        FOR EACH ROW WHEN (NEW.allocation_id='${allocationId}' AND NEW.error_code IS NOT NULL)
        EXECUTE FUNCTION fail_provision_defer()`);
    }),
    () =>
      sql
        .unsafe("DROP TRIGGER fail_provision_defer ON relay_thread_vm_provisions")
        .pipe(Effect.orDie),
  );

const layer = Layer.mergeAll(
  Layer.effect(RelayDb, PgDrizzle.makeWithDefaults()),
  Layer.effect(
    ThreadArtifactObjectStorage,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return makeLocalThreadArtifactObjects(
        fs,
        yield* fs.makeTempDirectoryScoped({ prefix: "provision-objects-" }),
      );
    }),
  ),
  RelayConfiguration.layer({
    relayIssuer: "https://relay.test",
    apns: null,
    clerkSecretKey: Redacted.make("clerk"),
    clerkPublishableKey: "public",
    clerkJwtAudience: "relay",
    apnsDeliveryJobSigningSecret: Redacted.make("push"),
    cloudMintPrivateKey: Redacted.make("provision-test-key"),
    cloudMintPublicKey: "public",
    managedEndpointBaseDomain: undefined,
    managedEndpointNamespace: undefined,
  }),
  nativeRestoreSecretBoxTestLayer,
).pipe(Layer.provideMerge(nativeCheckpointCatalogTestLayer));

describe.skipIf(!process.env.LAUNCHPAD_VM_TEST_DATABASE_URL)("thread VM provision recovery", () => {
  it.layer(layer)((it) => {
    it.effect("an unconfirmed connect is held while it may still be in flight", () =>
      Effect.gen(function* () {
        const f = yield* provisionFixture();
        yield* lostConnect(f);
        expect(yield* f.worker().runOne()).toBe(false);
        expect(f.connects()).toBe(0);
      }),
    );

    it.effect("an unconfirmed connect settles once E2B still shows the exact VM", () =>
      Effect.gen(function* () {
        const f = yield* provisionFixture();
        yield* lostConnect(f);
        yield* ageConnect(f);
        expect(yield* f.worker().runOne()).toBe(true);
        expect(f.connects()).toBe(1);
        expect(yield* f.provisions.get(f.allocationId)).toMatchObject({
          phase: "created",
          ingressRecoveryClaimId: null,
        });
      }),
    );

    it.effect("an unconfirmed connect stays held when E2B shows another VM", () =>
      Effect.gen(function* () {
        const f = yield* provisionFixture();
        yield* lostConnect(f);
        yield* ageConnect(f);
        yield* f
          .worker({
            ...f.compute,
            findOperation: () => Effect.succeed([{ ...f.vm, sandboxId: "another-vm" }, f.vm]),
          })
          .runOne();
        expect(f.connects()).toBe(0);
        expect(yield* f.provisions.get(f.allocationId)).toMatchObject({
          phase: "creating",
          ingressRecoveryClaimId: expect.any(String),
          errorCode: "identity_conflict",
        });
      }),
    );

    it.effect("an unconfirmed create waits while it could still land", () =>
      Effect.gen(function* () {
        const f = yield* provisionFixture();
        const absent = yield* unknownCreate(f);
        expect(yield* f.worker(absent).runOne()).toBe(true);
        expect(yield* createState(f)).toEqual({
          phase: "creating",
          errorCode: "create_uncertain",
          allocation: "creating",
          capacity: "started",
        });
      }),
    );

    it.effect("an unconfirmed create that never landed fails visibly and frees its slot", () =>
      Effect.gen(function* () {
        const f = yield* provisionFixture();
        const absent = yield* unknownCreate(f);
        yield* f.sql`UPDATE relay_thread_vm_provisions
          SET create_started_at=create_started_at-interval '15 minutes'
          WHERE allocation_id=${f.allocationId}`;
        expect(yield* f.worker(absent).runOne()).toBe(true);
        expect(yield* createState(f)).toEqual({
          phase: "cancelled",
          errorCode: "create_rejected",
          allocation: "deleted",
          capacity: "released",
        });
      }),
    );

    it.effect("a failing VM worker does not stop the host sweep for the next VM", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const hostId = NodeCrypto.randomUUID();
          const failing = yield* provisionFixture(hostId);
          const next = yield* provisionFixture(hostId);
          yield* failDeferOf(failing.sql, failing.allocationId);
          yield* Effect.addFinalizer(() => Effect.sync(() => vi.restoreAllMocks()));
          vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("No network in tests"));
          const tags = vi.spyOn(Template, "getTags").mockResolvedValue([]);
          yield* reconcileThreadVmProvisioning(sweepSettings(hostId));
          expect(tags).toHaveBeenCalledTimes(2);
          expect(yield* failing.provisions.get(failing.allocationId)).toMatchObject({
            claimId: expect.any(String),
            errorCode: null,
          });
          expect((yield* next.provisions.get(next.allocationId))?.errorCode).toBe(
            "compute_unavailable",
          );
        }),
      ),
    );
  });
});
