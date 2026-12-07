import {
  agentRouteChoice,
  reviewRouteOptions,
  type ReviewRouteOption,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { BoardStage } from "@t3tools/contracts/boards";
import type { WorkflowRouteOutcome } from "@t3tools/contracts/workflows";
import type { WorkflowOrigin } from "@t3tools/contracts";
import { useEffect, useId, useState } from "react";
import { Badge } from "../ui/badge";
import { Radio, RadioGroup } from "../ui/radio-group";
import type { BoardCall } from "./boardHooks";

type RoutedJob = {
  readonly origin?: WorkflowOrigin | undefined;
  readonly progress?:
    | {
        readonly steps?:
          | ReadonlyArray<{ readonly route?: WorkflowRouteOutcome | undefined }>
          | undefined;
      }
    | null
    | undefined;
};

type StageRoutes = {
  readonly key: string;
  readonly stage: BoardStage | null;
  readonly stages: ReadonlyArray<BoardStage>;
};

export type ReviewRoute = {
  readonly options: ReadonlyArray<ReviewRouteOption>;
  readonly selected: string | null;
  readonly loading: boolean;
  readonly unavailable: boolean;
  readonly choose: (stageId: string) => void;
};

export function useReviewRoute(
  scope: WorkflowScope,
  call: BoardCall,
  job: RoutedJob | null | undefined,
  active: boolean,
): ReviewRoute | null {
  const origin = job?.origin?.kind === "board" ? job.origin : null;
  const key = origin ? `${origin.cardId}:${origin.visitId}` : null;
  const [routes, setRoutes] = useState<StageRoutes | null>(null);
  const [choice, setChoice] = useState<{ readonly key: string; readonly stageId: string } | null>(
    null,
  );
  const { repositoryId } = scope;
  const cardId = origin?.cardId;
  const visitId = origin?.visitId;
  useEffect(() => {
    if (!key || !cardId || !visitId || !active) return;
    let current = true;
    Promise.all([
      call((client, token) => client.readBoard({ clerkToken: token, repositoryId })),
      call((client, token) => client.readBoardCard({ clerkToken: token, repositoryId, cardId })),
    ]).then(
      ([snapshot, detail]) => {
        if (!current) return;
        const stageId = detail.visits.find((visit) => visit.visitId === visitId)?.stageId;
        const stages = snapshot.board?.stages ?? [];
        setRoutes({
          key,
          stage: stages.find((stage) => stage.stageId === stageId) ?? null,
          stages,
        });
      },
      () => {
        if (current) setRoutes({ key, stage: null, stages: [] });
      },
    );
    return () => {
      current = false;
    };
  }, [active, call, cardId, key, repositoryId, visitId]);
  if (!key || !active) return null;
  const loaded = routes?.key === key ? routes : null;
  const options = loaded?.stage
    ? reviewRouteOptions(loaded.stage, loaded.stages, agentRouteChoice(job?.progress?.steps))
    : [];
  const chosen = choice?.key === key ? choice.stageId : null;
  const selected =
    options.find((option) => option.stageId === chosen)?.stageId ??
    options.find((option) => option.isDefault)?.stageId ??
    options[0]?.stageId ??
    null;
  return {
    options,
    selected,
    loading: loaded === null,
    unavailable: loaded !== null && options.length === 0,
    choose: (stageId) => setChoice({ key, stageId }),
  };
}

export function ReviewRouteChoice({ route, disabled }: { route: ReviewRoute; disabled: boolean }) {
  const id = useId();
  if (route.loading) return <p className="text-sm text-muted-foreground">Loading routes…</p>;
  if (route.unavailable)
    return (
      <p className="text-xs text-muted-foreground">
        Could not load this stage&apos;s routes. Approving sends the card where the agent chose, or
        to the stage&apos;s default route.
      </p>
    );
  if (route.options.length === 0) return null;
  return (
    <div className="grid gap-2">
      <p id={id} className="text-sm font-medium">
        After approval, move the card to
      </p>
      <RadioGroup
        aria-labelledby={id}
        value={route.selected}
        disabled={disabled}
        onValueChange={(value) => {
          if (typeof value === "string") route.choose(value);
        }}
      >
        {route.options.map((option) => (
          <label key={option.stageId} className="flex cursor-pointer items-center gap-2 text-sm">
            <Radio value={option.stageId} />
            {option.name}
            {option.isDefault ? (
              <Badge variant="outline" size="sm">
                Default
              </Badge>
            ) : null}
            {option.chosenByAgent ? (
              <Badge variant="info" size="sm">
                Agent&apos;s choice
              </Badge>
            ) : null}
          </label>
        ))}
      </RadioGroup>
    </div>
  );
}
