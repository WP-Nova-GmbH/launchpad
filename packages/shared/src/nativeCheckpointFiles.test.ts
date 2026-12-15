import { describe, expect, it } from "vite-plus/test";
import type { ClaudeSessionManifest } from "@t3tools/contracts/relay";
import { nativeCheckpointFiles } from "./nativeCheckpointFiles.ts";

const sha = (char: string) => char.repeat(64);
const native: ClaudeSessionManifest = {
  format: "claude-session-v1",
  sessionId: "2222aaaa-3333-4444-8555-666677778888",
  sourceCwd: "/Users/someone/project",
  claudeVersion: "2.1.337",
  sha256: sha("c"),
  sizeBytes: 1200,
  files: [{ name: "subagents/agent-a1.jsonl", sha256: sha("d"), sizeBytes: 40 }],
  resume: {},
  history: { messageCount: 3, lastMessageUuid: "msg-3" },
};
const header = { native, nativeManifestSha256: sha("f"), directories: ["sidecar"] as const };

describe("nativeCheckpointFiles for Claude", () => {
  it("lists the session file and its sidecar files", () => {
    const layout = nativeCheckpointFiles(header);
    expect(layout && Object.fromEntries(layout.files)).toEqual({
      "manifest.json": { sha256: sha("f") },
      "session.jsonl": { sha256: sha("c"), sizeBytes: 1200 },
      "sidecar/subagents+agent-a1.jsonl": native.files[0],
    });
    expect(layout && [...layout.directories]).toEqual(["sidecar"]);
  });

  it("refuses Codex directories, a missing sidecar directory and duplicate names", () => {
    expect(nativeCheckpointFiles({ ...header, directories: ["sidecar", "files"] })).toBeNull();
    expect(nativeCheckpointFiles({ ...header, directories: [] })).toBeNull();
    expect(
      nativeCheckpointFiles({
        ...header,
        native: { ...native, files: [...native.files, ...native.files] },
      }),
    ).toBeNull();
    expect(
      nativeCheckpointFiles({ ...header, native: { ...native, files: [] }, directories: [] }),
    ).not.toBeNull();
  });

  it("refuses a session over the total size limit", () => {
    const big = { name: "tool-results/a.txt", sha256: sha("e"), sizeBytes: 64 * 1024 * 1024 };
    const files = ["a", "b", "c", "d"].map((n) => ({ ...big, name: `tool-results/${n}.txt` }));
    expect(nativeCheckpointFiles({ ...header, native: { ...native, files } })).toBeNull();
  });
});
