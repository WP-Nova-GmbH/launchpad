import type { MenuAction } from "@react-native-menu/menu";
import type { BoardStage } from "@t3tools/contracts/boards";
import { Platform, View } from "react-native";
import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { ControlPillMenu } from "../../components/ControlPill";
import { cn } from "../../lib/cn";

function MoveRow({ disabled }: { disabled: boolean }) {
  return (
    <View
      className={cn(
        "flex-row items-center gap-4",
        Platform.OS === "android" ? "min-h-14 px-4 py-3" : "p-4",
        disabled && "opacity-40",
      )}
    >
      <SymbolView
        name="arrow.right.circle"
        size={Platform.OS === "android" ? 24 : 22}
        tintColorClassName="accent-icon"
        type="monochrome"
        weight="regular"
      />
      <Text
        className={cn(
          "flex-1 text-foreground",
          Platform.OS === "android" ? "text-base" : "text-lg",
        )}
      >
        Move to…
      </Text>
      <SymbolView name="chevron.down" size={14} tintColorClassName="accent-chevron" />
    </View>
  );
}

export function MoveCardMenu({
  targets,
  disabled,
  onMove,
}: {
  targets: ReadonlyArray<BoardStage>;
  disabled: boolean;
  onMove: (stage: BoardStage) => void;
}) {
  if (disabled || targets.length === 0)
    return (
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel="Move to another stage"
        accessibilityState={{ disabled: true }}
      >
        <MoveRow disabled />
      </View>
    );
  const actions = targets.map((stage): MenuAction => ({ id: stage.stageId, title: stage.name }));
  return (
    <ControlPillMenu
      title="Move to"
      actions={actions}
      accessibilityRole="button"
      accessibilityLabel="Move to another stage"
      onPressAction={({ nativeEvent }) => {
        const stage = targets.find(({ stageId }) => stageId === nativeEvent.event);
        if (stage) onMove(stage);
      }}
    >
      <MoveRow disabled={false} />
    </ControlPillMenu>
  );
}
