import { describe, expect, it } from "vite-plus/test";
import {
  canTransferInstance,
  isThreadVmInstance,
  threadTransferDriver,
} from "./ThreadTransferDrivers.ts";

describe("thread transfer drivers", () => {
  it("transfers Codex and Claude only", () => {
    expect(threadTransferDriver("codex")).toBe("codex");
    expect(threadTransferDriver("claudeAgent")).toBe("claudeAgent");
    expect(threadTransferDriver("cursor")).toBeUndefined();
  });

  it("admits only the default Codex and Claude instances to VMs", () => {
    expect(isThreadVmInstance("codex")).toBe(true);
    expect(isThreadVmInstance("claudeAgent")).toBe(true);
    expect(isThreadVmInstance("claude_work")).toBe(false);
    expect(
      canTransferInstance({ driverKind: "claudeAgent", instanceId: "claude_work" }, "vm"),
    ).toBe(false);
  });

  it("moves any Codex or Claude instance between machines", () => {
    expect(
      canTransferInstance({ driverKind: "claudeAgent", instanceId: "claude_work" }, "machine"),
    ).toBe(true);
    expect(canTransferInstance({ driverKind: "cursor", instanceId: "cursor" }, "machine")).toBe(
      false,
    );
    expect(canTransferInstance(undefined, "machine")).toBe(false);
  });
});
