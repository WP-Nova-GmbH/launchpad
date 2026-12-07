import { useNavigation } from "@react-navigation/native";
import {
  attentionCardTitle,
  attentionReason,
  groupAttentionCards,
  type AttentionRepositoryGroup,
} from "@t3tools/client-runtime/relay/board";
import { useMemo, useState } from "react";
import { ActivityIndicator, RefreshControl, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppText as Text } from "../../components/AppText";
import { ErrorBanner } from "../../components/ErrorBanner";
import { MaterialButton } from "../../components/MaterialButton";
import { boardCardDestination } from "../../lib/adaptive-navigation";
import { SettingsRow } from "../settings/components/SettingsRow";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { attentionIcon } from "./attentionIcon";
import { BoardSignIn } from "./BoardSignIn";
import {
  sinceLabel,
  useAttentionStore,
  useBoardSession,
  useMinuteClock,
  usePolledWhileFocused,
} from "./boardRelay";

function RepositoryGroup({
  repository,
  now,
}: {
  repository: AttentionRepositoryGroup;
  now: number;
}) {
  const navigation = useNavigation();
  return (
    <View className="gap-3">
      <Text accessibilityRole="header" className="px-2 text-lg font-t3-bold text-foreground">
        {repository.repositoryName}
      </Text>
      {repository.stages.map((stage) => (
        <SettingsSection key={stage.stageId} title={stage.stageName}>
          {stage.cards.map((card) => (
            <SettingsRow
              key={card.cardId}
              icon={attentionIcon(card)}
              label={attentionCardTitle(card)}
              subtitle={`${attentionReason(card)} · ${sinceLabel(card.since, now)}`}
              onPress={() =>
                navigation.navigate(
                  "SettingsSheet",
                  boardCardDestination(card.repositoryId, card.cardId),
                )
              }
            />
          ))}
        </SettingsSection>
      ))}
    </View>
  );
}

export function NeedsYouScreen() {
  const insets = useSafeAreaInsets();
  const { session } = useBoardSession();
  const store = useAttentionStore(session);
  const state = usePolledWhileFocused(store);
  const now = useMinuteClock();
  const [refreshing, setRefreshing] = useState(false);
  const list = state?.value ?? null;
  const groups = useMemo(() => groupAttentionCards(list?.cards ?? []), [list]);
  const refresh = async () => {
    setRefreshing(true);
    await store?.refresh();
    setRefreshing(false);
  };

  return (
    <SettingsScreen title="Needs you">
      <ScrollView
        alwaysBounceVertical
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        refreshControl={
          store ? (
            <RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} />
          ) : undefined
        }
      >
        {!session ? (
          <BoardSignIn message="Sign in to Launchpad to see cards that need you." />
        ) : null}
        {state?.error ? (
          <ErrorBanner {...(list ? { title: "Could not refresh" } : {})} message={state.error}>
            <MaterialButton label="Retry" onPress={() => void refresh()} />
          </ErrorBanner>
        ) : null}
        {session && !list && state?.pending ? <ActivityIndicator /> : null}
        {list && list.cards.length === 0 ? (
          <Text className="px-2 text-foreground-muted">Nothing needs you right now.</Text>
        ) : null}
        {groups.map((repository) => (
          <RepositoryGroup key={repository.repositoryId} repository={repository} now={now} />
        ))}
        {list?.truncated ? (
          <Text className="px-2 text-sm text-foreground-muted">
            Showing the first {list.cards.length} cards.
          </Text>
        ) : null}
      </ScrollView>
    </SettingsScreen>
  );
}
