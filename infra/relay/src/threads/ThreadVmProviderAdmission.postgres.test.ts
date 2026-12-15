import type { PgClient } from "@effect/sql-pg/PgClient";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import {
  RelayThreadVmRestoreImportReceipt,
  RelayThreadVmSetupReceipt,
} from "@t3tools/contracts/relay";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RelayDb } from "../db.ts";
import { confirmInitialVmActivation } from "../http/ThreadEnvironmentApi.ts";
import { getPortableThreadMove, readyPortableThreadMove } from "../http/ThreadMovesApi.ts";
import { confirmThreadVmRestoreActivation } from "../http/ThreadVmRestoreRecoveryApi.ts";
import {
  allocationId,
  environmentId,
  freezeVmGuestMove,
  identity,
  operationId,
  owner,
  principal,
  provideVmGuest,
  readyInput,
  readyVmGuest,
  repositoryId,
  seedVmGuest,
  threadId,
} from "../http/ThreadVmGuest.test-fixture.ts";
import {
  databaseUrl,
  organizationId,
  userId,
  withDatabase,
} from "../tenancy/CodexVmConnections.test-fixture.ts";
import { threadVmProviderInstance } from "./ThreadVmProviderAdmission.ts";

const claude = { instanceId: "claudeAgent", model: "claude-opus-5-5" };
const codex = { instanceId: "codex", model: "gpt-5.5" };
const sha = "a".repeat(64);
const encodeSetupReceipt = Schema.encodeEffect(Schema.fromJsonString(RelayThreadVmSetupReceipt));
const encodeImportReceipt = Schema.encodeEffect(
  Schema.fromJsonString(RelayThreadVmRestoreImportReceipt),
);

const withGuest = <A, E, R>(use: (db: RelayDb["Service"]) => Effect.Effect<A, E, R>) =>
  withDatabase((request) =>
    request(() =>
      Effect.gen(function* () {
        const db = yield* PgDrizzle.makeWithDefaults();
        yield* seedVmGuest(db.$client);
        return yield* use(db);
      }),
    ),
  );

const historyEvent = (
  sql: PgClient,
  cursor: number,
  type: string,
  payload: Record<string, unknown> = {},
) =>
  sql`INSERT INTO relay_thread_history(thread_id,cursor,environment_id,source_sequence,event_json)
    VALUES(${threadId},${cursor},${environmentId},${cursor},${sql.json({ type, payload })})`;

const seedSelection = (sql: PgClient, modelSelection: object) =>
  sql`UPDATE relay_thread_vm_setups SET initial_state=${JSON.stringify({
    title: "Thread",
    modelSelection,
    createdAt: "2026-12-07T12:00:00.000Z",
  })} WHERE allocation_id=${allocationId}`;

const setGateway = (sql: PgClient, status: "absent" | "disconnected" | "connected" | "failing") =>
  Effect.gen(function* () {
    yield* sql`DELETE FROM relay_claude_vm_gateways WHERE organization_id=${organizationId}`;
    if (status === "absent") return;
    const configured = status !== "disconnected";
    yield* sql`INSERT INTO relay_claude_vm_gateways(organization_id,epoch,status,error_code,base_url,token_sealed,token_hint,updated_at)
      VALUES(${organizationId},1,${status},${status === "failing" ? "unreachable" : null},
        ${configured ? "https://gateway.example.com" : null},${configured ? "sealed" : null},
        ${configured ? "oken" : null},'now')`;
  });

const strandCodex = (sql: PgClient, generation: number) =>
  sql`INSERT INTO relay_thread_vm_codex_auth(allocation_id,environment_id,generation,thread_id,organization_id,mode,connection_id)
    VALUES(${allocationId},${environmentId},${generation},${threadId},${organizationId},'organization','gone')`;

const initialGate = Effect.fnUntraced(function* (db: RelayDb["Service"], selection: object) {
  const sql = db.$client;
  const firstPrincipal = { ...principal, threadVm: { ...principal.threadVm, generation: 1 } };
  const receipt = {
    version: 1 as const,
    operationId,
    environmentId,
    projectId: ProjectId.make(`vm:${threadId}`),
    scope: firstPrincipal.threadVm,
    workspaceRoot: "/workspace/project",
    revision: "a".repeat(40),
    sequence: 1,
    execution: "frozen" as const,
  };
  const encoded = yield* encodeSetupReceipt(receipt);
  const digest = yield* (yield* Crypto.Crypto).digest("SHA-256", new TextEncoder().encode(encoded));
  const hash = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  yield* sql`UPDATE relay_thread_vm_bindings SET generation=1 WHERE allocation_id=${allocationId}`;
  yield* sql`UPDATE relay_thread_vm_provisions SET generation=1 WHERE allocation_id=${allocationId}`;
  yield* sql`UPDATE relay_thread_placements SET environment_id=${environmentId},generation=1,operation_id=NULL,project_id=${receipt.projectId} WHERE thread_id=${threadId}`;
  yield* sql`INSERT INTO relay_thread_vm_setups(allocation_id,canonical_key,branch,revision,phase,environment_id,receipt_sha256)
    VALUES(${allocationId},'github.com/test/repo','main',${receipt.revision},'ready',${environmentId},${hash})`;
  yield* historyEvent(sql, 1, "thread.created", { modelSelection: selection });
  return {
    generation: 1,
    pass: provideVmGuest(db)(
      confirmInitialVmActivation({ ...owner, receipt }),
      userId,
      firstPrincipal,
    ).pipe(Effect.asVoid),
  };
});

const moveGate = Effect.fnUntraced(function* (db: RelayDb["Service"], selection: object) {
  const sql = db.$client;
  yield* freezeVmGuestMove(sql);
  yield* historyEvent(sql, 1, "thread.created", { modelSelection: selection });
  return {
    generation: 2,
    pass: provideVmGuest(db)(readyPortableThreadMove(readyInput)).pipe(
      Effect.andThen(
        sql`UPDATE relay_thread_moves SET phase='frozen' WHERE operation_id=${operationId}`,
      ),
      Effect.asVoid,
    ),
  };
});

const resetGate = Effect.fnUntraced(function* (db: RelayDb["Service"], selection: object) {
  const sql = db.$client;
  yield* readyVmGuest(sql);
  yield* seedSelection(sql, selection);
  const receipt = {
    version: 1 as const,
    operationId,
    environmentId,
    scope: principal.threadVm,
    projectId: ProjectId.make(`vm:${threadId}`),
    workspaceRoot: "/workspace/project",
    checkoutPath: "/workspace/project",
    branch: "main",
    revision: "a".repeat(40),
    manifestSha256: sha,
    sourceEnvironmentId: EnvironmentId.make("local"),
    sourceSequence: 0,
    nativeManifestArtifactId: "7bf40eb2-47e6-40f1-bca2-aae3f988dc23",
    attachmentManifestArtifactId: "7bf40eb2-47e6-40f1-bca2-aae3f988dc24",
    repositoryBundleSha256: sha,
    sequence: 1,
    execution: "frozen" as const,
  };
  const upload = {
    operationId: "repository-upload",
    threadId,
    sourceEnvironmentId: "local",
    generation: 1,
    branch: "main",
    revision: receipt.revision,
    objectFormat: "sha1",
    bundle: { sha256: sha, sizeBytes: 0, chunks: [] },
  };
  yield* sql`INSERT INTO relay_repository_aliases(canonical_key,repository_id,organization_id,created_at) VALUES('github.com/test/repo',${repositoryId},${organizationId},'now')`;
  yield* sql`INSERT INTO relay_thread_artifacts(artifact_id,thread_id,operation_id,kind,storage_key,sha256,size_bytes,state)
    VALUES('native-manifest',${threadId},'native-point','manifest','manifest-key',${sha},1,'pending')`;
  yield* sql`INSERT INTO relay_thread_native_checkpoints(operation_id,thread_id,turn_id,source_environment_id,generation,source_sequence,native_thread_id,native_manifest_sha256,archive_sha256,manifest_artifact_id,manifest_sha256,artifact_count)
    VALUES('native-point',${threadId},'turn','local',1,0,'native-thread',${sha},${sha},'native-manifest',${sha},1)`;
  yield* sql`INSERT INTO relay_thread_vm_backups(operation_id,allocation_id,generation,compute_ref,snapshot_name,phase)
    VALUES('backup-point',${allocationId},1,'sandbox','snapshot','verified')`;
  yield* sql`INSERT INTO relay_thread_vm_final_saves(operation_id,thread_id,allocation_id,actor_user_id,environment_id,generation,host_id,compute_ref,original_state,reason,activity_revision,idle_since,source_sequence,native_checkpoint_operation_id,backup_operation_id,phase,frozen_at,completed_at)
    VALUES('saved-point',${threadId},${allocationId},${userId},'local',1,'host','sandbox','running','idle',1,clock_timestamp(),0,'native-point','backup-point','completed',clock_timestamp(),clock_timestamp())`;
  yield* sql`INSERT INTO relay_thread_vm_saved_disks(operation_id,thread_id,backup_operation_id,generation,host_id,phase)
    VALUES('saved-point',${threadId},'backup-point',1,'host','available')`;
  yield* sql`INSERT INTO relay_thread_vm_resets(operation_id,thread_id,allocation_id,actor_user_id,expected_generation,saved_disk_operation_id,native_checkpoint_operation_id,source_environment_id,source_sequence,host_id,template_id,canonical_key,branch,revision,repository_upload,import_receipt,phase)
    VALUES(${operationId},${threadId},${allocationId},${userId},1,'saved-point','native-point','local',0,'host','template:build','github.com/test/repo','main',${receipt.revision},${sql.json(upload)},${yield* encodeImportReceipt(receipt)}::jsonb,'completed')`;
  return {
    generation: 2,
    pass: provideVmGuest(db)(confirmThreadVmRestoreActivation(owner, receipt)).pipe(Effect.asVoid),
  };
});

const gates = [
  ["initial activation", initialGate],
  ["move ready", moveGate],
  ["reset activation", resetGate],
] as const;

const refusal = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.flip(effect);

describe.skipIf(!databaseUrl)("VM provider admission (PostgreSQL)", () => {
  it.effect("tells the VM which provider a move into it carries", () =>
    withGuest((db) =>
      Effect.gen(function* () {
        const sql = db.$client;
        yield* freezeVmGuestMove(sql);
        const read = provideVmGuest(db)(getPortableThreadMove({ ...owner, operationId }));
        expect((yield* read).providerInstanceId).toBeUndefined();
        yield* sql`UPDATE relay_thread_moves SET destination_project_id=${`vm:${threadId}`} WHERE operation_id=${operationId}`;
        expect((yield* read).providerInstanceId).toBe("codex");
        yield* historyEvent(sql, 1, "thread.created", { modelSelection: claude });
        expect((yield* read).providerInstanceId).toBe("claudeAgent");
        yield* historyEvent(sql, 2, "thread.meta-updated", {
          modelSelection: { instanceId: "claude_work", model: "claude-opus-5-5" },
        });
        expect((yield* read).providerInstanceId).toBeUndefined();
      }),
    ),
  );

  it.effect("names the provider from the latest history selection, then the seed, then Codex", () =>
    withGuest((db) =>
      Effect.gen(function* () {
        const sql = db.$client;
        const provider = threadVmProviderInstance(sql, threadId);
        expect(yield* provider).toBe("codex");
        yield* readyVmGuest(sql);
        expect(yield* provider).toBe("codex");
        yield* seedSelection(sql, claude);
        expect(yield* provider).toBe("claudeAgent");
        yield* historyEvent(sql, 1, "thread.created", { modelSelection: codex });
        expect(yield* provider).toBe("codex");
        yield* historyEvent(sql, 2, "thread.meta-updated", { modelSelection: claude });
        yield* historyEvent(sql, 3, "thread.meta-updated", { title: "Renamed" });
        yield* historyEvent(sql, 4, "thread.turn-start-requested", { modelSelection: codex });
        expect(yield* provider).toBe("claudeAgent");
        yield* historyEvent(sql, 5, "thread.meta-updated", {
          modelSelection: { provider: "codex", model: "gpt-5.5" },
        });
        expect(yield* provider).toBe("codex");
      }),
    ),
  );

  for (const [name, gate] of gates)
    it.effect(`admits a Claude thread at ${name} only while the gateway is not disconnected`, () =>
      withGuest((db) =>
        Effect.gen(function* () {
          const sql = db.$client;
          const { pass, generation } = yield* gate(db, claude);
          for (const status of ["absent", "disconnected"] as const) {
            yield* setGateway(sql, status);
            expect(yield* refusal(pass)).toMatchObject({
              _tag: "ClaudeVmGatewayError",
              reason: "not_connected",
            });
          }
          yield* setGateway(sql, "connected");
          yield* pass;
          yield* setGateway(sql, "failing");
          yield* pass;
          yield* strandCodex(sql, generation);
          yield* pass;
        }),
      ),
    );

  for (const [name, gate] of gates)
    it.effect(`refuses a provider that cannot run in a VM at ${name} as unsupported`, () =>
      withGuest((db) =>
        Effect.gen(function* () {
          const { pass } = yield* gate(db, { instanceId: "cursor", model: "composer-2" });
          expect(yield* refusal(pass)).toMatchObject({
            _tag: "RelayTenancyConflictError",
            reason: "thread_vm_provider_unsupported",
          });
        }),
      ),
    );

  for (const [name, gate] of gates)
    it.effect(`keeps Codex admission at ${name} independent of the Claude gateway`, () =>
      withGuest((db) =>
        Effect.gen(function* () {
          const sql = db.$client;
          const { pass, generation } = yield* gate(db, codex);
          yield* setGateway(sql, "disconnected");
          yield* pass;
          yield* strandCodex(sql, generation);
          expect(yield* refusal(pass)).toMatchObject({ _tag: "CodexVmConnectionError" });
        }),
      ),
    );

  it.effect("takes the Codex path for a thread with no model selection anywhere", () =>
    withGuest((db) =>
      Effect.gen(function* () {
        const sql = db.$client;
        yield* freezeVmGuestMove(sql);
        const pass = provideVmGuest(db)(readyPortableThreadMove(readyInput));
        yield* setGateway(sql, "absent");
        yield* strandCodex(sql, identity.generation);
        expect(yield* refusal(pass)).toMatchObject({ _tag: "CodexVmConnectionError" });
        yield* sql`DELETE FROM relay_thread_vm_codex_auth WHERE allocation_id=${allocationId}`;
        expect((yield* pass).phase).toBe("ready");
      }),
    ),
  );
});
