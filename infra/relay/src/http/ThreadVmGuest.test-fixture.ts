import type { PgClient } from "@effect/sql-pg/PgClient";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { RelayClientPrincipal, RelayEnvironmentPrincipal } from "@t3tools/contracts/relay";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { RelaySecretBox } from "../auth/SecretBox.ts";
import { RelayDb } from "../db.ts";
import { organizationId, userId } from "../tenancy/CodexVmConnections.test-fixture.ts";
import { ThreadArtifactObjectStorage } from "../threads/ThreadArtifactObjects.ts";
import { ThreadVmRuntimeConfiguration } from "../threads/ThreadVmRuntime.ts";

export const threadId = ThreadId.make("vm-codex-thread"),
  repositoryId = "vm-codex-repo",
  allocationId = "vm-allocation",
  operationId = "7bf40eb2-47e6-40f1-bca2-aae3f988dc22",
  environmentId = EnvironmentId.make("vm-environment"),
  credentialId = "vm-credential";
export const identity = { organizationId, threadId, allocationId, environmentId, generation: 2 };
export const owner = { threadId, environmentId, generation: 2 };
export const binding = { operationId, allocationId, generation: 2 };
export const readyInput = {
  ...owner,
  operationId,
  sourceCursor: 0,
  manifestSha256: "a".repeat(64),
  attempt: 1,
};
export const principal = {
  environmentId,
  credentialId,
  environmentPublicKey: "vm-public-key",
  threadVm: { allocationId, threadId, repositoryId, generation: 2 },
};

export const seedVmGuest = Effect.fnUntraced(function* (sql: PgClient) {
  yield* sql`INSERT INTO relay_repositories(repository_id,organization_id,name,created_at,updated_at) VALUES(${repositoryId},${organizationId},'Test','now','now')`;
  yield* sql`INSERT INTO relay_thread_placements(thread_id,organization_id,repository_id,owner_user_id,environment_id,project_id,generation,operation_id)
    VALUES(${threadId},${organizationId},${repositoryId},${userId},'local','project',1,${operationId})`;
  yield* sql`INSERT INTO relay_thread_moves(operation_id,thread_id,actor_user_id,source_environment_id,expected_generation,destination_environment_id,destination_project_id,phase)
    VALUES(${operationId},${threadId},${userId},'local',1,${environmentId},'vm-project','preparing')`;
  yield* sql`INSERT INTO relay_thread_vm_allocations(allocation_id,thread_id,organization_id,owner_user_id,template_id,state,compute_ref)
    VALUES(${allocationId},${threadId},${organizationId},${userId},'template:build','running','sandbox')`;
  yield* sql`INSERT INTO relay_thread_vm_provisions(allocation_id,operation_id,generation,phase) VALUES(${allocationId},${operationId},2,'created')`;
  yield* sql`INSERT INTO relay_environment_credentials(credential_id,environment_id,environment_public_key,credential_hash,created_at,updated_at)
    VALUES(${credentialId},${environmentId},'vm-public-key',${credentialId},'now','now')`;
  yield* sql`INSERT INTO relay_thread_vm_bindings(environment_id,allocation_id,thread_id,repository_id,generation,environment_public_key,credential_id)
    VALUES(${environmentId},${allocationId},${threadId},${repositoryId},2,'vm-public-key',${credentialId})`;
  yield* sql`INSERT INTO relay_thread_vm_enrollments(allocation_id,operation_id,seed_hash,expires_at,environment_id,environment_public_key,sealed_response,credential_id,installed_at)
    VALUES(${allocationId},${operationId},'seed',clock_timestamp(),${environmentId},'vm-public-key','sealed',${credentialId},clock_timestamp())`;
  yield* sql`INSERT INTO relay_thread_vm_hosts(host_id,max_running_vms) VALUES('host',3)`;
  yield* sql`INSERT INTO relay_thread_vm_capacity(operation_id,allocation_id,host_id,kind,state,compute_ref) VALUES(${operationId},${allocationId},'host','create','started','sandbox')`;
});

export const readyVmGuest = (sql: PgClient) =>
  Effect.gen(function* () {
    yield* sql`UPDATE relay_thread_placements SET environment_id=${environmentId},generation=2,operation_id=NULL WHERE thread_id=${threadId}`;
    yield* sql`INSERT INTO relay_thread_vm_setups(allocation_id,canonical_key,branch,revision,phase,environment_id,receipt_sha256)
      VALUES(${allocationId},'github.com/test/repo','main',${"a".repeat(40)},'ready',${environmentId},${"b".repeat(64)})`;
  });

export const freezeVmGuestMove = (sql: PgClient) =>
  Effect.gen(function* () {
    yield* sql`UPDATE relay_thread_moves SET phase='frozen',source_cursor=${readyInput.sourceCursor},manifest_sha256=${readyInput.manifestSha256} WHERE operation_id=${operationId}`;
    const artifactId = yield* (yield* Crypto.Crypto).randomUUIDv4;
    yield* sql`INSERT INTO relay_thread_artifacts
      (artifact_id,thread_id,operation_id,kind,storage_key,sha256,size_bytes,state)
      VALUES(${artifactId},${threadId},${operationId},'manifest',${`thread-artifacts/v1/${artifactId}`},${readyInput.manifestSha256},0,'complete')`;
    yield* sql`INSERT INTO relay_thread_artifact_pins(artifact_id,operation_id)
      VALUES(${artifactId},${operationId}),(${artifactId},${`move-recovery:${operationId}`})`;
    yield* sql`INSERT INTO relay_thread_move_artifacts(operation_id,manifest_artifact_id) VALUES(${operationId},${artifactId})`;
    yield* sql`INSERT INTO relay_thread_move_checkpoints(operation_id,thread_id,manifest_artifact_id,artifact_count)
      VALUES(${operationId},${threadId},${artifactId},1)`;
  });

export const provideVmGuest =
  (db: RelayDb["Service"]) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>, user = userId, environment = principal) =>
    effect.pipe(
      Effect.provideService(RelayDb, db),
      Effect.provideService(RelayClientPrincipal, { userId: user, token: "test" }),
      Effect.provideService(RelayEnvironmentPrincipal, environment),
      Effect.provideService(ThreadVmRuntimeConfiguration, {
        settings: {
          compute: {
            apiUrl: "https://compute.test",
            sandboxUrl: "https://sandbox.test",
            apiKey: Redacted.make("test"),
            templateId: "template:build",
            hostAddresses: [],
            timeoutMs: 600000,
          },
          templateBuildId: "build",
          hostId: "host",
          maxRunningVms: 3,
          publicRelayUrl: "https://relay.test",
          autoPauseEnabled: false,
          autoDeleteEnabled: false,
        },
      }),
      Effect.provideService(RelaySecretBox, { seal: Effect.succeed, open: Effect.succeed }),
      Effect.provideService(ThreadArtifactObjectStorage, {
        put: () => Effect.die("unexpected artifact upload"),
        verify: () => Effect.die("unexpected artifact verification"),
        read: () => Effect.die("unexpected artifact read"),
        remove: () => Effect.die("unexpected artifact removal"),
      }),
    );
