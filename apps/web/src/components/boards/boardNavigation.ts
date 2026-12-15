import type { ScopedProjectRef } from "@t3tools/contracts";
import type {
  RelayOrganizationProject,
  RelayRepositoryId,
  RelayRepositorySummary,
} from "@t3tools/contracts/relay";

type BoardCatalog = {
  readonly repositories: ReadonlyArray<RelayRepositorySummary>;
  readonly projects: ReadonlyArray<RelayOrganizationProject>;
};

const WORKFLOW_REPOSITORY_PATH = /^\/workflows\/([^/]+)/;

export function currentBoardRepository(
  catalog: BoardCatalog | null | undefined,
  pathname: string,
  projectRef: ScopedProjectRef | null | undefined,
): RelayRepositoryId | null {
  if (!catalog) return null;
  const fromPath = WORKFLOW_REPOSITORY_PATH.exec(pathname)?.[1];
  const byPath = catalog.repositories.find(
    (entry) =>
      fromPath !== undefined && entry.repository.repositoryId === decodeURIComponent(fromPath),
  );
  if (byPath) return byPath.repository.repositoryId;
  if (!projectRef) return null;
  const canonicalKey = catalog.projects.find(
    (project) =>
      project.environmentId === projectRef.environmentId &&
      project.projectId === projectRef.projectId,
  )?.repositoryCanonicalKey;
  if (!canonicalKey) return null;
  return (
    catalog.repositories.find((entry) => entry.repository.canonicalKeys.includes(canonicalKey))
      ?.repository.repositoryId ?? null
  );
}

declare module "@tanstack/react-router" {
  interface HistoryState {
    readonly cardOpenedOnBoard?: true;
  }
}

export const cardOpenedOnBoard = { cardOpenedOnBoard: true } as const;

export function openCardNavigation(openCardId: string | undefined, openedOnBoard: boolean) {
  if (openCardId === undefined) return { replace: false, state: cardOpenedOnBoard };
  return { replace: true, ...(openedOnBoard ? { state: cardOpenedOnBoard } : {}) };
}
