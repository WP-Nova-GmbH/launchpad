import type { EnvironmentId, ServerConfig } from "@t3tools/contracts";

import { sortScopedProjectsForSidebar } from "../components/Sidebar.logic";
import { canCreateThreadForProject } from "../lib/chatThreadActions";
import type { Project, ThreadShell } from "../types";

export type StartRouteMode = "workspace" | "pending" | "onboarding";

export function resolveStartRouteMode(input: {
  readonly isHostedStatic: boolean;
  readonly environmentCount: number;
  readonly organizationRepositoryCount: number;
  readonly organizationProjectCount: number;
  readonly organizationCatalogPending: boolean;
  readonly organizationCatalogError: string | null;
}): StartRouteMode {
  const hasOrganizationWork =
    input.organizationRepositoryCount > 0 || input.organizationProjectCount > 0;
  if (!input.isHostedStatic || input.environmentCount > 0 || hasOrganizationWork) {
    return "workspace";
  }
  if (input.organizationCatalogPending) {
    return "pending";
  }
  return input.organizationCatalogError === null ? "onboarding" : "workspace";
}

export function selectHomeDraftProject(
  projects: readonly Project[],
  threads: readonly ThreadShell[],
  configs: ReadonlyMap<EnvironmentId, ServerConfig>,
): Project | null {
  const eligible = projects.filter((project) =>
    canCreateThreadForProject(project.id, configs.get(project.environmentId)),
  );
  return sortScopedProjectsForSidebar(eligible, threads, "updated_at")[0] ?? null;
}
