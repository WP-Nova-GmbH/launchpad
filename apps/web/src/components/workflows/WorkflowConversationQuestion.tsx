import type { WorkflowInputCheckpoint } from "@t3tools/contracts/workflows";
import { BotIcon } from "lucide-react";
import { useId, type Ref } from "react";
import ChatMarkdown from "../ChatMarkdown";
import { UserInputOptionButton } from "../chat/UserInputOptionButton";
import { Badge } from "../ui/badge";
import { Textarea } from "../ui/textarea";
import type { WorkflowConversationChoice } from "./workflowConversation";

/**
 * A Conversation question: the agent's message, its question and the answers to pick from.
 * Without `answer` it only shows what was asked.
 */
export function WorkflowConversationQuestion({
  checkpoint,
  answer,
  draftRef,
}: {
  checkpoint: WorkflowInputCheckpoint;
  answer?:
    | {
        choice: WorkflowConversationChoice;
        draft: string;
        onChoose: (choice: WorkflowConversationChoice) => void;
        onDraftChange: (text: string) => void;
      }
    | undefined;
  draftRef?: Ref<HTMLTextAreaElement> | undefined;
}) {
  const questionId = useId();
  const options = checkpoint.options ?? [];
  return (
    <div className="space-y-3">
      {checkpoint.details ? (
        <div className="flex min-w-0 items-start gap-2.5">
          <span className="grid size-6.5 shrink-0 place-items-center rounded-lg bg-(--run-accent-bg) text-(--run-accent)">
            <BotIcon aria-hidden className="size-4" />
          </span>
          <div className="min-w-0 flex-1 text-sm">
            <ChatMarkdown text={checkpoint.details} cwd={undefined} headingLevelOffset={2} />
          </div>
        </div>
      ) : null}
      <p id={questionId} className="text-sm font-semibold">
        {checkpoint.question}
      </p>
      {options.length ? (
        <div
          role="group"
          aria-labelledby={questionId}
          className="space-y-0.5"
          onKeyDown={(event) => {
            const index = Number.parseInt(event.key, 10) - 1;
            if (!answer || event.metaKey || event.ctrlKey || event.altKey || !options[index])
              return;
            event.preventDefault();
            answer.onChoose(index);
          }}
        >
          {options.map((option, index) => (
            <UserInputOptionButton
              key={option.value ?? option.label}
              option={option}
              selected={answer?.choice === index}
              shortcutKey={answer ? index + 1 : null}
              disabled={!answer}
              aria-pressed={answer ? answer.choice === index : undefined}
              badge={
                index === checkpoint.recommended ? (
                  <Badge variant="info" size="sm">
                    Recommended
                  </Badge>
                ) : undefined
              }
              onClick={() => answer?.onChoose(index)}
            />
          ))}
        </div>
      ) : null}
      {answer ? (
        <div className="space-y-1">
          <Textarea
            ref={draftRef}
            rows={2}
            maxLength={8000}
            aria-label={options.length ? "Other answer" : undefined}
            aria-labelledby={options.length ? undefined : questionId}
            placeholder={
              checkpoint.closing
                ? "Tell the agent what’s missing…"
                : options.length
                  ? "Other answer…"
                  : "Your answer…"
            }
            value={answer.draft}
            onFocus={() => {
              if (answer.draft.trim()) answer.onChoose("other");
            }}
            onChange={(event) => answer.onDraftChange(event.target.value)}
          />
          {answer.draft.trim() && answer.choice !== "other" ? (
            <p className="text-xs text-muted-foreground">Not sent while an option is chosen.</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
