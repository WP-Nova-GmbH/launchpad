import { describe, expect, it } from "vite-plus/test";
import { threadMoveNotice } from "./threadMoveNotice.ts";

const vm = { kind: "vm" } as const;
const laptop = { kind: "environment", machine: "Laptop" } as const;

describe("threadMoveNotice", () => {
  it("tells a Claude thread with turns who runs it next", () => {
    expect(threadMoveNotice({ driver: "claudeAgent", hasTurns: true, destination: vm })).toBe(
      "This thread continues on your organization’s Claude gateway. Your own Claude login isn’t used in the VM.",
    );
    expect(threadMoveNotice({ driver: "claudeAgent", hasTurns: true, destination: laptop })).toBe(
      "This thread continues with the Claude login on Laptop.",
    );
  });

  it("stays quiet for a Claude thread without turns", () => {
    for (const destination of [vm, laptop])
      expect(threadMoveNotice({ driver: "claudeAgent", hasTurns: false, destination })).toBeNull();
  });

  it("leaves Codex and other providers unchanged", () => {
    for (const driver of ["codex", "cursor", undefined])
      for (const destination of [vm, laptop])
        expect(threadMoveNotice({ driver, hasTurns: true, destination })).toBeNull();
  });
});
