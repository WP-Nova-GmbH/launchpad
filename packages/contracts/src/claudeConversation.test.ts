import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { NativeConversationManifest, nativeConversationId } from "./claudeConversation.ts";
import { ThreadTransferArchiveManifest } from "./threadTransfer.ts";

const sha = (char: string) => char.repeat(64);
const threadId = "019a7d2e-4b1c-7f00-8000-0123456789ab";
const rolloutName = `rollout-2026-12-07T10-00-00-${threadId}.jsonl`;
const decode = Schema.decodeUnknownSync(NativeConversationManifest);

const storedCodexManifests = [
  {
    format: "codex-rollout-v1",
    threadId,
    codexVersion: "0.159.3",
    historyMode: "paginated",
    rolloutName,
    sha256: sha("a"),
  },
  {
    format: "codex-rollout-v2",
    threadId,
    codexVersion: "0.159.3",
    historyMode: "paginated",
    rolloutName,
    sha256: sha("a"),
    files: [
      {
        sourcePath: "/workspace/image.png",
        name: `${sha("b")}.png`,
        sha256: sha("b"),
        sizeBytes: 3,
      },
    ],
  },
  {
    format: "codex-rollout-v3",
    threadId,
    codexVersion: "0.159.3",
    historyMode: "paginated",
    rolloutName,
    sha256: sha("a"),
    files: [],
    heads: { [threadId]: rolloutName },
    rollouts: [{ rolloutName, sha256: sha("a"), sizeBytes: 10 }],
  },
] as const;

const claudeManifest = {
  format: "claude-session-v1",
  sessionId: "2222aaaa-3333-4444-8555-666677778888",
  sourceCwd: "/Users/someone/project",
  claudeVersion: "2.1.337",
  sha256: sha("c"),
  sizeBytes: 1200,
  files: [
    { name: "subagents/agent-a1.jsonl", sha256: sha("d"), sizeBytes: 40 },
    { name: "tool-results/bs73ognyk.txt", sha256: sha("e"), sizeBytes: 150_000 },
  ],
  resume: { resumeSessionAt: "msg-9", turnCount: 2, turnStartMessageIds: ["msg-1", null] },
  history: { messageCount: 38, lastMessageUuid: "msg-9" },
} as const;

describe("NativeConversationManifest", () => {
  it("decodes every stored Codex manifest unchanged", () => {
    for (const stored of storedCodexManifests) {
      const decoded = decode(stored);
      expect(decoded).toEqual(stored);
      expect(nativeConversationId(decoded)).toBe(threadId);
    }
  });

  it("decodes a Claude session manifest", () => {
    const decoded = decode(claudeManifest);
    expect(decoded).toEqual(claudeManifest);
    expect(nativeConversationId(decoded)).toBe(claudeManifest.sessionId);
  });

  it("refuses an unknown format and unsafe Claude sidecar names", () => {
    expect(() => decode({ ...claudeManifest, format: "claude-session-v2" })).toThrow();
    for (const name of ["../escape", "subagents/../x", ".hidden", "/abs", "a/b/c/d/e", "a b"]) {
      expect(() =>
        decode({ ...claudeManifest, files: [{ name, sha256: sha("d"), sizeBytes: 1 }] }),
      ).toThrow();
    }
    expect(() =>
      decode({ ...claudeManifest, history: { messageCount: 0, lastMessageUuid: "x" } }),
    ).toThrow();
  });

  it("carries a Claude session or none in a transfer archive", () => {
    const native = Schema.decodeUnknownSync(ThreadTransferArchiveManifest.fields.native);
    expect(native(claudeManifest)).toEqual(claudeManifest);
    expect(native(storedCodexManifests[2])).toEqual(storedCodexManifests[2]);
    expect(native(null)).toBeNull();
  });
});
