import type { RepositoryWorkflowJob, WorkflowSavedResult } from "@t3tools/contracts/workflows";
import { currentWorkflowSavedResult } from "@t3tools/client-runtime/relay/workflow-saved-results";

export type SavedResultTab = {
  view: "changes" | "conversation";
  reviewKey: string | null;
};

export function savedWorkflowSelection(
  job: RepositoryWorkflowJob,
  results: ReadonlyArray<WorkflowSavedResult> | null,
  selection: { resultId: string | null; reviewKey: string | null },
  tab: SavedResultTab | null,
  inspectReviewVisit: string | null,
) {
  const currentResult = currentWorkflowSavedResult(job, results ?? []);
  // An explicit inspection follows the current checkpoint, including when it arrives later.
  const followingReview = inspectReviewVisit !== null && selection.reviewKey !== inspectReviewVisit;
  const result = followingReview
    ? currentResult
    : selection.resultId === null
      ? (currentResult ?? results?.[0] ?? null)
      : (results?.find((entry) => entry.resultId === selection.resultId) ?? null);
  const view =
    inspectReviewVisit !== null && tab?.reviewKey !== inspectReviewVisit
      ? "changes"
      : (tab?.view ?? "conversation");
  const reviewingCurrent = !!result && result.resultId === currentResult?.resultId;
  // Input can be the first workflow step, before an Agent has saved a result.
  const currentTarget =
    reviewingCurrent ||
    (job.status === "awaiting_input" && results?.length === 0 && selection.resultId === null);
  return { currentResult, followingReview, result, view, reviewingCurrent, currentTarget };
}
