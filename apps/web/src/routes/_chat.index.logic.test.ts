import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveStartRouteMode, selectHomeDraftProject } from "./_chat.index.logic";

const emptyHostedStart = {
  isHostedStatic: true,
  environmentCount: 0,
  organizationRepositoryCount: 0,
  organizationProjectCount: 0,
  organizationCatalogPending: false,
  organizationCatalogError: null,
} as const;

describe("resolveStartRouteMode", () => {
  it("shows organization repositories without a connected environment", () => {
    expect(
      resolveStartRouteMode({
        ...emptyHostedStart,
        organizationRepositoryCount: 2,
      }),
    ).toBe("workspace");
  });

  it("shows cataloged organization projects while their environment is offline", () => {
    expect(
      resolveStartRouteMode({
        ...emptyHostedStart,
        organizationProjectCount: 3,
      }),
    ).toBe("workspace");
  });

  it("waits for the catalog before deciding that a new user needs onboarding", () => {
    expect(
      resolveStartRouteMode({
        ...emptyHostedStart,
        organizationCatalogPending: true,
      }),
    ).toBe("pending");
    expect(resolveStartRouteMode(emptyHostedStart)).toBe("onboarding");
  });

  it("keeps catalog failures visible so the user can retry", () => {
    expect(
      resolveStartRouteMode({
        ...emptyHostedStart,
        organizationCatalogError: "Could not read organization",
      }),
    ).toBe("workspace");
  });
});

describe("selectHomeDraftProject", () => {
  function project(id: string, environmentId: string, updatedAt: string) {
    return {
      id: ProjectId.make(id),
      environmentId: EnvironmentId.make(environmentId),
      title: id,
      workspaceRoot: "/workspace/project",
      defaultModelSelection: null,
      scripts: [],
      createdAt: updatedAt,
      updatedAt,
    };
  }

  const workflowProject = project("vm:workflow:run-1", "workflow-vm", "2026-12-01T10:00:00Z");

  it("opens the latest eligible project when the most recent checkout belongs to a workflow VM", () => {
    const older = project("older", "local", "2026-12-01T08:00:00Z");
    const newer = project("newer", "machine", "2026-12-01T09:00:00Z");

    expect(selectHomeDraftProject([older, workflowProject, newer], [], new Map())).toBe(newer);
  });

  it("falls back to the no-project screen when only a cached workflow VM is available", () => {
    expect(selectHomeDraftProject([workflowProject], [], new Map())).toBeNull();
  });
});
