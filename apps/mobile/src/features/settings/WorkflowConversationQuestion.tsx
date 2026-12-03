import { workflowConversationAnswer } from "@t3tools/client-runtime/relay/workflow-responses";
import type { WorkflowInputCheckpoint } from "@t3tools/contracts/workflows";
import { Alert, View } from "react-native";

import { AppText as Text, AppTextInput } from "../../components/AppText";
import { MaterialButton } from "../../components/MaterialButton";
import { StatusPill } from "../../components/StatusPill";
import { QuestionOptionRow } from "../threads/QuestionOptionRow";
import { ReadOnlyMarkdown } from "../threads/SavedConversationMessage";

/**
 * The question a Conversation step parked on. Everyone who can see the run reads it;
 * only `canAnswer` viewers get the choices, own answer and actions.
 */
export function WorkflowConversationQuestion(props: {
  readonly checkpoint: WorkflowInputCheckpoint;
  readonly stepTitle: string | undefined;
  /** Answers already given in this step. */
  readonly round: number;
  readonly atLimit: boolean;
  /** False while a response is in flight, which also hides the answer controls. */
  readonly canAnswer: boolean;
  readonly selected: number | null;
  readonly text: string;
  readonly onSelect: (index: number) => void;
  readonly onChangeText: (text: string) => void;
  readonly onAnswer: () => void;
  readonly onFinish: () => void;
}) {
  const { checkpoint, round } = props;
  const closing = checkpoint.closing === true;
  const answering = props.canAnswer && !props.atLimit;
  const answer = workflowConversationAnswer(checkpoint, props.selected, props.text);
  const ownAnswer = !!props.text.trim();
  const counter = closing
    ? round
      ? `after ${round} question${round === 1 ? "" : "s"}`
      : null
    : `Question ${round + 1}`;
  const endPlanning = () =>
    Alert.alert("End planning now?", "The agent stops asking and the run carries on.", [
      { text: "Keep planning", style: "cancel" },
      { text: "End planning", onPress: props.onFinish },
    ]);
  return (
    <View className="gap-3 px-4 pb-4">
      <Text className="font-t3-bold text-2xs uppercase tracking-[1.1px] text-foreground-secondary">
        {[props.stepTitle, counter].filter(Boolean).join(" · ")}
      </Text>
      {checkpoint.details ? (
        <ReadOnlyMarkdown muted={!closing}>{checkpoint.details}</ReadOnlyMarkdown>
      ) : null}
      <Text
        accessibilityRole="header"
        className="font-t3-bold text-base leading-snug text-foreground"
      >
        {checkpoint.question}
      </Text>
      {props.atLimit ? null : (
        <View accessibilityRole="radiogroup" className="gap-2">
          {checkpoint.options?.map((option, index) => (
            <QuestionOptionRow
              key={option.label}
              accessibilityRole="radio"
              label={option.label}
              description={option.description}
              selected={answering && !ownAnswer && props.selected === index}
              disabled={!answering}
              badge={
                checkpoint.recommended === index ? (
                  <StatusPill
                    size="compact"
                    label="Recommended"
                    pillClassName="mt-1 self-start bg-primary/10"
                    textClassName="text-primary-text"
                  />
                ) : null
              }
              onPress={() => props.onSelect(index)}
            />
          ))}
        </View>
      )}
      {answering ? (
        <>
          <AppTextInput
            accessibilityLabel="Other answer"
            placeholder={closing ? "Tell the agent what’s missing…" : "Other answer…"}
            multiline
            maxLength={8000}
            value={props.text}
            onChangeText={props.onChangeText}
          />
          <MaterialButton
            tone="primary"
            fullWidth
            label={answer && "finish" in answer ? "Carry on" : "Answer"}
            disabled={!answer}
            onPress={answer && "finish" in answer ? props.onFinish : props.onAnswer}
          />
        </>
      ) : null}
      {props.atLimit && props.canAnswer ? (
        <Text className="text-sm text-foreground-muted">
          This conversation reached its answer limit. End planning to carry on.
        </Text>
      ) : null}
      {props.canAnswer && (!closing || props.atLimit) ? (
        <MaterialButton
          tone={props.atLimit ? "primary" : "secondary"}
          fullWidth
          label="End planning now"
          onPress={endPlanning}
        />
      ) : null}
    </View>
  );
}
