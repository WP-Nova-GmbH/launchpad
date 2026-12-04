import { createFileRoute } from "@tanstack/react-router";
import { WorkflowsPage } from "../components/workflows/WorkflowsPage";

type WorkflowsSearch = { open?: "board" };

export const Route = createFileRoute("/workflows/")({
  validateSearch: (search: Record<string, unknown>): WorkflowsSearch =>
    search.open === "board" ? { open: "board" } : {},
  component: () => <WorkflowsPage view="catalog" />,
});
