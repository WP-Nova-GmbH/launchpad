import type { RelayRepositoryId } from "@t3tools/contracts/relay";
import { Link, useNavigate } from "@tanstack/react-router";
import type { ComponentProps } from "react";
import { Button } from "../ui/button";
import { WorkflowRepositoryChooser } from "../workflows/WorkflowRepositoryPicker";
import { useBoardSources } from "./boardHooks";

export function RepositoryLandingChooser({
  accountId,
  openBoard,
  ...props
}: Omit<ComponentProps<typeof WorkflowRepositoryChooser>, "onSelect"> & {
  accountId: string;
  openBoard: boolean;
}) {
  const navigate = useNavigate();
  const { sources, refresh } = useBoardSources(accountId);
  const select = async (repositoryId: RelayRepositoryId) => {
    const list = openBoard ? null : (sources ?? (await refresh()));
    if (openBoard || list?.some((source) => source.repositoryId === repositoryId))
      void navigate({ to: "/workflows/$repositoryId/board", params: { repositoryId } });
    else
      void navigate({
        to: "/workflows/$repositoryId",
        params: { repositoryId },
        search: { tab: "workflows" },
      });
  };
  return (
    <WorkflowRepositoryChooser {...props} onSelect={(repositoryId) => void select(repositoryId)} />
  );
}

export function ManageWorkflowsLink({
  repositoryId,
  hasBoard,
}: {
  repositoryId: RelayRepositoryId;
  hasBoard: boolean;
}) {
  return (
    <Button
      variant="outline"
      render={
        hasBoard ? (
          <Link to="/workflows/$repositoryId/board" params={{ repositoryId }} />
        ) : (
          <Link
            to="/workflows/$repositoryId"
            params={{ repositoryId }}
            search={{ tab: "workflows" }}
          />
        )
      }
    >
      Manage workflows
    </Button>
  );
}
