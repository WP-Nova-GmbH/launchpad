import { createFileRoute } from "@tanstack/react-router";
import { WorkflowsPage } from "../components/workflows/WorkflowsPage";

type BoardSearch = { cardId?: string; view?: "settings" | "earlier"; node?: string; step?: string };

const settingsSelection = (search: Record<string, unknown>) => {
  if (search.view !== "settings") return {};
  const { node, step } = search;
  return {
    ...(typeof node === "string" && node ? { node } : {}),
    ...(typeof step === "string" && step ? { step } : {}),
  };
};

export const Route = createFileRoute("/workflows/$repositoryId/")({
  validateSearch: (search: Record<string, unknown>): BoardSearch => ({
    ...(typeof search.cardId === "string" && search.cardId ? { cardId: search.cardId } : {}),
    ...(search.view === "settings" || search.view === "earlier" ? { view: search.view } : {}),
    ...settingsSelection(search),
  }),
  component: () => <WorkflowsPage view="board" />,
});
