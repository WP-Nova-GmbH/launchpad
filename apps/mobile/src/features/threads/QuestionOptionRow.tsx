import type { ReactNode } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";

/** One answer choice of an agent question. The caller owns selection. */
export function QuestionOptionRow(props: {
  readonly label: string;
  readonly description?: string | undefined;
  readonly selected: boolean;
  readonly disabled?: boolean | undefined;
  /** Shown under the label, such as a "Recommended" marker. */
  readonly badge?: ReactNode;
  /** Single-choice lists announce their rows as radio buttons. */
  readonly accessibilityRole?: "radio" | undefined;
  readonly onPress: () => void;
}) {
  const description = props.description !== props.label ? props.description : undefined;
  return (
    <Pressable
      accessibilityRole={props.accessibilityRole}
      accessibilityState={
        props.accessibilityRole
          ? { checked: props.selected, disabled: props.disabled ?? false }
          : undefined
      }
      disabled={props.disabled}
      className={cn(
        "min-h-12 w-full rounded-2xl border px-3.5 py-3",
        props.selected ? "border-primary bg-primary/10" : "border-border bg-input",
      )}
      onPress={props.onPress}
    >
      <View className="min-w-0 flex-1 gap-0.5">
        <Text
          className={cn(
            "font-t3-bold text-sm",
            props.selected ? "text-foreground" : "text-foreground-secondary",
          )}
        >
          {props.label}
        </Text>
        {props.badge}
        {description ? (
          <Text className="font-sans text-sm leading-5 text-foreground-muted">{description}</Text>
        ) : null}
      </View>
    </Pressable>
  );
}
