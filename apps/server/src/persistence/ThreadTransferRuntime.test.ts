import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { SqlitePersistenceMemory } from "./Layers/Sqlite.ts";
import { makeThreadExecutionFence } from "./ThreadExecutionFence.ts";
import {
  assertThreadTransferRuntime,
  encodeThreadTransferRuntimeRow,
  ThreadTransferNativeRuntime,
  ThreadTransferRuntimeError,
} from "./ThreadTransferRuntime.ts";

const encode = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const at = "2026-10-26T10:00:00.000Z";
const cursor = {
  threadId: "00000000-0000-4000-8000-000000000001",
  resumePolicy: "require-existing",
  portableStateId: "a".repeat(64),
};
const shutdownPayload = {
  activeTurnId: null,
  lastRuntimeEvent: "provider.stopAll",
  lastRuntimeEventAt: at,
};
let serial = 0;
type RuntimeRow = {
  readonly provider: string;
  readonly native: unknown;
  readonly cursor: unknown;
  readonly payload: unknown;
};
const codexRow: RuntimeRow = {
  provider: "codex",
  native: { ...cursor, providerInstanceId: "codex" },
  cursor,
  payload: null,
};
const fixtureFor = Effect.fnUntraced(function* (row: RuntimeRow) {
  const sql = yield* SqlClient.SqlClient;
  const threadId = `thread-${++serial}`,
    projectId = `project-${serial}`,
    operationId = `move-${serial}`;
  yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES (${projectId}, 'Test', '/workspace', '[]', ${at}, ${at})`;
  yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, branch, created_at, updated_at)
    VALUES (${threadId}, ${projectId}, 'Test', '{"instanceId":"codex","model":"gpt-5"}', 'full-access', 'default', 'main', ${at}, ${at})`;
  yield* makeThreadExecutionFence(sql).prepare({
    threadId,
    projectId,
    operationId,
    generation: 2,
    environmentId: "destination",
    relayUrl: "https://relay.example",
  });
  yield* sql`INSERT INTO thread_transfer_baselines (operation_id, thread_id, generation, manifest_sha256, history_sha256, receipts_sha256,
    source_environment_id, source_sequence, destination_sequence, native_runtime_json)
    VALUES (${operationId}, ${threadId}, 2, ${"b".repeat(64)}, ${"c".repeat(64)}, ${"d".repeat(64)}, 'source', 1, 1,
      ${encode(row.native)})`;
  const installedCursor = typeof row.cursor === "function" ? row.cursor(threadId) : row.cursor;
  yield* sql`INSERT INTO provider_session_runtime (thread_id, provider_name, provider_instance_id, adapter_key, runtime_mode, status, last_seen_at, resume_cursor_json, runtime_payload_json)
    VALUES (${threadId}, ${row.provider}, ${row.provider}, ${row.provider}, 'full-access', 'stopped', ${at},
      ${encode(installedCursor)}, ${row.payload === null ? null : encode(row.payload)})`;
  return { sql, threadId, check: assertThreadTransferRuntime(sql, operationId) };
});
const fixture = fixtureFor(codexRow);

it.layer(SqlitePersistenceMemory)("transferred native runtime validation", (it) => {
  it.effect("accepts absent payloads and harmless graceful shutdown metadata", () =>
    Effect.gen(function* () {
      const { sql, threadId, check } = yield* fixture;
      yield* check;
      yield* sql`UPDATE provider_session_runtime SET runtime_payload_json = 'null' WHERE thread_id = ${threadId}`;
      yield* check;
      yield* sql`UPDATE provider_session_runtime SET runtime_payload_json = ${encode(shutdownPayload)} WHERE thread_id = ${threadId}`;
      yield* check;
    }),
  );
  for (const { name, payload } of [
    { name: "active turn", payload: { ...shutdownPayload, activeTurnId: "active-turn" } },
    {
      name: "continuation state",
      payload: { ...shutdownPayload, continueAfterServerUpdate: "active-turn" },
    },
    {
      name: "cleared continuation state",
      payload: { ...shutdownPayload, continueAfterServerUpdate: null },
    },
    { name: "extra provider state", payload: { ...shutdownPayload, cwd: "/workspace" } },
    {
      name: "another runtime event",
      payload: { ...shutdownPayload, lastRuntimeEvent: "provider.session.start" },
    },
    {
      name: "invalid shutdown timestamp",
      payload: { ...shutdownPayload, lastRuntimeEventAt: "not-a-date" },
    },
  ]) {
    it.effect(`rejects shutdown payloads with ${name}`, () =>
      Effect.gen(function* () {
        const { sql, threadId, check } = yield* fixture;
        yield* sql`UPDATE provider_session_runtime SET runtime_payload_json = ${encode(payload)} WHERE thread_id = ${threadId}`;
        expect(yield* Effect.flip(check)).toBeInstanceOf(ThreadTransferRuntimeError);
      }),
    );
  }
  it.effect("rejects a mismatched native cursor even with harmless shutdown metadata", () =>
    Effect.gen(function* () {
      const { sql, threadId, check } = yield* fixture;
      yield* sql`UPDATE provider_session_runtime SET runtime_payload_json = ${encode(shutdownPayload)},
        resume_cursor_json = ${encode({ ...cursor, portableStateId: "e".repeat(64) })} WHERE thread_id = ${threadId}`;
      expect(yield* Effect.flip(check)).toBeInstanceOf(ThreadTransferRuntimeError);
    }),
  );
});

const sessionId = "11111111-1111-4111-8111-111111111111";
const claudeNative = {
  driver: "claudeAgent",
  providerInstanceId: "claudeAgent",
  resume: sessionId,
  cwd: "/workspace/project",
  turnCount: 2,
};
const claudeRow: RuntimeRow = {
  provider: "claudeAgent",
  native: claudeNative,
  cursor: (threadId: string) => ({ threadId, resume: sessionId, turnCount: 2 }),
  payload: { cwd: "/workspace/project" },
};
const encodeNative = Schema.encodeSync(Schema.fromJsonString(ThreadTransferNativeRuntime));
const decodeNative = Schema.decodeUnknownSync(Schema.fromJsonString(ThreadTransferNativeRuntime));

it("keeps the stored Codex runtime encoding byte for byte", () => {
  const stored =
    '{"providerInstanceId":"codex","threadId":"00000000-0000-4000-8000-000000000001","resumePolicy":"require-existing","portableStateId":"' +
    "a".repeat(64) +
    '"}';
  const decoded = decodeNative(stored);
  expect("driver" in decoded).toBe(false);
  expect(encodeNative(decoded)).toBe(stored);
});

it("encodes the Claude runtime deterministically", () => {
  const encoded = encodeNative(decodeNative(encode(claudeNative)));
  expect(encoded).toBe(
    `{"driver":"claudeAgent","providerInstanceId":"claudeAgent","resume":"${sessionId}","cwd":"/workspace/project","turnCount":2}`,
  );
  expect(encodeNative(decodeNative(encoded))).toBe(encoded);
});

it.effect("writes provider runtime rows per driver", () =>
  Effect.gen(function* () {
    expect(
      yield* encodeThreadTransferRuntimeRow("thread-1", decodeNative(encode(codexRow.native))),
    ).toEqual({ provider: "codex", cursor: encode(cursor), payload: null });
    expect(
      yield* encodeThreadTransferRuntimeRow("thread-1", decodeNative(encode(claudeNative))),
    ).toEqual({
      provider: "claudeAgent",
      cursor: `{"threadId":"thread-1","resume":"${sessionId}","turnCount":2}`,
      payload: '{"cwd":"/workspace/project"}',
    });
  }),
);

it.layer(SqlitePersistenceMemory)("transferred Claude runtime validation", (it) => {
  it.effect("accepts the installed cwd with or without graceful shutdown metadata", () =>
    Effect.gen(function* () {
      const { sql, threadId, check } = yield* fixtureFor(claudeRow);
      yield* check;
      yield* sql`UPDATE provider_session_runtime SET runtime_payload_json = ${encode({ cwd: "/workspace/project", ...shutdownPayload })} WHERE thread_id = ${threadId}`;
      yield* check;
    }),
  );
  const changes: ReadonlyArray<{ readonly name: string; readonly change: Partial<RuntimeRow> }> = [
    { name: "another cwd", change: { payload: { cwd: "/elsewhere" } } },
    { name: "no payload", change: { payload: null } },
    {
      name: "extra provider state",
      change: { payload: { cwd: "/workspace/project", activeTurnId: "turn" } },
    },
    {
      name: "another session",
      change: {
        cursor: (threadId: string) => ({
          threadId,
          resume: "22222222-2222-4222-8222-222222222222",
        }),
      },
    },
    { name: "another thread", change: { cursor: { threadId: "other", resume: sessionId } } },
    { name: "the Codex provider", change: { provider: "codex" } },
  ];
  for (const { name, change } of changes) {
    it.effect(`rejects an installed runtime with ${name}`, () =>
      Effect.gen(function* () {
        const { check } = yield* fixtureFor({ ...claudeRow, ...change });
        expect(yield* Effect.flip(check)).toBeInstanceOf(ThreadTransferRuntimeError);
      }),
    );
  }
});
