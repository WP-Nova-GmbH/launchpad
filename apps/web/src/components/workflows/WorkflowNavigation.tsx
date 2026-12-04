import { isElectron } from "../../env";
import { useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import {
  ArrowLeftIcon,
  ChevronRightIcon,
  GitBranchIcon,
  LockIcon,
  WorkflowIcon,
} from "lucide-react";
import {
  ThreadId,
  type EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  type ThreadWorkflowJob,
} from "@t3tools/contracts";
import {
  workflowJobReadAtom,
  workflowSessionKey,
  workflowStatusLabel,
} from "@t3tools/client-runtime/relay/workflow-session";
import { useManagedRelayOrganizationCatalog } from "../../cloud/managedRelayState";
import { hasCloudPublicConfig } from "../../cloud/publicConfig";
import { workflowResultGitAccess } from "../../lib/workflowResultGitAccess";
import { randomUUID } from "../../lib/utils";
import { useAtomCommand } from "../../state/use-atom-command";
import { pushWorkflowVmFollowUp } from "../../state/workflowVmFollowUp";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { workflowError, WORKFLOW_REVIEW_ANCHOR } from "./workflowState";
import {
  sameWorkflowResultCheckpoint,
  workflowResultCheckpoint,
  type WorkflowResultOrigin,
} from "@t3tools/client-runtime/relay/workflow-result";

declare module "@tanstack/react-router" {
  interface HistoryState {
    workflowOrigin?: WorkflowResultOrigin | undefined;
  }
}

export function useWorkflowConversation({
  environmentId,
  origin: knownOrigin,
  threadId,
  threadTitle,
  threadJob,
  capabilities,
  followUp,
}: {
  environmentId?: EnvironmentId | undefined;
  origin: WorkflowResultOrigin | null;
  threadId: string | undefined;
  threadTitle: string | undefined;
  threadJob: typeof ThreadWorkflowJob.Type | null | undefined;
  capabilities: ExecutionEnvironmentDescriptor["capabilities"] | undefined;
  followUp: boolean;
}) {
  const origin = hasCloudPublicConfig() ? knownOrigin : null;
  const catalog = useManagedRelayOrganizationCatalog({
    allowMissingProjects: true,
    enabled: origin !== null,
  });
  const repository = catalog.data?.repositories.find(
    ({ repository }) =>
      origin &&
      repository.repositoryId === origin.repositoryId &&
      repository.organizationId === origin.organizationId,
  )?.repository;
  const job = useAtomValue(workflowJobReadAtom, (read) =>
    origin && read.accountId === origin.accountId
      ? (read.jobs[workflowSessionKey(origin, origin.jobId)]?.job ?? null)
      : null,
  );
  if (!origin || !repository) return null;

  const status =
    threadJob === undefined
      ? undefined
      : threadJob?.jobId === origin.jobId && threadJob.repositoryId === origin.repositoryId
        ? threadJob.status
        : null;
  const { workflowVmResultReader: readOnly } = workflowResultGitAccess({
    capabilities,
    origin,
    threadId: threadId ?? null,
  });
  return {
    origin,
    environmentId,
    title: job?.workflow?.definition.name ?? threadTitle ?? "Workflow run",
    repository: repository.name,
    organizationAdmin:
      catalog.data?.membership.userId === origin.accountId &&
      catalog.data.membership.organization.organizationId === origin.organizationId &&
      catalog.data.membership.role === "admin",
    job,
    readOnly: readOnly && !followUp,
    followUp,
    status,
  };
}

export function WorkflowConversationHeader({
  conversation,
}: {
  conversation: NonNullable<ReturnType<typeof useWorkflowConversation>>;
}) {
  const { origin, environmentId, title, repository, readOnly, followUp, status, job } =
    conversation;
  const review = origin.reviewCheckpoint;
  const vmReview = origin.workflowVmResultReader === true || origin.reviewVisitId !== undefined;
  const checkpoint = job?.progress?.checkpoint;
  const current = workflowResultCheckpoint(checkpoint);
  const pinned = review ?? origin.savedDiffCheckpoint;
  const matchesCurrent = pinned && current && sameWorkflowResultCheckpoint(pinned, current);
  const returnToReview = !!review && vmReview;
  const reviewTitle =
    returnToReview && checkpoint?.checkpointId === review?.checkpointId
      ? job?.workflow?.definition.steps.find((step) => step.id === checkpoint?.stepId)?.title
      : undefined;
  const checkpointTitle = returnToReview
    ? (reviewTitle ?? "Review checkpoint")
    : pinned
      ? job && !matchesCurrent
        ? "Earlier checkpoint"
        : "Saved checkpoint"
      : null;
  const liveStatus = !readOnly && status ? workflowStatusLabel(status) : null;
  return (
    <WorkspacePageHeader
      electron={isElectron}
      reserveNativeControls={false}
      className="justify-between border-b bg-background max-sm:h-auto max-sm:flex-wrap max-sm:gap-1.5 max-sm:py-1.5"
      style={{ paddingRight: "calc(var(--workspace-controls-right) + var(--spacing) * 25)" }}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <WorkflowIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0">
          <h2 className="truncate text-sm leading-tight font-medium">{title}</h2>
          <div className="flex items-center gap-1 text-xs leading-tight text-muted-foreground">
            <span className="truncate">{repository}</span>
            {checkpointTitle ? (
              <>
                <ChevronRightIcon aria-hidden="true" className="size-3 shrink-0" />
                <span className="truncate">{checkpointTitle}</span>
              </>
            ) : null}
          </div>
        </div>
      </div>
      <span role="status" className="sr-only">
        {liveStatus}
      </span>
      <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">
        {readOnly ? (
          <Badge variant="secondary">
            <LockIcon aria-hidden="true" />
            {returnToReview ? "Read-only" : "Read-only result"}
          </Badge>
        ) : liveStatus ? (
          <Badge aria-hidden variant={status === "running" ? "info" : "secondary"}>
            {liveStatus}
          </Badge>
        ) : null}
        {followUp && environmentId && !origin.cardId && job?.origin?.kind !== "board" ? (
          <WorkflowFollowUpPush
            key={origin.threadId + ":" + origin.workflowVmFollowUpGeneration}
            environmentId={environmentId}
            threadId={ThreadId.make(origin.threadId)}
          />
        ) : null}
        <Button
          size="sm"
          variant="outline"
          render={
            <Link
              to="/workflows/$repositoryId/jobs/$jobId"
              params={{ repositoryId: origin.repositoryId, jobId: origin.jobId }}
              hash={returnToReview ? WORKFLOW_REVIEW_ANCHOR : ""}
              hashScrollIntoView={false}
            />
          }
        >
          <ArrowLeftIcon aria-hidden="true" />
          {returnToReview ? "Return to review" : "Back to run"}
        </Button>
      </div>
    </WorkspacePageHeader>
  );
}

function WorkflowFollowUpPush({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) {
  const push = useAtomCommand(pushWorkflowVmFollowUp, { reportFailure: false });
  const [attempt, setAttempt] = useState<{
    operationId: string;
    status: "working" | "pending" | "pushed" | "failed";
    detail: string | null;
  } | null>(null);

  const submit = async () => {
    if (attempt?.status === "working") return;
    const operationId = attempt?.status === "pending" ? attempt.operationId : randomUUID();
    setAttempt({ operationId, status: "working", detail: null });
    const result = await push({ environmentId, input: { threadId, operationId } });
    if (result._tag === "Failure") {
      setAttempt({
        operationId,
        status: "pending",
        detail: workflowError(squashAtomCommandFailure(result)),
      });
      return;
    }
    const receipt = result.value;
    const errorDetail =
      receipt.status === "conflict"
        ? "The workflow branch changed on GitHub."
        : receipt.status === "failed"
          ? "The workflow commit was not pushed."
          : null;
    setAttempt({
      operationId: receipt.operationId,
      status: receipt.status === "conflict" ? "failed" : receipt.status,
      detail:
        receipt.detail ??
        (receipt.status === "pushed" ? "Pushed to " + receipt.branch : errorDetail),
    });
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        size="sm"
        variant="outline"
        disabled={attempt?.status === "working"}
        onClick={() => void submit()}
      >
        <GitBranchIcon aria-hidden />
        {attempt?.status === "working"
          ? "Checking push…"
          : attempt?.status === "pending"
            ? "Check push"
            : "Push"}
      </Button>
      {attempt?.detail ? (
        <span role={attempt.status === "failed" ? "alert" : "status"} className="text-xs">
          {attempt.detail}
        </span>
      ) : null}
    </div>
  );
}
