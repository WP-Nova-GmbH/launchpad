import { createFileRoute } from "@tanstack/react-router";
import { WorkflowsPage } from "../components/workflows/WorkflowsPage";

type BoardSearch = { cardId?: string; view?: "settings" | "closed" };

export const Route = createFileRoute("/workflows/$repositoryId/board")({
  validateSearch: (search: Record<string, unknown>): BoardSearch => ({
    ...(typeof search.cardId === "string" && search.cardId ? { cardId: search.cardId } : {}),
    ...(search.view === "settings" || search.view === "closed" ? { view: search.view } : {}),
  }),
  component: () => <WorkflowsPage view="board" />,
});
