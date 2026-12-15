/**
 * The question protocol of Conversation steps.
 *
 * A Conversation step is an Agent step that ends every turn with one fenced
 * `workflow-question` block. The runner reads the turn's last block and parks
 * the run at an input checkpoint. Reading a block works the same for every
 * provider; native question tools would block the turn or be answered by the
 * supervisor instead of a person.
 */
import { NonNegativeInt, TrimmedNonEmptyString } from "@t3tools/contracts";
import { Option, Schema } from "effect";
import {
  WORKFLOW_CONVERSATION_DETAILS_LIMIT,
  WORKFLOW_CONVERSATION_OPTION_LIMIT,
  WORKFLOW_CONVERSATION_REASON_LIMIT,
} from "@t3tools/contracts/workflows";

const QuestionBlock = Schema.Union([
  Schema.Struct({ finished: Schema.Literal(true) }),
  Schema.Struct({
    question: TrimmedNonEmptyString.check(Schema.isMaxLength(2_000)),
    options: Schema.Array(
      Schema.Struct({
        label: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
        description: Schema.optional(Schema.String.check(Schema.isMaxLength(1_000))),
      }),
    ).check(
      Schema.isMinLength(2),
      Schema.isMaxLength(WORKFLOW_CONVERSATION_OPTION_LIMIT),
      // An answer is sent as the chosen label, so labels must tell options apart.
      Schema.makeFilter(
        (options) => new Set(options.map((option) => option.label)).size === options.length,
      ),
    ),
    recommended: Schema.optional(NonNegativeInt),
  }),
]);
const decodeQuestionBlock = Schema.decodeUnknownOption(Schema.fromJsonString(QuestionBlock));

export type WorkflowQuestion =
  | { readonly kind: "finished"; readonly details: string | null }
  | {
      readonly kind: "question";
      readonly details: string | null;
      readonly question: string;
      readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>;
      readonly recommended: number | null;
    }
  | { readonly kind: "free_text"; readonly details: string | null };

const blockPattern = /^```workflow-question[^\S\n]*\n([\s\S]*?)^```[^\S\n]*$/gm;

/** Keeps the end of long text, where the agent's latest point usually is. */
const tail = (text: string, limit: number) => {
  const trimmed = text.trim();
  if (!trimmed) return null;
  return trimmed.length <= limit ? trimmed : `…${trimmed.slice(-(limit - 1))}`;
};

const lastBlock = (text: string) => [...text.matchAll(blockPattern)].at(-1);

/**
 * The text a turn's question is read from: its assistant messages from the last one
 * holding a question block on, so a note the agent adds after asking stays with the
 * question. Without a block, only the final message is shown.
 */
export function workflowQuestionText(messages: ReadonlyArray<string>) {
  const start = messages.findLastIndex((text) => lastBlock(text) !== undefined);
  return messages.slice(start < 0 ? -1 : start).join("\n\n") || null;
}

/**
 * Read the question out of a Conversation turn's text. Fails closed: without a
 * valid last block, the text is shown as free text and nobody can mistake it for
 * "planning is finished".
 */
export function parseWorkflowQuestion(text: string | null): WorkflowQuestion {
  const message = text ?? "";
  const block = lastBlock(message);
  const decoded = block ? decodeQuestionBlock(block[1]) : Option.none();
  if (!block || Option.isNone(decoded))
    return { kind: "free_text", details: tail(message, WORKFLOW_CONVERSATION_DETAILS_LIMIT) };
  const details = tail(
    [message.slice(0, block.index), message.slice(block.index + block[0].length)]
      .map((part) => part.trim())
      .filter(Boolean)
      .join("\n\n"),
    WORKFLOW_CONVERSATION_DETAILS_LIMIT,
  );
  const value = decoded.value;
  if ("finished" in value) return { kind: "finished", details };
  return {
    kind: "question",
    details,
    question: value.question,
    options: value.options.map((option) => ({
      label: option.label,
      description: option.description?.trim() ?? "",
    })),
    recommended:
      value.recommended !== undefined && value.recommended < value.options.length
        ? value.recommended
        : null,
  };
}

/** Why the agent ended a Conversation step on its own, as shown in the run. */
export const workflowQuestionSkipReason = (details: string | null) =>
  tail(details ?? "", WORKFLOW_CONVERSATION_REASON_LIMIT) ?? "The agent had no questions.";

export const WORKFLOW_FREE_TEXT_QUESTION = "Reply to the agent.";

export const workflowClosingQuestion = (nextStepTitle: string | undefined) =>
  nextStepTitle
    ? `Planning looks finished. Carry on to “${nextStepTitle}”?`
    : "Planning looks finished. Carry on?";

const block = (json: string) => ["```workflow-question", json, "```"].join("\n");

/** Appended to every Conversation prompt, outside the supervisor's task text. */
export function workflowConversationProtocol(round: number) {
  return [
    round === 0
      ? "This step is a conversation with a person. Ask one question per turn, then stop and wait for the answer. Never use interactive question tools; they cannot reach anyone here."
      : "Continue the conversation. If the person wants to keep planning, find out what is still open.",
    "End your final message of the turn with exactly one fenced block like this, and put it in no other message:",
    block(
      '{"question": "Should the export include archived rows?", "options": [{"label": "No, export what the table shows", "description": "Totals match the table."}, {"label": "Yes, always include them", "description": "Complete, but totals differ."}], "recommended": 0}',
    ),
    "Give 2 to 4 short options with different labels and the index of the one you recommend. The person can also write their own answer.",
    "When nothing is left to ask, summarize what was decided above the block and end with:",
    block('{"finished": true}'),
    "The person then decides whether planning is finished.",
  ].join("\n\n");
}
