import type { RelayRepositoryId } from "@t3tools/contracts/relay";
import { Link, useNavigate } from "@tanstack/react-router";
import type { ComponentProps } from "react";
import { Button } from "../ui/button";
import { WorkflowRepositoryChooser } from "../workflows/WorkflowRepositoryPicker";

export function RepositoryLandingChooser(
  props: Omit<ComponentProps<typeof WorkflowRepositoryChooser>, "onSelect">,
) {
  const navigate = useNavigate();
  return (
    <WorkflowRepositoryChooser
      {...props}
      onSelect={(repositoryId) =>
        void navigate({ to: "/workflows/$repositoryId", params: { repositoryId } })
      }
    />
  );
}

export function ManageWorkflowsLink({ repositoryId }: { repositoryId: RelayRepositoryId }) {
  return (
    <Button
      variant="outline"
      render={<Link to="/workflows/$repositoryId" params={{ repositoryId }} />}
    >
      Manage workflows
    </Button>
  );
}
