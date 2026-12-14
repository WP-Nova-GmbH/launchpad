import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { boardStage, moveTargets } from "@t3tools/client-runtime/relay/board";
import {
  BOARD_SNAPSHOT_CARD_LIMIT,
  type BoardCardDetail,
  type BoardCardSummary,
  type BoardSnapshot,
  type BoardStage,
} from "@t3tools/contracts/boards";
import { RelayRepositoryId } from "@t3tools/contracts/relay";
import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Linking, RefreshControl, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppText as Text } from "../../components/AppText";
import { ErrorBanner } from "../../components/ErrorBanner";
import { MaterialButton } from "../../components/MaterialButton";
import type { ScreenHeaderMenu } from "../../components/ScreenHeader.types";
import { isPreviousRoute, workflowJobsDestination } from "../../lib/adaptive-navigation";
import { SettingsRow } from "../settings/components/SettingsRow";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import {
  useBoardSession,
  useCardStores,
  useMemberNames,
  usePolledWhileFocused,
} from "./boardRelay";
import { BoardSignIn } from "./BoardSignIn";
import { CardHistory } from "./CardHistory";
import { CardNow } from "./CardNow";
import { useCardActions, type CardNotice } from "./useCardActions";

type Props = StaticScreenProps<{ repositoryId: string; cardId: string }>;

function CardHeader({ detail, stageName }: { detail: BoardCardDetail; stageName?: string }) {
  const { card } = detail;
  return (
    <View className="gap-1 px-1">
      <Text accessibilityRole="header" className="text-2xl font-t3-bold text-foreground">
        {card.issue.title || card.issue.identifier}
      </Text>
      <Text className="text-sm text-foreground-muted">
        {[card.issue.identifier, card.state === "open" ? stageName : undefined]
          .filter(Boolean)
          .join(" · ")}
      </Text>
    </View>
  );
}

function cardMenu(
  card: BoardCardDetail["card"],
  summary: BoardCardSummary | undefined,
  snapshot: BoardSnapshot | null,
  pending: boolean,
  onMove: (summary: BoardCardSummary, stage: BoardStage) => void,
): ScreenHeaderMenu {
  const targets =
    card.state === "open" && summary && snapshot ? moveTargets(snapshot, summary) : [];
  const move =
    summary && targets.length > 0
      ? [
          {
            id: "move-to",
            title: "Move to",
            inline: true,
            items: targets.map((stage) => ({
              id: stage.stageId,
              title: stage.name,
              disabled: pending,
              onPress: () => onMove(summary, stage),
            })),
          },
        ]
      : [];
  return {
    title: "Card actions",
    icon: "ellipsis",
    items: [
      ...move,
      {
        id: "open-in-linear",
        title: "Open in Linear",
        onPress: () => void Linking.openURL(card.issue.url),
      },
    ],
  };
}

function cardActionsProblem(
  summary: BoardCardSummary | undefined,
  snapshot: BoardSnapshot | null,
  boardError: string | null,
) {
  if (summary) return null;
  if (snapshot?.truncated)
    return {
      message: `This board has more than ${BOARD_SNAPSHOT_CARD_LIMIT} open cards and this one is not among the first ${BOARD_SNAPSHOT_CARD_LIMIT}, so it can't be moved or run again here.`,
      retry: false,
    };
  if (snapshot)
    return {
      message: "Could not find this card on its board, so it can't be moved right now.",
      retry: true,
    };
  return boardError
    ? { message: "Could not load this card's stages, so it can't be moved right now.", retry: true }
    : null;
}

function CardActionsProblem({
  summary,
  snapshot,
  boardError,
  refreshing,
  onRetry,
}: {
  summary: BoardCardSummary | undefined;
  snapshot: BoardSnapshot | null;
  boardError: string | null;
  refreshing: boolean;
  onRetry: () => void;
}) {
  const problem = cardActionsProblem(summary, snapshot, boardError);
  if (!problem) return null;
  return (
    <View className="gap-2 px-1">
      <Text className="text-sm text-foreground-muted">{problem.message}</Text>
      {problem.retry ? (
        <View className="flex-row">
          <MaterialButton label="Retry" loading={refreshing} onPress={onRetry} />
        </View>
      ) : null}
    </View>
  );
}

function CardWork({ detail }: { detail: BoardCardDetail }) {
  const workspace = detail.workspace;
  if (!workspace) return null;
  const pullRequest = workspace.pullRequest;
  return (
    <SettingsSection title="Work">
      <SettingsRow icon="arrow.triangle.branch" label={workspace.branch} />
      {pullRequest ? (
        <SettingsRow
          icon="arrow.triangle.pull"
          label={`Pull request #${pullRequest.number}`}
          external
          onPress={() => void Linking.openURL(pullRequest.url)}
        />
      ) : null}
    </SettingsSection>
  );
}

function Notice({ notice, onDismiss }: { notice: CardNotice; onDismiss: () => void }) {
  return (
    <ErrorBanner title={notice.title} message={notice.message} tone={notice.tone}>
      <MaterialButton label="Dismiss" tone="text" onPress={onDismiss} />
    </ErrorBanner>
  );
}

function useBoardCard(repositoryId: RelayRepositoryId, cardId: string) {
  const { call } = useBoardSession();
  const stores = useCardStores(call, repositoryId, cardId);
  const detail = usePolledWhileFocused(stores?.card ?? null);
  const board = usePolledWhileFocused(stores?.board ?? null);
  const [refreshing, setRefreshing] = useState(false);
  const snapshot = board?.value ?? null;
  const summary = snapshot?.cards.find((card) => card.cardId === cardId);
  const revision = summary?.revision;
  const cardStore = stores?.card;
  useEffect(() => {
    if (revision !== undefined) void cardStore?.refresh();
  }, [cardStore, revision]);
  const refresh = async () => {
    setRefreshing(true);
    await Promise.all([stores?.board.refresh(), stores?.card.refresh()]);
    setRefreshing(false);
  };
  return {
    call,
    boardStore: stores?.board ?? null,
    snapshot,
    summary,
    value: detail?.value ?? null,
    stage: snapshot && detail?.value ? boardStage(snapshot, detail.value.card.stageId) : undefined,
    error: detail?.error ?? null,
    boardError: board?.error ?? null,
    refreshing,
    refresh,
    reloadCard: () => stores?.card.invalidate(),
  };
}

export function BoardCardScreen(props: Props) {
  const { cardId } = props.route.params;
  const repositoryId = useMemo(
    () => RelayRepositoryId.make(props.route.params.repositoryId),
    [props.route.params.repositoryId],
  );
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const card = useBoardCard(repositoryId, cardId);
  const { call, snapshot, summary, value, stage, error, refreshing, refresh } = card;
  const personName = useMemberNames(call);
  const actions = useCardActions(call, card.boardStore, repositoryId, card.reloadCard);
  const openJob = (jobId: string) => {
    if (isPreviousRoute(navigation.getState(), "SettingsWorkflowJobs", { repositoryId, jobId }))
      navigation.goBack();
    else navigation.navigate("SettingsSheet", workflowJobsDestination(repositoryId, jobId));
  };

  return (
    <SettingsScreen
      title="Card"
      {...(value
        ? {
            menus: [cardMenu(value.card, summary, snapshot, actions.pending, actions.requestMove)],
          }
        : {})}
    >
      <ScrollView
        alwaysBounceVertical
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        refreshControl={
          call ? (
            <RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} />
          ) : undefined
        }
      >
        {!call ? <BoardSignIn message="Sign in to Launchpad to see this card." /> : null}
        {error ? (
          <ErrorBanner {...(value ? { title: "Could not refresh this card" } : {})} message={error}>
            <MaterialButton label="Retry" onPress={() => void refresh()} />
          </ErrorBanner>
        ) : null}
        {actions.notice ? (
          <Notice notice={actions.notice} onDismiss={actions.dismissNotice} />
        ) : null}
        {call && !value && !error ? <ActivityIndicator /> : null}
        {value ? (
          <>
            <CardHeader detail={value} stageName={stage?.name} />
            <CardNow
              card={value.card}
              summary={summary}
              stage={stage}
              pending={actions.pending}
              onOpenJob={openJob}
              onRunAgain={actions.runAgain}
            />
            {value.card.state === "open" ? (
              <CardActionsProblem
                summary={summary}
                snapshot={snapshot}
                boardError={card.boardError}
                refreshing={refreshing}
                onRetry={() => void refresh()}
              />
            ) : null}
            <CardWork detail={value} />
            <CardHistory visits={value.visits} personName={personName} onOpenJob={openJob} />
          </>
        ) : null}
      </ScrollView>
    </SettingsScreen>
  );
}
