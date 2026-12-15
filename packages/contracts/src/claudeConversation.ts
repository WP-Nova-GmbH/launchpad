import * as Schema from "effect/Schema";
import { CodexConversationManifest, NativeThreadId } from "./codexConversation.ts";

export const CLAUDE_SESSION_FILE_LIMIT_BYTES = 64 * 1024 * 1024;
export const CLAUDE_SESSION_TOTAL_LIMIT_BYTES = 256 * 1024 * 1024;
export const CLAUDE_SESSION_FILE_COUNT_LIMIT = 256;

const Sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const FileSize = Schema.Number.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(CLAUDE_SESSION_FILE_LIMIT_BYTES),
);
export const ClaudeSidecarFileName = Schema.String.check(
  Schema.isPattern(
    /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}){0,3}$/,
  ),
);

export const ClaudeSessionManifest = Schema.Struct({
  format: Schema.Literal("claude-session-v1"),
  sessionId: NativeThreadId,
  sourceCwd: Schema.NonEmptyString.check(Schema.isMaxLength(4096)),
  claudeVersion: Schema.NullOr(Schema.NonEmptyString.check(Schema.isMaxLength(128))),
  sha256: Sha256,
  sizeBytes: FileSize.check(Schema.isGreaterThanOrEqualTo(1)),
  files: Schema.Array(
    Schema.Struct({ name: ClaudeSidecarFileName, sha256: Sha256, sizeBytes: FileSize }),
  ).check(Schema.isMaxLength(CLAUDE_SESSION_FILE_COUNT_LIMIT - 1)),
  resume: Schema.Struct({
    resumeSessionAt: Schema.optionalKey(Schema.NonEmptyString),
    turnCount: Schema.optionalKey(
      Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
    ),
    turnStartMessageIds: Schema.optionalKey(Schema.Array(Schema.NullOr(Schema.String))),
  }),
  history: Schema.Struct({
    messageCount: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
    lastMessageUuid: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
  }),
});
export type ClaudeSessionManifest = typeof ClaudeSessionManifest.Type;

export const NativeConversationManifest = Schema.Union([
  CodexConversationManifest,
  ClaudeSessionManifest,
]);
export type NativeConversationManifest = typeof NativeConversationManifest.Type;

export const nativeConversationId = (manifest: NativeConversationManifest) =>
  manifest.format === "claude-session-v1" ? manifest.sessionId : manifest.threadId;

export const claudeSidecarArchiveName = (name: string) => name.replaceAll("/", "+");
