import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { BoardCardDetail } from "@t3tools/contracts/boards";
import { ExternalLinkIcon, GitBranchIcon } from "lucide-react";
import { WorkflowVmFollowUpButton } from "../workflows/WorkflowVmFollowUpButton";

export function CardWorkspace({
  scope,
  detail,
  organizationAdmin,
}: {
  scope: WorkflowScope;
  detail: BoardCardDetail;
  organizationAdmin: boolean;
}) {
  const workspace = detail.workspace;
  if (!workspace) return null;
  const conversationJobId = detail.card.state === "open" ? workspace.conversationJobId : null;
  return (
    <section aria-labelledby="card-workspace" className="flex flex-col gap-2">
      <h3 id="card-workspace" className="text-sm font-medium">
        Workspace
      </h3>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground text-sm">
        <span className="inline-flex items-center gap-1.5">
          <GitBranchIcon aria-hidden className="size-4" />
          <span className="font-mono">{workspace.branch}</span>
        </span>
        {workspace.pullRequest ? (
          <a
            href={workspace.pullRequest.url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 underline-offset-4 hover:underline"
          >
            Pull request #{workspace.pullRequest.number}
            <ExternalLinkIcon aria-hidden className="size-3.5" />
          </a>
        ) : null}
      </div>
      {conversationJobId ? (
        <div>
          <WorkflowVmFollowUpButton
            key={conversationJobId}
            scope={scope}
            jobId={conversationJobId}
            cardId={detail.card.cardId}
            title={detail.card.issue.title}
            organizationAdmin={organizationAdmin}
          />
        </div>
      ) : null}
    </section>
  );
}
