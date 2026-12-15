import type { PgClient } from "@effect/sql-pg/PgClient";
import type { BoardIssue } from "@t3tools/contracts/boards";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { Fragment } from "effect/unstable/sql/Statement";

export const STAGE_INSTRUCTION_LIMIT = 32_000;
export const STAGE_ISSUE_CONTEXT_LIMIT = 16_000;

const NOTES_HEADING = "\n\n## Handoff notes from earlier stages";
const CUT_MARKER = "\n[Cut to fit the instruction limit.]";

export type StageNote = { readonly stageName: string; readonly note: string };

export class StageIssueReader extends Context.Service<
  StageIssueReader,
  {
    readonly read: (card: {
      readonly repositoryId: string;
      readonly issue: BoardIssue;
    }) => Effect.Effect<string>;
  }
>()("launchpad-relay/boards/StageContext/StageIssueReader") {}

const cutTo = (text: string, limit: number) =>
  text.length <= limit ? text : `${text.slice(0, limit - CUT_MARKER.length)}${CUT_MARKER}`;

const noteBlock = ({ stageName, note }: StageNote) => `\n\n### ${stageName}\n${note}`;

const leftOut = (notes: ReadonlyArray<StageNote>) =>
  notes.length === 0
    ? ""
    : `\n\nLeft out to fit the instruction limit: ${notes.map(({ stageName }) => stageName).join(", ")}.`;

const cutBlock = (stage: StageNote, room: number) => {
  const header = noteBlock({ ...stage, note: "" });
  const kept = room - header.length - CUT_MARKER.length;
  return kept > 0 ? `${header}${stage.note.slice(0, kept)}${CUT_MARKER}` : null;
};

export const stageInstruction = (input: {
  readonly issue: string;
  readonly notes: ReadonlyArray<StageNote>;
}) => {
  const issue = cutTo(input.issue, STAGE_ISSUE_CONTEXT_LIMIT);
  if (input.notes.length === 0) return issue;
  let text = `${issue}${NOTES_HEADING}`;
  for (const [index, stage] of input.notes.entries()) {
    const later = leftOut(input.notes.slice(index + 1));
    const whole = noteBlock(stage);
    if (text.length + whole.length + later.length <= STAGE_INSTRUCTION_LIMIT) {
      text += whole;
      continue;
    }
    const partial = cutBlock(stage, STAGE_INSTRUCTION_LIMIT - text.length - later.length);
    return partial === null
      ? `${text}${leftOut(input.notes.slice(index))}`
      : `${text}${partial}${later}`;
  }
  return text;
};

export const cardIssueContext = (issue: BoardIssue) =>
  `Issue ${issue.identifier}: ${issue.title}\nLink: ${issue.url}`;

export const readIssueContext = Effect.fnUntraced(function* (card: {
  readonly repositoryId: string;
  readonly issue: BoardIssue;
}) {
  const reader = yield* Effect.serviceOption(StageIssueReader);
  return Option.isSome(reader) ? yield* reader.value.read(card) : cardIssueContext(card.issue);
});

export const latestResetSequence = (sql: PgClient, cardId: string | Fragment) =>
  sql`COALESCE((SELECT max(reset.sequence) FROM relay_board_stage_visits reset
    WHERE reset.card_id=${cardId} AND reset.entry->>'reset'='true'), 0)`;

export const sinceLastReset = (sql: PgClient, cardId: string) =>
  sql`sequence >= ${latestResetSequence(sql, cardId)}`;

export const readStageNotes = Effect.fnUntraced(function* (sql: PgClient, cardId: string) {
  const rows = yield* sql<StageNote & { stageId: string }>`
    SELECT stage_id AS "stageId", stage_name AS "stageName", handoff_note AS note
    FROM relay_board_stage_visits
    WHERE card_id=${cardId} AND handoff_note IS NOT NULL AND ${sinceLastReset(sql, cardId)}
    ORDER BY left_at IS NULL DESC, left_at DESC, sequence DESC`;
  const seen = new Set<string>();
  return rows.flatMap(({ stageId, stageName, note }) => {
    if (seen.has(stageId)) return [];
    seen.add(stageId);
    return [{ stageName, note }];
  });
});

export const readStageInstruction = Effect.fnUntraced(function* (
  sql: PgClient,
  card: { readonly cardId: string; readonly repositoryId: string; readonly issue: BoardIssue },
) {
  return stageInstruction({
    issue: yield* readIssueContext(card),
    notes: yield* readStageNotes(sql, card.cardId),
  });
});
