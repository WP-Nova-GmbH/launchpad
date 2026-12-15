import type { RelayClaudeVmGateway } from "@t3tools/contracts/relay";
import { describe, expect, it } from "vite-plus/test";
import { newestClaudeVmGateway } from "./claudeVmGateway";

const gateway = (
  epoch: number,
  checkedAt: string | null,
  status: RelayClaudeVmGateway["status"] = "connected",
): RelayClaudeVmGateway => ({
  status,
  errorCode: status === "failing" ? "unreachable" : null,
  baseUrl: status === "disconnected" ? null : "https://gateway.example.com",
  tokenHint: status === "disconnected" ? null : "1234",
  checkedAt,
  epoch,
});

describe("newestClaudeVmGateway", () => {
  it("keeps a saved change when an older read finishes after it", () => {
    const updated = gateway(3, "2026-12-07T10:00:05.000Z");
    expect(newestClaudeVmGateway(updated, gateway(2, "2026-12-07T10:00:00.000Z"))).toBe(updated);
    const tested = gateway(3, "2026-12-07T10:00:09.000Z", "failing");
    expect(newestClaudeVmGateway(tested, gateway(3, "2026-12-07T10:00:05.000Z"))).toBe(tested);
  });

  it("takes a newer check or a later epoch, including a disconnect", () => {
    const checked = gateway(3, "2026-12-07T10:05:00.000Z");
    expect(newestClaudeVmGateway(gateway(3, "2026-12-07T10:00:00.000Z"), checked)).toBe(checked);
    const disconnected = gateway(4, null, "disconnected");
    expect(newestClaudeVmGateway(checked, disconnected)).toBe(disconnected);
    expect(newestClaudeVmGateway(null, disconnected)).toBe(disconnected);
  });
});
