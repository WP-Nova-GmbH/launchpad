import {
  agentRouteChoice,
  reviewRouteOptions,
  selectedReviewRoute,
  type ReviewRouteOption,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowOrigin } from "@t3tools/contracts";
import type { BoardStage } from "@t3tools/contracts/boards";
import type { RelayRepositoryId } from "@t3tools/contracts/relay";
import type { WorkflowRouteOutcome } from "@t3tools/contracts/workflows";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { AppText as Text } from "../../components/AppText";
import { MaterialListRow } from "../../components/MaterialListRow";
import { MaterialRadioIndicator } from "../../components/MaterialRadioIndicator";
import type { BoardCall } from "./boardRelay";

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
  call: BoardCall,
  repositoryId: RelayRepositoryId | undefined,
  job: RoutedJob | null | undefined,
  active: boolean,
): ReviewRoute | null {
  const origin = job?.origin?.kind === "board" ? job.origin : null;
  const key = origin && repositoryId ? `${repositoryId}:${origin.cardId}:${origin.visitId}` : null;
  const [routes, setRoutes] = useState<StageRoutes | null>(null);
  const [choice, setChoice] = useState<{ readonly key: string; readonly stageId: string } | null>(
    null,
  );
  const cardId = origin?.cardId;
  const visitId = origin?.visitId;
  useEffect(() => {
    if (!key || !repositoryId || !cardId || !visitId || !active) return;
    let current = true;
    Promise.all([
      call((client, clerkToken) => client.readBoard({ clerkToken, repositoryId })),
      call((client, clerkToken) => client.readBoardCard({ clerkToken, repositoryId, cardId })),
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
  return {
    options,
    selected: selectedReviewRoute(options, choice?.key === key ? choice.stageId : null),
    loading: loaded === null,
    unavailable: loaded !== null && options.length === 0,
    choose: (stageId) => setChoice({ key, stageId }),
  };
}

const optionNotes = (option: ReviewRouteOption) =>
  [option.isDefault ? "Default" : null, option.chosenByAgent ? "Agent's choice" : null]
    .filter(Boolean)
    .join(" · ") || null;

export function ReviewRouteChoice({ route, disabled }: { route: ReviewRoute; disabled: boolean }) {
  if (route.loading)
    return <Text className="p-4 text-sm text-foreground-muted">Loading routes…</Text>;
  if (route.unavailable)
    return (
      <Text className="p-4 text-sm text-foreground-muted">
        Could not load this stage&apos;s routes. Approving sends the card where the agent chose, or
        to the stage&apos;s default route.
      </Text>
    );
  if (route.options.length === 0) return null;
  return (
    <View accessibilityRole="radiogroup" className="border-t border-border-subtle">
      <Text
        accessibilityRole="header"
        className="px-4 pt-4 pb-1 text-sm font-t3-medium text-foreground"
      >
        After approval, move the card to
      </Text>
      {route.options.map((option) => (
        <MaterialListRow
          key={option.stageId}
          className="bg-grouped-card"
          title={option.name}
          subtitle={optionNotes(option)}
          accessibilityRole="radio"
          accessibilityState={{ checked: route.selected === option.stageId, disabled }}
          disabled={disabled}
          trailing={<MaterialRadioIndicator selected={route.selected === option.stageId} />}
          onPress={() => route.choose(option.stageId)}
        />
      ))}
    </View>
  );
}
