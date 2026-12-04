import { createFileRoute } from "@tanstack/react-router";
import { WorkflowsPage } from "../components/workflows/WorkflowsPage";

type BoardSearch = { cardId?: string; view?: "settings" | "closed" | "earlier" };

export const Route = createFileRoute("/workflows/$repositoryId/")({
  validateSearch: (search: Record<string, unknown>): BoardSearch => ({
    ...(typeof search.cardId === "string" && search.cardId ? { cardId: search.cardId } : {}),
    ...(search.view === "settings" || search.view === "closed" || search.view === "earlier"
      ? { view: search.view }
      : {}),
  }),
  component: () => <WorkflowsPage view="board" />,
});
