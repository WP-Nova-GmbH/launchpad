import {
  cardNow,
  cardNowActionLabels,
  type CardNowAction,
  type CardNowTone,
} from "@t3tools/client-runtime/relay/board";
import type { BoardCard, BoardCardSummary, BoardStage } from "@t3tools/contracts/boards";
import { View } from "react-native";
import { SymbolView, type AppSymbolName } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { MaterialButton } from "../../components/MaterialButton";
import { cn } from "../../lib/cn";

const toneIcons: Record<CardNowTone, AppSymbolName> = {
  attention: "bell.badge",
  active: "play",
  waiting: "clock",
  stopped: "exclamationmark.circle",
  idle: "circle",
  closed: "archivebox",
};

const quietTone = {
  box: "border-border-subtle bg-subtle",
  text: "text-foreground",
  icon: "accent-icon-muted",
};

const toneStyles: Record<CardNowTone, typeof quietTone> = {
  attention: {
    box: "border-warning-border bg-warning",
    text: "text-warning-foreground",
    icon: "accent-warning-foreground",
  },
  stopped: {
    box: "border-danger-border bg-danger",
    text: "text-danger-foreground",
    icon: "accent-danger-foreground",
  },
  active: quietTone,
  waiting: quietTone,
  idle: quietTone,
  closed: quietTone,
};

function NowAction({
  action,
  summary,
  pending,
  onOpenJob,
  onRunAgain,
}: {
  action: CardNowAction;
  summary: BoardCardSummary | undefined;
  pending: boolean;
  onOpenJob: (jobId: string) => void;
  onRunAgain: (card: BoardCardSummary) => void;
}) {
  if (action.kind === "run_again")
    return (
      <MaterialButton
        label={cardNowActionLabels.run_again}
        tone="primary"
        disabled={!summary || pending}
        loading={pending}
        onPress={() => {
          if (summary) onRunAgain(summary);
        }}
      />
    );
  return (
    <MaterialButton
      label={cardNowActionLabels[action.kind]}
      tone="primary"
      onPress={() => onOpenJob(action.jobId)}
    />
  );
}

export function CardNow({
  card,
  summary,
  stage,
  pending,
  onOpenJob,
  onRunAgain,
}: {
  card: BoardCard;
  summary: BoardCardSummary | undefined;
  stage: BoardStage | undefined;
  pending: boolean;
  onOpenJob: (jobId: string) => void;
  onRunAgain: (card: BoardCardSummary) => void;
}) {
  const now = cardNow(card, summary?.job ?? null, stage);
  const style = toneStyles[now.tone];
  return (
    <View className={cn("flex-row gap-3 rounded-2xl border px-3.5 py-3", style.box)}>
      <SymbolView
        name={toneIcons[now.tone]}
        size={18}
        tintColorClassName={style.icon}
        type="monochrome"
        weight="regular"
      />
      <View className="flex-1 gap-1">
        <Text accessibilityRole="header" className={cn("font-t3-medium", style.text)}>
          {now.title}
        </Text>
        {now.detail ? <Text className={cn("text-sm", style.text)}>{now.detail}</Text> : null}
        {now.since ? (
          <Text className="text-xs text-foreground-muted">
            {new Date(now.since).toLocaleString()}
          </Text>
        ) : null}
        {now.action ? (
          <View className="flex-row pt-1">
            <NowAction
              action={now.action}
              summary={summary}
              pending={pending}
              onOpenJob={onOpenJob}
              onRunAgain={onRunAgain}
            />
          </View>
        ) : null}
      </View>
    </View>
  );
}
