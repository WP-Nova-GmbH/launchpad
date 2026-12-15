import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  type PortableThreadCommand,
} from "@t3tools/contracts";
import { RelayClientPrincipal } from "@t3tools/contracts/relay";
import * as PgClient from "@effect/sql-pg/PgClient";
import { describe, expect, layer } from "@effect/vitest";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as NodeCrypto from "node:crypto";
import { RelayDb } from "../db.ts";
import { UserDirectory } from "../tenancy/UserDirectory.ts";
import { makeLocalThreadArtifactObjects } from "../threads/ThreadArtifactLocalObjects.ts";
import { ThreadArtifactObjectStorage } from "../threads/ThreadArtifactObjects.ts";
import { makeThreadJournalStore } from "../threads/ThreadJournalStore.ts";
import {
  loseVmAfterTimeout,
  nativeVmFixture,
  resumeMissingVm,
} from "../threads/testUtils/nativeVmCatalog.ts";
import { makeThreadPlacementStore } from "../threads/ThreadPlacementStore.ts";
import { makeThreadVmCapacityStore } from "../threads/ThreadVmCapacityStore.ts";
import { makeThreadVmMoveDestinationStore } from "../threads/ThreadVmMoveDestinationStore.ts";
import {
  encode,
  nativeCheckpointCatalogTestLayer,
} from "../threads/testUtils/nativeCheckpointCatalog.ts";
import { emptyThreadPromptQueue } from "@t3tools/shared/threadPromptQueue";
import {
  cancelPortableThreadMove,
  getPortableThreadCommandReceipt,
  getPortableThreadMoveCancellation,
  stagePortableThreadCommand,
} from "./ThreadCommandsApi.ts";
import { getPortableThreadPlacement } from "./ThreadHistoryApi.ts";

const at = "2026-11-19T12:00:00.000Z";

const revokeAccessToMove = Effect.fnUntraced(function* (state: "queued" | "admitted") {
  const sql = yield* PgClient.PgClient;
  const operationId = NodeCrypto.randomUUID();
  const threadId = ThreadId.make(NodeCrypto.randomUUID());
  const messageId = MessageId.make(NodeCrypto.randomUUID());
  const ownerUserId = `owner-${threadId}`;
  const organizationId = `org-${threadId}`;
  const repositoryId = `repo-${threadId}`;
  const environmentId = `source-${threadId}`;
  yield* sql`INSERT INTO relay_organizations(organization_id,name,created_at,updated_at)
                VALUES(${organizationId},'Tests',${at},${at})`;
  yield* sql`INSERT INTO relay_repositories(repository_id,organization_id,name,created_at,updated_at)
                VALUES(${repositoryId},${organizationId},'Tests',${at},${at})`;
  yield* sql`INSERT INTO relay_organization_members(organization_id,user_id,role,created_at,updated_at)
                VALUES(${organizationId},${ownerUserId},'member',${at},${at})`;
  yield* sql`INSERT INTO relay_repository_access(organization_id,repository_id,user_id,role,created_at,updated_at)
                VALUES(${organizationId},${repositoryId},${ownerUserId},'developer',${at},${at})`;
  const placements = makeThreadPlacementStore(sql);
  yield* placements.enroll({
    threadId,
    organizationId,
    repositoryId,
    ownerUserId,
    environmentId,
    projectId: "project",
  });
  const input = { threadId, operationId, sourceGeneration: 1 };
  if (state === "admitted") {
    yield* makeThreadVmCapacityStore(sql).configure("cancel-admitted-host", 1);
    yield* makeThreadVmMoveDestinationStore(sql).enqueue({
      ...input,
      actorUserId: ownerUserId,
      sourceEnvironmentId: environmentId,
      expectedGeneration: 1,
      sourceMessageId: messageId,
      supportsSourceReopenAck: true,
      hostId: "cancel-admitted-host",
      templateId: "template",
      cancelBeforeStart: false,
    });
  }
  const queue = {
    ...emptyThreadPromptQueue(),
    entries: [
      {
        kind: "move",
        state: "blocked",
        destination: { kind: "vm" },
        operationId,
        revision: 3,
        messageId,
        acceptedSequence: 1,
        createdAt: at,
        updatedAt: at,
      },
    ],
  };
  yield* sql`INSERT INTO relay_thread_current_queues(thread_id,cursor,queue_json)
                VALUES(${threadId},0,${encode(queue)}::jsonb)`;
  yield* sql`DELETE FROM relay_repository_access
                WHERE repository_id=${repositoryId} AND user_id=${ownerUserId}`;

  return { placements, input, threadId, messageId, ownerUserId };
});

const moveCancellation = Effect.fnUntraced(function* (state: "queued" | "admitted") {
  const { placements, input, threadId, messageId, ownerUserId } = yield* revokeAccessToMove(state);
  const db = yield* PgDrizzle.makeWithDefaults();
  const fs = yield* FileSystem.FileSystem;
  const objects = makeLocalThreadArtifactObjects(
    fs,
    yield* fs.makeTempDirectoryScoped({ prefix: "vm-move-cancel-" }),
  );
  const asUser = <A, E, R>(effect: Effect.Effect<A, E, R>, userId = ownerUserId) =>
    effect.pipe(
      Effect.provideService(RelayClientPrincipal, { userId, token: "test" }),
      Effect.provideService(RelayDb, db),
      Effect.provideService(ThreadArtifactObjectStorage, objects),
      Effect.provideService(UserDirectory, {
        lookup: () => Effect.succeed(new Map()),
      }),
    );
  const command: PortableThreadCommand = {
    type: "thread.move.cancel",
    threadId,
    commandId: CommandId.make(NodeCrypto.randomUUID()),
    messageId,
    expectedRevision: 3,
    createdAt: at,
  };
  return { placements, input, threadId, command, asUser };
});

describe.skipIf(!process.env.LAUNCHPAD_VM_TEST_DATABASE_URL)(
  "private VM command admission and move cleanup",
  () => {
    layer(nativeCheckpointCatalogTestLayer)((it) => {
      for (const state of ["running", "paused"] as const) {
        it.effect(
          `rejects new work after losing a ${state} VM and preserves earlier commands`,
          () =>
            Effect.scoped(
              Effect.gen(function* () {
                const f = yield* nativeVmFixture(state);
                const db = yield* PgDrizzle.makeWithDefaults();
                const threadId = ThreadId.make(f.threadId);
                const submit = (command: PortableThreadCommand) =>
                  stagePortableThreadCommand(threadId, command).pipe(
                    Effect.provideService(RelayClientPrincipal, {
                      userId: f.input.actorUserId,
                      token: "test",
                    }),
                    Effect.provideService(RelayDb, db),
                    Effect.provideService(ThreadArtifactObjectStorage, f.objects),
                    Effect.provideService(UserDirectory, {
                      lookup: () => Effect.succeed(new Map()),
                    }),
                  );
                const prior = submit({
                  type: "thread.queue.pause",
                  commandId: CommandId.make(NodeCrypto.randomUUID()),
                  threadId,
                  createdAt: at,
                });
                const original = yield* prior;
                if (state === "paused") yield* resumeMissingVm(f);
                else yield* loseVmAfterTimeout(f);
                const journal = makeThreadJournalStore(f.sql);
                const before = yield* journal.pending(threadId, 0, 100);
                expect(yield* prior).toEqual(original);
                const send = submit({
                  type: "thread.prompt.enqueue",
                  commandId: CommandId.make(NodeCrypto.randomUUID()),
                  threadId,
                  createdAt: at,
                  message: {
                    messageId: MessageId.make(NodeCrypto.randomUUID()),
                    text: "hello",
                    attachments: [],
                  },
                  runtimeMode: "full-access",
                  interactionMode: "default",
                });
                const move = submit({
                  type: "thread.move.enqueue",
                  commandId: CommandId.make(NodeCrypto.randomUUID()),
                  messageId: MessageId.make(NodeCrypto.randomUUID()),
                  threadId,
                  createdAt: at,
                  destination: {
                    kind: "environment",
                    environmentId: EnvironmentId.make("home"),
                    projectId: ProjectId.make("project"),
                  },
                });
                for (const request of [send, move]) {
                  expect(yield* Effect.flip(request)).toMatchObject({
                    reason: "thread_vm_source_missing",
                  });
                }
                expect(yield* journal.pending(threadId, 0, 100)).toEqual(before);
                expect(
                  yield* f.sql`SELECT 1 FROM relay_thread_vm_resumes WHERE allocation_id=${f.input.allocationId}`,
                ).toEqual([]);
                expect(
                  yield* f.sql`SELECT 1 FROM relay_thread_vm_capacity WHERE allocation_id=${f.input.allocationId} AND state <> 'released'`,
                ).toEqual([]);
              }),
            ),
        );
      }

      it.effect("rejects a saved selection when thread ownership changes", () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          const threadId = ThreadId.make(NodeCrypto.randomUUID());
          const organizationId = `org-${threadId}`;
          const repositoryId = `repo-${threadId}`;
          const actor = { userId: `owner-${threadId}`, displayName: null, imageUrl: null };
          yield* sql`INSERT INTO relay_organizations(organization_id,name,created_at,updated_at)
            VALUES(${organizationId},'Tests',${at},${at})`;
          yield* sql`INSERT INTO relay_repositories(repository_id,organization_id,name,created_at,updated_at)
            VALUES(${repositoryId},${organizationId},'Tests',${at},${at})`;
          yield* makeThreadPlacementStore(sql).enroll({
            threadId,
            organizationId,
            repositoryId,
            ownerUserId: actor.userId,
            environmentId: "source",
            projectId: "project",
          });
          const command = {
            type: "thread.move.enqueue",
            threadId,
            commandId: CommandId.make(NodeCrypto.randomUUID()),
            messageId: MessageId.make(NodeCrypto.randomUUID()),
            createdAt: at,
            destination: {
              kind: "vm",
              environmentFiles: [],
              environmentFileSource: {
                environmentId: EnvironmentId.make("source"),
                checkoutKey: "a".repeat(64),
              },
            },
          } as const;
          const journal = makeThreadJournalStore(sql);
          expect((yield* journal.stage({ threadId, actor, command }))?.receipt).toBeNull();
          yield* sql`UPDATE relay_thread_placements SET environment_id='other', generation=2
            WHERE thread_id=${threadId}`;
          expect(
            yield* journal.next({ threadId, environmentId: "other", generation: 2 }),
          ).toBeNull();
          const rejected = yield* journal.command(threadId, command.commandId);
          expect(rejected?.receipt).toMatchObject({
            status: "rejected",
            detail: expect.stringContaining("changed location after you chose .env files"),
          });
          yield* sql`UPDATE relay_thread_placements SET environment_id='source', generation=3
            WHERE thread_id=${threadId}`;
          const fresh = { ...command, commandId: CommandId.make(NodeCrypto.randomUUID()) };
          expect((yield* journal.stage({ threadId, actor, command: fresh }))?.receipt).toEqual(
            rejected?.receipt,
          );
        }),
      );

      for (const state of ["queued", "admitted"] as const) {
        it.effect(
          `lets only the owner cancel an exact ${state} VM move after repository access is revoked`,
          () =>
            Effect.scoped(
              Effect.gen(function* () {
                const { placements, input, threadId, command, asUser } =
                  yield* moveCancellation(state);
                const ownerCancel = asUser(stagePortableThreadCommand(threadId, command));
                const deny = (error: unknown) =>
                  expect(error).toMatchObject({ reason: "thread_not_found" });
                deny(yield* Effect.flip(asUser(getPortableThreadPlacement(threadId))));
                deny(
                  yield* Effect.flip(
                    asUser(getPortableThreadCommandReceipt(threadId, command.commandId)),
                  ),
                );
                deny(
                  yield* Effect.flip(
                    asUser(
                      stagePortableThreadCommand(threadId, {
                        type: "thread.move.enqueue",
                        threadId,
                        commandId: CommandId.make(NodeCrypto.randomUUID()),
                        messageId: MessageId.make(NodeCrypto.randomUUID()),
                        destination: { kind: "vm" },
                        createdAt: at,
                      }),
                    ),
                  ),
                );
                deny(
                  yield* Effect.flip(
                    asUser(stagePortableThreadCommand(threadId, command), "outsider"),
                  ),
                );
                deny(yield* Effect.flip(asUser(cancelPortableThreadMove(input), "outsider")));
                if (state === "queued") {
                  expect(
                    yield* Effect.flip(
                      asUser(
                        stagePortableThreadCommand(threadId, { ...command, expectedRevision: 2 }),
                      ),
                    ),
                  ).toMatchObject({ reason: "thread_command_conflict" });
                  expect(yield* placements.findMove(input)).toBeNull();
                } else {
                  deny(
                    yield* Effect.flip(
                      asUser(cancelPortableThreadMove({ ...input, sourceGeneration: 2 })),
                    ),
                  );
                  expect(yield* asUser(cancelPortableThreadMove(input))).toMatchObject({
                    phase: "reopening",
                  });
                  expect((yield* placements.findMove(input))?.phase).toBe("aborted");
                }
                const receipt = yield* ownerCancel;
                expect(receipt.receipt?.status).toBe("accepted");
                expect(
                  yield* asUser(getPortableThreadCommandReceipt(threadId, command.commandId)),
                ).toEqual(receipt);
                deny(
                  yield* Effect.flip(
                    asUser(
                      getPortableThreadCommandReceipt(threadId, command.commandId),
                      "outsider",
                    ),
                  ),
                );
                expect(yield* ownerCancel).toEqual(receipt);
                expect(yield* asUser(getPortableThreadMoveCancellation(input))).toMatchObject({
                  operationId: input.operationId,
                  phase: "reopening",
                });
                deny(yield* Effect.flip(asUser(getPortableThreadPlacement(threadId))));
              }),
            ),
        );
      }
    });
  },
);
