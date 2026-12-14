import { createEarlierRuns } from "@t3tools/client-runtime/relay/board";
import {
  workflowRunStatus,
  type WorkflowScope,
} from "@t3tools/client-runtime/relay/workflow-session";
import type { RepositoryWorkflowJobSummary } from "@t3tools/contracts/workflows";
import { Link } from "@tanstack/react-router";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { WorkflowAlert } from "../workflows/WorkflowAlert";
import type { BoardCall } from "./boardHooks";

export function EarlierRuns({ scope, call }: { scope: WorkflowScope; call: BoardCall }) {
  const { repositoryId } = scope;
  const runs = useMemo(
    () =>
      createEarlierRuns((query) =>
        call((client, token) =>
          client.pageWorkflowJobs({
            clerkToken: token,
            repositoryId,
            query: { ...query, origin: "classic" },
          }),
        ),
      ),
    [call, repositoryId],
  );
  const state = useSyncExternalStore(runs.subscribe, runs.getSnapshot, runs.getSnapshot);
  useEffect(() => {
    void runs.loadMore();
  }, [runs]);
  return (
    <section aria-labelledby="earlier-runs" className="flex flex-col gap-3">
      <div className="space-y-1">
        <h2 id="earlier-runs" className="text-sm font-medium">
          History
        </h2>
        <p className="text-sm text-muted-foreground">
          Runs of this repository&apos;s workflows from before it had a board, newest first.
        </p>
      </div>
      {state.jobs.length > 0 ? (
        <ul className="flex flex-col divide-y rounded-lg border">
          {state.jobs.map((job) => (
            <EarlierRunRow key={job.jobId} job={job} />
          ))}
        </ul>
      ) : state.loaded && !state.error ? (
        <p className="text-sm text-muted-foreground">
          No runs from before this repository had a board. Open a card to find its own runs in its
          Timeline.
        </p>
      ) : null}
      {state.error ? (
        <WorkflowAlert
          title="Could not load the history"
          actions={
            <Button variant="outline" size="sm" onClick={() => void runs.loadMore()}>
              Retry
            </Button>
          }
        >
          {state.error}
        </WorkflowAlert>
      ) : null}
      {state.pending ? <Spinner /> : null}
      {state.loaded && state.hasMore && !state.pending && !state.error ? (
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          onClick={() => void runs.loadMore()}
        >
          Show more runs
        </Button>
      ) : null}
    </section>
  );
}

function EarlierRunRow({ job }: { job: RepositoryWorkflowJobSummary }) {
  const name = job.originSummary?.workflowName ?? "Workflow run";
  return (
    <li>
      <Link
        to="/workflows/$repositoryId/jobs/$jobId"
        params={{ repositoryId: job.repositoryId, jobId: job.jobId }}
        className="flex w-full items-baseline gap-3 px-3 py-2 text-sm hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium">{name}</span>
          <span className="block truncate text-xs text-muted-foreground">{job.instruction}</span>
        </span>
        <span className="shrink-0 text-xs text-muted-foreground">
          {workflowRunStatus(job).label}
        </span>
        <time dateTime={job.createdAt} className="shrink-0 text-xs text-muted-foreground">
          {formatRelativeTimeLabel(job.createdAt)}
        </time>
      </Link>
    </li>
  );
}
