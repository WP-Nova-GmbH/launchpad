import {
  boardStage,
  canRunStageAgain,
  cardStopLabels,
  handoffNotePreview,
  moveTargets,
  visitEntryLabel,
  visitsNewestFirst,
  type PolledState,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type {
  BoardCardDetail,
  BoardCardSummary,
  BoardSnapshot,
  BoardStage,
  StageVisit,
} from "@t3tools/contracts/boards";
import type { RelayOrganizationMember } from "@t3tools/contracts/relay";
import { Link } from "@tanstack/react-router";
import { ExternalLinkIcon, OctagonAlertIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useClientSettings } from "../../hooks/useSettings";
import { formatAbsoluteTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Sheet, SheetDescription, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { Spinner } from "../ui/spinner";
import { WorkflowAlert } from "../workflows/WorkflowAlert";
import { BoardJobBadge } from "./BoardCard";
import { memberName } from "./boardHooks";
import { RetryButton } from "./RetryButton";

export function CardDrawer({
  scope,
  open,
  detail,
  snapshot,
  members,
  pending,
  workspace,
  onClose,
  onMove,
  onRunAgain,
  retrying,
  onRetry,
}: {
  scope: WorkflowScope;
  open: boolean;
  detail: PolledState<BoardCardDetail>;
  snapshot: BoardSnapshot | null;
  members: ReadonlyMap<string, RelayOrganizationMember>;
  pending: boolean;
  workspace?: ReactNode;
  onClose: () => void;
  onMove: (card: BoardCardSummary, stage: BoardStage) => void;
  onRunAgain: (card: BoardCardSummary) => void;
  retrying: boolean;
  onRetry: () => void;
}) {
  const card = detail.value?.card;
  const summary = snapshot?.cards.find(({ cardId }) => cardId === card?.cardId);
  const stage = snapshot && card ? boardStage(snapshot, card.stageId) : undefined;
  const editable = card?.state === "open" && !!summary;
  return (
    <Sheet open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      <SheetPopup size="wide">
        <CardDrawerHeader card={card} stageName={stage?.name} />
        <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-6 pb-6">
          {detail.error ? (
            <WorkflowAlert
              title="Could not load this card"
              actions={<RetryButton busy={retrying} onRetry={onRetry} />}
            >
              {detail.error}
            </WorkflowAlert>
          ) : null}
          {!detail.value ? (
            detail.error ? null : (
              <Spinner />
            )
          ) : (
            <>
              <CurrentState
                scope={scope}
                detail={detail.value}
                summary={summary}
                stage={stage}
                snapshot={snapshot}
                editable={editable}
                pending={pending}
                onMove={onMove}
                onRunAgain={onRunAgain}
              />
              {workspace}
              <VisitHistory scope={scope} visits={detail.value.visits} members={members} />
            </>
          )}
        </div>
      </SheetPopup>
    </Sheet>
  );
}

function CardDrawerHeader({
  card,
  stageName,
}: {
  card: BoardCardDetail["card"] | undefined;
  stageName: string | undefined;
}) {
  return (
    <SheetHeader>
      <div className="pe-8">
        <SheetTitle>{card ? card.issue.title : "Card"}</SheetTitle>
      </div>
      {card ? (
        <SheetDescription>
          <a
            href={card.issue.url}
            target="_blank"
            rel="noreferrer"
            className="me-3 inline-flex items-center gap-1 underline-offset-4 hover:underline"
          >
            {card.issue.identifier}
            <ExternalLinkIcon aria-hidden className="size-3.5" />
          </a>
          {card.state === "closed" ? "Closed" : (stageName ?? "")}
        </SheetDescription>
      ) : null}
    </SheetHeader>
  );
}

function CurrentState({
  scope,
  detail,
  summary,
  stage,
  snapshot,
  editable,
  pending,
  onMove,
  onRunAgain,
}: {
  scope: WorkflowScope;
  detail: BoardCardDetail;
  summary: BoardCardSummary | undefined;
  stage: BoardStage | undefined;
  snapshot: BoardSnapshot | null;
  editable: boolean;
  pending: boolean;
  onMove: (card: BoardCardSummary, stage: BoardStage) => void;
  onRunAgain: (card: BoardCardSummary) => void;
}) {
  const { card } = detail;
  return (
    <section aria-label="Current state" className="flex flex-col gap-3">
      {card.stop ? (
        <div className="flex items-start gap-2 rounded-lg border border-destructive/32 bg-destructive/4 p-3 text-sm">
          <OctagonAlertIcon
            aria-hidden
            className="mt-0.5 size-4 shrink-0 text-destructive-foreground"
          />
          <div className="min-w-0 space-y-1 wrap-anywhere">
            <p className="font-medium">{cardStopLabels[card.stop.reason]}</p>
            <p className="text-muted-foreground">{card.stop.detail}</p>
          </div>
        </div>
      ) : null}
      {summary?.job ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted-foreground">{summary.stop ? "Last job" : "Current job"}</span>
          <BoardJobBadge card={summary} />
          <Link
            to="/workflows/$repositoryId/jobs/$jobId"
            params={{ repositoryId: scope.repositoryId, jobId: summary.job.jobId }}
            className="text-sm underline underline-offset-4"
          >
            Open job
          </Link>
        </div>
      ) : null}
      {editable && summary ? (
        <CardActions
          summary={summary}
          stage={stage}
          targets={snapshot ? moveTargets(snapshot, summary) : []}
          pending={pending}
          onMove={onMove}
          onRunAgain={onRunAgain}
        />
      ) : null}
    </section>
  );
}

function CardActions({
  summary,
  stage,
  targets,
  pending,
  onMove,
  onRunAgain,
}: {
  summary: BoardCardSummary;
  stage: BoardStage | undefined;
  targets: ReadonlyArray<BoardStage>;
  pending: boolean;
  onMove: (card: BoardCardSummary, stage: BoardStage) => void;
  onRunAgain: (card: BoardCardSummary) => void;
}) {
  return (
    <div className="flex flex-wrap gap-2">
      {canRunStageAgain(summary, stage) ? (
        <Button
          size="sm"
          aria-disabled={pending || undefined}
          onClick={() => {
            if (!pending) onRunAgain(summary);
          }}
        >
          Run this stage again
        </Button>
      ) : null}
      <Menu
        onOpenChange={(open, details) => {
          if (open && pending) details.cancel();
        }}
      >
        <MenuTrigger
          render={<Button size="sm" variant="outline" aria-disabled={pending || undefined} />}
        >
          Move to…
        </MenuTrigger>
        <MenuPopup align="start">
          {targets.map((target) => (
            <MenuItem key={target.stageId} onClick={() => onMove(summary, target)}>
              {target.name}
            </MenuItem>
          ))}
        </MenuPopup>
      </Menu>
    </div>
  );
}

function VisitHistory({
  scope,
  visits,
  members,
}: {
  scope: WorkflowScope;
  visits: ReadonlyArray<StageVisit>;
  members: ReadonlyMap<string, RelayOrganizationMember>;
}) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  return (
    <section aria-labelledby="card-history" className="flex flex-col gap-2">
      <h3 id="card-history" className="text-sm font-medium">
        History
      </h3>
      <ol className="flex flex-col divide-y rounded-lg border">
        {visitsNewestFirst(visits).map((visit) => (
          <li key={visit.visitId} className="flex flex-col gap-1.5 p-3 text-sm">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="font-medium">{visit.stageName}</span>
              <time dateTime={visit.enteredAt} className="text-xs text-muted-foreground">
                {formatAbsoluteTimestamp(visit.enteredAt, timestampFormat)}
              </time>
            </div>
            <p className="text-muted-foreground wrap-anywhere">
              {visitEntryLabel(visit.entry, (userId) => memberName(members, userId))}
            </p>
            {visit.jobIds.length > 0 ? (
              <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
                {visit.jobIds.map((jobId, index) => (
                  <Link
                    key={jobId}
                    to="/workflows/$repositoryId/jobs/$jobId"
                    params={{ repositoryId: scope.repositoryId, jobId }}
                    className="underline underline-offset-4"
                  >
                    {visit.jobIds.length > 1 ? `Job ${index + 1}` : "Job"}
                  </Link>
                ))}
              </p>
            ) : null}
            {visit.handoffNote ? <HandoffNote note={visit.handoffNote} /> : null}
          </li>
        ))}
      </ol>
    </section>
  );
}

function HandoffNote({ note }: { note: string }) {
  const [expanded, setExpanded] = useState(false);
  const preview = handoffNotePreview(note);
  return (
    <div className="rounded-md bg-muted/50 p-2 text-xs">
      <p className="font-medium">Handoff note</p>
      <p className="whitespace-pre-wrap wrap-anywhere text-muted-foreground">
        {preview && !expanded ? preview : note}
      </p>
      {preview ? (
        <Button variant="link" size="xs" onClick={() => setExpanded((value) => !value)}>
          {expanded ? "Show less" : "Show the whole note"}
        </Button>
      ) : null}
    </div>
  );
}
