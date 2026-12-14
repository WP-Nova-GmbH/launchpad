import { ProviderInstanceId } from "@t3tools/contracts";
import { ClaudeSessionManifest, NativeThreadId } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

export const ThreadTransferNativeCursor = Schema.Struct({
  threadId: Schema.NonEmptyString,
  resumePolicy: Schema.Literal("require-existing"),
  portableStateId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
});
export const ThreadTransferCodexRuntime = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  ...ThreadTransferNativeCursor.fields,
});
export type ThreadTransferCodexRuntime = typeof ThreadTransferCodexRuntime.Type;
export const ThreadTransferClaudeRuntime = Schema.Struct({
  driver: Schema.Literal("claudeAgent"),
  providerInstanceId: ProviderInstanceId,
  resume: NativeThreadId,
  cwd: Schema.NonEmptyString,
  ...ClaudeSessionManifest.fields.resume.fields,
});
export type ThreadTransferClaudeRuntime = typeof ThreadTransferClaudeRuntime.Type;
export const ThreadTransferNativeRuntime = Schema.Union([
  ThreadTransferClaudeRuntime,
  ThreadTransferCodexRuntime,
]);
export type ThreadTransferNativeRuntime = typeof ThreadTransferNativeRuntime.Type;

export const isClaudeTransferRuntime = (
  native: ThreadTransferNativeRuntime,
): native is ThreadTransferClaudeRuntime => "driver" in native;

const ClaudeTransferCursor = Schema.Struct({
  threadId: Schema.NonEmptyString,
  resume: NativeThreadId,
  ...ClaudeSessionManifest.fields.resume.fields,
});
const encodeCodexCursor = Schema.encodeEffect(Schema.fromJsonString(ThreadTransferNativeCursor));
const encodeClaudeCursor = Schema.encodeEffect(Schema.fromJsonString(ClaudeTransferCursor));
const ClaudeTransferPayload = Schema.Struct({ cwd: Schema.NonEmptyString });
const encodeClaudePayload = Schema.encodeEffect(Schema.fromJsonString(ClaudeTransferPayload));

export const encodeThreadTransferRuntimeRow = Effect.fn("encodeThreadTransferRuntimeRow")(
  function* (threadId: string, native: ThreadTransferNativeRuntime) {
    if (!isClaudeTransferRuntime(native))
      return {
        provider: "codex",
        cursor: yield* encodeCodexCursor(native),
        payload: null,
      };
    return {
      provider: "claudeAgent",
      cursor: yield* encodeClaudeCursor({ ...native, threadId }),
      payload: yield* encodeClaudePayload({ cwd: native.cwd }),
    };
  },
);

const decodeNative = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.NullOr(ThreadTransferNativeRuntime)),
);
const IdleStopTelemetry = {
  activeTurnId: Schema.Null,
  lastRuntimeEvent: Schema.Literal("provider.stopAll"),
  lastRuntimeEventAt: Schema.DateTimeUtcFromString,
};
const decodeStoppedPayload = Schema.decodeUnknownEffect(
  Schema.NullOr(Schema.fromJsonString(Schema.NullOr(Schema.Struct(IdleStopTelemetry)))),
  { onExcessProperty: "error" },
);
const decodeClaudeStoppedPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([
      ClaudeTransferPayload,
      Schema.Struct({ ...ClaudeTransferPayload.fields, ...IdleStopTelemetry }),
    ]),
  ),
  { onExcessProperty: "error" },
);
const decodeCursor = Schema.decodeUnknownEffect(Schema.fromJsonString(ThreadTransferNativeCursor));
const decodeClaudeCursor = Schema.decodeUnknownEffect(Schema.fromJsonString(ClaudeTransferCursor));
export class ThreadTransferRuntimeError extends Schema.TaggedError<ThreadTransferRuntimeError>()(
  "ThreadTransferRuntimeError",
  {},
) {
  override get message() {
    return "The installed native runtime no longer matches the transferred conversation.";
  }
}

type InstalledRuntime = {
  readonly provider: string;
  readonly instanceId: string;
  readonly adapter: string;
  readonly status: string;
  readonly mode: string;
  readonly cursor: string | null;
  readonly payload: string | null;
};

const matchesInstalledRuntime = Effect.fnUntraced(function* (
  native: ThreadTransferNativeRuntime,
  runtime: InstalledRuntime & { readonly cursor: string },
  threadId: string,
) {
  if (!isClaudeTransferRuntime(native)) {
    // Imported runtimes start empty; graceful shutdown adds only idle stopAll telemetry.
    yield* decodeStoppedPayload(runtime.payload);
    const cursor = yield* decodeCursor(runtime.cursor);
    return cursor.threadId === native.threadId && cursor.portableStateId === native.portableStateId;
  }
  if (runtime.payload === null) return false;
  const payload = yield* decodeClaudeStoppedPayload(runtime.payload);
  const cursor = yield* decodeClaudeCursor(runtime.cursor);
  return (
    payload.cwd === native.cwd && cursor.threadId === threadId && cursor.resume === native.resume
  );
});

/** Check inside the ownership transaction too: a ready receipt must not activate
 * a different native cursor than the one the setup worker actually verified.
 */
export const assertThreadTransferRuntime = Effect.fn("assertThreadTransferRuntime")(
  function* (sql: SqlClient.SqlClient, operationId: string) {
    const [baseline] = yield* sql<{ threadId: string; native: string | null; mode: string }>`
      SELECT b.thread_id AS "threadId", b.native_runtime_json AS native, t.runtime_mode AS mode
      FROM thread_transfer_baselines b JOIN projection_threads t USING(thread_id)
      WHERE b.operation_id = ${operationId}`;
    if (!baseline || baseline.native === null) return yield* new ThreadTransferRuntimeError();
    const native = yield* decodeNative(baseline.native);
    const [runtime] = yield* sql<InstalledRuntime>`
      SELECT provider_name AS provider, provider_instance_id AS "instanceId", adapter_key AS adapter,
        status, runtime_mode AS mode, resume_cursor_json AS cursor, runtime_payload_json AS payload
      FROM provider_session_runtime WHERE thread_id = ${baseline.threadId}`;
    if (!native) {
      if (runtime) return yield* new ThreadTransferRuntimeError();
      return;
    }
    const provider = isClaudeTransferRuntime(native) ? "claudeAgent" : "codex";
    if (
      !runtime ||
      runtime.provider !== provider ||
      runtime.adapter !== provider ||
      runtime.instanceId !== native.providerInstanceId ||
      runtime.status !== "stopped" ||
      runtime.mode !== baseline.mode ||
      runtime.cursor === null ||
      !(yield* matchesInstalledRuntime(
        native,
        { ...runtime, cursor: runtime.cursor },
        baseline.threadId,
      ))
    )
      return yield* new ThreadTransferRuntimeError();
  },
  Effect.mapError(() => new ThreadTransferRuntimeError()),
);
