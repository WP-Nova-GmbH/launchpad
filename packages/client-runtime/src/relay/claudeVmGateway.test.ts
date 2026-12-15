import type { RelayClaudeVmGateway, RelayOrgRole } from "@t3tools/contracts/relay";
import { describe, expect, it } from "vite-plus/test";
import { claudeVmGatewayBlock } from "./claudeVmGateway.ts";

const snapshot = (status: RelayClaudeVmGateway["status"], role: RelayOrgRole) => ({
  role,
  organizationId: "organization",
  gateway: {
    status,
    errorCode: status === "failing" ? ("unreachable" as const) : null,
    baseUrl: status === "disconnected" ? null : "https://gateway.example.com",
    tokenHint: null,
    checkedAt: null,
    epoch: 1,
  },
});

const member = "Ask an admin to connect Claude for VMs.";
const admin = "Connect Claude for VMs in Organization settings.";
const adminAway = "Connect Claude for VMs in Organization settings on your computer.";

describe("claudeVmGatewayBlock", () => {
  it.each([
    ["connected", "member", false, null],
    ["connected", "admin", true, null],
    ["failing", "member", false, null],
    ["failing", "admin", false, null],
    ["failing", "member", true, member],
    ["failing", "admin", true, admin],
    ["disconnected", "member", false, member],
    ["disconnected", "member", true, member],
    ["disconnected", "admin", false, admin],
    ["disconnected", "admin", true, admin],
  ] as const)("%s gateway for a %s, in a VM: %s", (status, role, inVm, message) => {
    expect(
      claudeVmGatewayBlock(snapshot(status, role), {
        driver: "claudeAgent",
        inVm,
        canOpenSettings: true,
      })?.message ?? null,
    ).toBe(message);
  });

  it("links admins to settings only where the client can open them", () => {
    expect(
      claudeVmGatewayBlock(snapshot("disconnected", "admin"), {
        driver: "claudeAgent",
        inVm: false,
        canOpenSettings: true,
      }),
    ).toEqual({ message: admin, openSettings: true });
    expect(
      claudeVmGatewayBlock(snapshot("disconnected", "admin"), {
        driver: "claudeAgent",
        inVm: false,
        canOpenSettings: false,
      }),
    ).toEqual({ message: adminAway, openSettings: false });
    expect(
      claudeVmGatewayBlock(snapshot("disconnected", "member"), {
        driver: "claudeAgent",
        inVm: false,
        canOpenSettings: true,
      }),
    ).toEqual({ message: member, openSettings: false });
  });

  it("never blocks other providers", () => {
    for (const driver of ["codex", "cursor", undefined])
      expect(
        claudeVmGatewayBlock(snapshot("disconnected", "member"), {
          driver,
          inVm: true,
          canOpenSettings: true,
        }),
      ).toBeNull();
  });

  it("does not block before the status is known", () => {
    expect(
      claudeVmGatewayBlock(null, { driver: "claudeAgent", inVm: true, canOpenSettings: true }),
    ).toBeNull();
  });
});
