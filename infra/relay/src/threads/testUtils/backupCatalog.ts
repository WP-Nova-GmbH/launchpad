import * as NodeCrypto from "node:crypto";
import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { CommandId, ThreadId } from "@t3tools/contracts";
import { makeThreadVmBackupSourceStore } from "../ThreadVmBackupSourceStore.ts";
import { makeThreadNativeCheckpointStore } from "../ThreadNativeCheckpointStore.ts";
import { makeThreadVmActivityStore } from "../ThreadVmActivityStore.ts";
import { finalSaveCatalogFixture } from "./finalSaveCatalog.ts";
import { laterAttachmentCheckpoint } from "./attachmentCheckpointCatalog.ts";

type CatalogFixture = Effect.Success<ReturnType<typeof finalSaveCatalogFixture>>;

const intervalElapsed = (f: CatalogFixture) => (operationId: string) =>
  f.sql`UPDATE relay_thread_vm_backups SET verified_at=clock_timestamp()-interval '1 hour'
    WHERE operation_id=${operationId}`;
const stageQueuePause = (f: CatalogFixture) =>
  Effect.gen(function* () {
    const commandId = CommandId.make(NodeCrypto.randomUUID());
    yield* f.journal.stage({
      threadId: f.threadId,
      actor: { userId: f.input.actorUserId, displayName: "Test", imageUrl: null },
      command: {
        type: "thread.queue.pause",
        commandId,
        threadId: ThreadId.make(f.threadId),
        createdAt: "2026-10-28T10:00:00Z",
      },
    });
    return commandId;
  });
const checkpointPhase = (f: CatalogFixture) =>
  Effect.fnUntraced(function* (id: string) {
    const [row] = yield* f.sql<{
      phase: string;
    }>`SELECT phase FROM relay_thread_native_checkpoint_operations WHERE operation_id=${id}`;
    return row?.phase;
  });

export const backupCatalogFixture = Effect.fnUntraced(function* () {
  const f = yield* finalSaveCatalogFixture();
  const source = makeThreadVmBackupSourceStore(f.sql, f.objects),
    natives = makeThreadNativeCheckpointStore(f.sql, f.objects),
    activity = makeThreadVmActivityStore(f.sql);
  let offset = 0;
  const work = activity.recordWork(f.input.allocationId);
  const enqueue = Effect.gen(function* () {
    yield* f.sql`UPDATE relay_thread_vm_activity SET activity='idle',observed_at=clock_timestamp(),
      idle_since=COALESCE(idle_since,clock_timestamp()) WHERE allocation_id=${f.input.allocationId}`;
    const operationId = (yield* f.backup.enqueueDue(f.hostId))!;
    expect(operationId).toBeTypeOf("string");
    return operationId;
  });
  const freeze = Effect.fnUntraced(function* (operationId: string) {
    const point = yield* laterAttachmentCheckpoint(f, ++offset, operationId);
    yield* f.upload(point.attachments);
    yield* f.attachmentStore.publish({
      threadId: f.threadId,
      operationId: point.attachments.header.operationId,
      manifestArtifactId: point.attachments.artifactId,
      nativeCheckpointOperationId: point.native.header.operationId,
    });
    const input = {
      ...f.owner,
      operationId,
      nativeCheckpointOperationId: point.native.header.operationId,
      bootId: NodeCrypto.randomUUID(),
      sealEpoch: 1,
    };
    yield* source.sourceFrozen(input);
    return { ...input, sourceSequence: point.sourceSequence };
  });
  const complete = Effect.fnUntraced(function* (operationId: string) {
    const claim = (yield* f.backup.claim(f.hostId))!;
    expect(claim.operationId).toBe(operationId);
    expect(yield* f.backup.beginCapture(claim)).toBe(true);
    expect(
      yield* f.backup.recordCapture(claim, {
        snapshotId: `snapshot-${operationId}`,
        sourceTemplateId: `snapshot-${operationId}`,
        sourceBuildId: NodeCrypto.randomUUID(),
      }),
    ).toBe(true);
    return (yield* f.backup.get(operationId))!;
  });
  const backUp = Effect.fnUntraced(function* (operationId: string) {
    yield* freeze(operationId);
    yield* complete(operationId);
    yield* source.confirmActivation({ ...f.owner, operationId });
  });
  return {
    ...f,
    finalFreeze: f.freeze,
    source,
    natives,
    activity,
    work,
    enqueue,
    freeze,
    complete,
    backUp,
    intervalElapsed: intervalElapsed(f),
    queue: stageQueuePause(f),
    pinPhase: checkpointPhase(f),
  };
});
