import { NativeThreadId } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { CodexResumeCursorSchema } from "./Layers/CodexSessionRuntime.ts";

const decodeCodex = Schema.decodeUnknownEffect(
  Schema.Struct({ ...CodexResumeCursorSchema.fields, threadId: Schema.NonEmptyString }),
);
const decodeClaude = Schema.decodeUnknownEffect(Schema.Struct({ resume: NativeThreadId }));

export const readNativeConversationCursor = Effect.fnUntraced(function* (
  provider: string,
  resumeCursor: unknown,
) {
  if (provider === "claudeAgent") {
    const { resume } = yield* decodeClaude(resumeCursor);
    return {
      nativeThreadId: resume,
      settled: true,
      portableStateId: undefined,
      settledCursor: resumeCursor,
    };
  }
  const cursor = yield* decodeCodex(resumeCursor);
  return {
    nativeThreadId: cursor.threadId,
    settled: cursor.resumePolicy === "require-existing",
    portableStateId: cursor.portableStateId,
    settledCursor: { ...cursor, resumePolicy: "require-existing" as const },
  };
});
