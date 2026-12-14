import {
  cardNow,
  cardNowActionLabels,
  type CardNowAction,
  type CardNowTone,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { BoardCard, BoardCardSummary, BoardStage } from "@t3tools/contracts/boards";
import { Link } from "@tanstack/react-router";
import {
  ArchiveIcon,
  BellIcon,
  CircleDashedIcon,
  ClockIcon,
  OctagonAlertIcon,
  PlayIcon,
} from "lucide-react";
import { useClientSettings } from "../../hooks/useSettings";
import { formatAbsoluteTimestamp } from "../../timestampFormat";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";

const toneVariants = {
  attention: "warning",
  active: "info",
  waiting: "default",
  stopped: "error",
  idle: "default",
  closed: "default",
} as const satisfies Record<CardNowTone, string>;

const toneIcons = {
  attention: BellIcon,
  active: PlayIcon,
  waiting: ClockIcon,
  stopped: OctagonAlertIcon,
  idle: CircleDashedIcon,
  closed: ArchiveIcon,
} satisfies Record<CardNowTone, unknown>;

export function CardNow({
  scope,
  card,
  summary,
  stage,
  pending,
  onRunAgain,
}: {
  scope: WorkflowScope;
  card: BoardCard;
  summary: BoardCardSummary | undefined;
  stage: BoardStage | undefined;
  pending: boolean;
  onRunAgain: (card: BoardCardSummary) => void;
}) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const now = cardNow(card, summary?.job ?? null, stage);
  const Icon = toneIcons[now.tone];
  return (
    <section aria-label="Now">
      <Alert variant={toneVariants[now.tone]} controlAlignment="first-line">
        <Icon />
        <AlertTitle role="heading" aria-level={3}>
          {now.title}
        </AlertTitle>
        <AlertDescription>
          {now.detail ? <p className="wrap-anywhere">{now.detail}</p> : null}
          {now.since ? (
            <time dateTime={now.since} className="text-xs">
              {formatAbsoluteTimestamp(now.since, timestampFormat)}
            </time>
          ) : null}
          {now.action ? (
            <div className="pt-1">
              <NowAction
                scope={scope}
                action={now.action}
                summary={summary}
                pending={pending}
                onRunAgain={onRunAgain}
              />
            </div>
          ) : null}
        </AlertDescription>
      </Alert>
    </section>
  );
}

function NowAction({
  scope,
  action,
  summary,
  pending,
  onRunAgain,
}: {
  scope: WorkflowScope;
  action: CardNowAction;
  summary: BoardCardSummary | undefined;
  pending: boolean;
  onRunAgain: (card: BoardCardSummary) => void;
}) {
  const label = cardNowActionLabels[action.kind];
  if (action.kind !== "run_again")
    return (
      <Button
        size="sm"
        render={
          <Link
            to="/workflows/$repositoryId/jobs/$jobId"
            params={{ repositoryId: scope.repositoryId, jobId: action.jobId }}
          />
        }
      >
        {label}
      </Button>
    );
  if (!summary) return null;
  return (
    <Button
      size="sm"
      aria-disabled={pending || undefined}
      onClick={() => {
        if (!pending) onRunAgain(summary);
      }}
    >
      {label}
    </Button>
  );
}
