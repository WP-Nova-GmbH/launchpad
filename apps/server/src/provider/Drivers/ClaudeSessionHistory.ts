// @effect-diagnostics nodeBuiltinImport:off
import * as NodeOS from "node:os";
import { getSessionMessages } from "@anthropic-ai/claude-agent-sdk";
import { HostProcessIsExecutable } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { spawnAndCollect } from "../providerSnapshot.ts";

export class ClaudeHistoryReadError extends Schema.TaggedError<ClaudeHistoryReadError>()(
  "ClaudeHistoryReadError",
  {},
) {
  override get message() {
    return "Claude could not read the session history.";
  }
}

const encodeArgs = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeMessages = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ uuid: Schema.String }))),
);

export const claudeConfigDir = (environment: NodeJS.ProcessEnv, path: Path.Path) =>
  environment.CLAUDE_CONFIG_DIR ?? path.join(environment.HOME ?? NodeOS.homedir(), ".claude");

const runWorker = Effect.fnUntraced(function* (
  sessionId: string,
  options: object,
  environment: NodeJS.ProcessEnv,
) {
  const path = yield* Path.Path;
  const worker = (yield* HostProcessIsExecutable)
    ? ["__claude-history"]
    : [
        yield* path.fromFileUrl(
          new URL(
            import.meta.url.endsWith(".ts")
              ? "../../claude-history-worker.ts"
              : "./claude-history-worker.mjs",
            import.meta.url,
          ),
        ),
      ];
  const result = yield* spawnAndCollect(
    process.execPath,
    ChildProcess.make(
      process.execPath,
      [...worker, "getSessionMessages", sessionId, encodeArgs(options)],
      { env: { ...environment, ELECTRON_RUN_AS_NODE: "1" } },
    ),
  ).pipe(Effect.timeout("30 seconds"));
  if (result.code !== 0) return yield* new ClaudeHistoryReadError();
  return result.stdout;
});

export const readClaudeSessionMessages = Effect.fn("readClaudeSessionMessages")(
  function* (input: {
    readonly sessionId: string;
    readonly dir: string;
    readonly environment: NodeJS.ProcessEnv;
  }) {
    const options = { dir: input.dir, includeSystemMessages: true };
    if (input.environment.CLAUDE_CONFIG_DIR === process.env.CLAUDE_CONFIG_DIR) {
      const messages = yield* Effect.tryPromise(() => getSessionMessages(input.sessionId, options));
      return messages.map((message) => ({ uuid: message.uuid }));
    }
    return yield* decodeMessages(yield* runWorker(input.sessionId, options, input.environment));
  },
  Effect.mapError(() => new ClaudeHistoryReadError()),
);
export type ReadClaudeSessionMessages = (
  input: Parameters<typeof readClaudeSessionMessages>[0],
) => Effect.Effect<
  ReadonlyArray<{ readonly uuid: string }>,
  ClaudeHistoryReadError,
  Path.Path | ChildProcessSpawner.ChildProcessSpawner
>;
