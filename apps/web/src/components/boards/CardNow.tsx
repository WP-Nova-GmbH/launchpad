import {
  cardNow,
  cardNowActionLabels,
  type CardNowAction,
  type CardNowTone,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { BoardCard, BoardCardJob, BoardStage } from "@t3tools/contracts/boards";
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

type RunAgainControl = { readonly pending: boolean; readonly run: () => void };

export function CardNow({
  scope,
  card,
  job,
  stage,
  runAgain,
}: {
  scope: WorkflowScope;
  card: BoardCard;
  job: BoardCardJob | null;
  stage: BoardStage | undefined;
  runAgain: RunAgainControl | null;
}) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const now = cardNow(card, job, stage);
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
              <NowAction scope={scope} action={now.action} runAgain={runAgain} />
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
  runAgain,
}: {
  scope: WorkflowScope;
  action: CardNowAction;
  runAgain: RunAgainControl | null;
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
  if (!runAgain) return null;
  return (
    <Button
      size="sm"
      aria-disabled={runAgain.pending || undefined}
      onClick={() => {
        if (!runAgain.pending) runAgain.run();
      }}
    >
      {label}
    </Button>
  );
}
