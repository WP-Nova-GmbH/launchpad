import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  boardJobStateLabels,
  boardStage,
  canRunStageAgain,
  cardAction,
  cardJobState,
  cardStopLabels,
  moveTargets,
} from "@t3tools/client-runtime/relay/board";
import type { BoardCardDetail, BoardCardSummary, BoardSnapshot } from "@t3tools/contracts/boards";
import { RelayRepositoryId } from "@t3tools/contracts/relay";
import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Linking, RefreshControl, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppText as Text } from "../../components/AppText";
import { ErrorBanner } from "../../components/ErrorBanner";
import { MaterialButton } from "../../components/MaterialButton";
import { workflowJobsDestination } from "../../lib/adaptive-navigation";
import { SettingsActionRow } from "../settings/components/SettingsActionRow";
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
import { MoveCardMenu } from "./MoveCardMenu";
import { useCardActions, type CardNotice } from "./useCardActions";

type Props = StaticScreenProps<{ repositoryId: string; cardId: string }>;

function CardHeader({ detail, stageName }: { detail: BoardCardDetail; stageName?: string }) {
  const { card } = detail;
  return (
    <View className="gap-1 px-1">
      <Text accessibilityRole="header" className="text-2xl font-t3-bold text-foreground">
        {card.issue.title}
      </Text>
      <Text className="text-sm text-foreground-muted">
        {card.issue.identifier} · {card.state === "closed" ? "Closed" : (stageName ?? "")}
      </Text>
    </View>
  );
}

function CurrentState({
  detail,
  summary,
  snapshot,
  actions,
  onOpenJob,
}: {
  detail: BoardCardDetail;
  summary: BoardCardSummary | undefined;
  snapshot: BoardSnapshot | null;
  actions: ReturnType<typeof useCardActions>;
  onOpenJob: (jobId: string) => void;
}) {
  const { card } = detail;
  const stage = snapshot ? boardStage(snapshot, card.stageId) : undefined;
  const current = summary ?? { ...card, job: null };
  const { job, stop } = current;
  const jobState = cardJobState(current);
  const action = card.state === "open" ? cardAction(current) : null;
  const editable = card.state === "open" && !!summary;
  return (
    <>
      {action ? (
        <Text accessibilityRole="header" className="px-1 text-lg font-t3-bold text-foreground">
          {action}
        </Text>
      ) : null}
      {stop ? <ErrorBanner title={cardStopLabels[stop.reason]} message={stop.detail} /> : null}
      <SettingsSection>
        {job ? (
          <SettingsRow
            icon="arrow.triangle.branch"
            label={stop ? "Last job" : "Current job"}
            {...(jobState ? { value: boardJobStateLabels[jobState] } : {})}
            valuePosition="trailing"
            onPress={() => onOpenJob(job.jobId)}
          />
        ) : null}
        {editable && canRunStageAgain(summary, stage) ? (
          <SettingsActionRow
            icon="arrow.clockwise"
            label="Run this stage again"
            disabled={actions.pending}
            loading={actions.pending}
            onPress={() => actions.runAgain(summary)}
          />
        ) : null}
        {editable && snapshot ? (
          <MoveCardMenu
            targets={moveTargets(snapshot, summary)}
            disabled={actions.pending}
            onMove={(target) => actions.requestMove(summary, target)}
          />
        ) : null}
        <SettingsRow
          icon="link"
          label="Open in Linear"
          onPress={() => void Linking.openURL(card.issue.url)}
        />
      </SettingsSection>
    </>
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
    error: detail?.error ?? board?.error ?? null,
    refreshing,
    refresh,
    refreshCard: () => void stores?.card.refresh(),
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
  const { call, snapshot, summary, value, error, refreshing, refresh } = card;
  const personName = useMemberNames(call);
  const actions = useCardActions(call, card.boardStore, repositoryId, card.refreshCard);
  const openJob = (jobId: string) =>
    navigation.navigate("SettingsSheet", workflowJobsDestination(repositoryId, jobId));

  return (
    <SettingsScreen title="Card">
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
          <ErrorBanner title="Could not load this card" message={error}>
            <MaterialButton label="Retry" onPress={() => void refresh()} />
          </ErrorBanner>
        ) : null}
        {actions.notice ? (
          <Notice notice={actions.notice} onDismiss={actions.dismissNotice} />
        ) : null}
        {call && !value && !error ? <ActivityIndicator /> : null}
        {value ? (
          <>
            <CardHeader
              detail={value}
              stageName={snapshot ? boardStage(snapshot, value.card.stageId)?.name : undefined}
            />
            <CurrentState
              detail={value}
              summary={summary}
              snapshot={snapshot}
              actions={actions}
              onOpenJob={openJob}
            />
            <CardHistory visits={value.visits} personName={personName} onOpenJob={openJob} />
          </>
        ) : null}
      </ScrollView>
    </SettingsScreen>
  );
}
