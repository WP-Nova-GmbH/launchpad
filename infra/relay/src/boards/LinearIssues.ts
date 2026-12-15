import { BOARD_SNAPSHOT_CARD_LIMIT } from "@t3tools/contracts/boards";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { RelayDb } from "../db.ts";
import type { BoardIntakeRecord } from "../persistence/boardSchema.ts";
import { shortIssueTitle } from "../workflowEvents/Linear.ts";
import * as Linear from "../workflowSources/Linear.ts";
import * as Sources from "../workflowSources/Sources.ts";
import * as Store from "../workflowSources/Store.ts";
import type { IntakeIssue } from "./CardIntake.ts";

const BACKFILL_PAGE_SIZE = 100;

export const boardConnection = Effect.fn("LinearIssues.boardConnection")(function* (
  repositoryId: string,
) {
  const sql = (yield* RelayDb).$client;
  const [board] = yield* sql<{ intake: BoardIntakeRecord | null }>`
    SELECT intake FROM relay_boards WHERE repository_id=${repositoryId}`;
  if (!board?.intake) return yield* Store.fail("not_found", "This board has no Linear intake.");
  const { connection } = yield* sql.withTransaction(
    Store.authority(repositoryId, board.intake.grantId),
  );
  return { intake: board.intake, connection };
});

const Node = Schema.Struct({ id: Schema.String });
const BackfillPage = Schema.Struct({
  data: Schema.Struct({
    organization: Node,
    issues: Schema.Struct({
      nodes: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          identifier: Schema.String,
          title: Schema.String,
          url: Schema.String,
          updatedAt: Schema.String,
          archivedAt: Schema.NullOr(Schema.String),
          trashed: Schema.optional(Schema.NullOr(Schema.Boolean)),
          team: Node,
          state: Schema.Struct({ id: Schema.String, type: Schema.String }),
          labels: Schema.Struct({ nodes: Schema.Array(Node) }),
        }),
      ),
      pageInfo: Schema.Struct({
        hasNextPage: Schema.Boolean,
        endCursor: Schema.NullOr(Schema.String),
      }),
    }),
  }),
});
const decodeBackfillPage = Schema.decodeUnknownEffect(BackfillPage);

const backfillQuery = `query BoardIntakeBackfill($filter:IssueFilter!,$after:String) {
  organization{id}
  issues(first:${BACKFILL_PAGE_SIZE},after:$after,filter:$filter){
    nodes{id identifier title url updatedAt archivedAt trashed team{id} state{id type}
      labels(first:100){nodes{id}}}
    pageInfo{hasNextPage endCursor}
  }
}`;

const intakeFilter = (intake: BoardIntakeRecord) => ({
  team: { id: { eq: intake.teamId } },
  state: { id: { eq: intake.stateId } },
  ...(intake.labelIds.length > 0
    ? { and: intake.labelIds.map((id) => ({ labels: { some: { id: { eq: id } } } })) }
    : {}),
});

export const searchIntakeIssues = Effect.fn("LinearIssues.searchIntakeIssues")(function* (
  connection: Store.Connection,
  intake: BoardIntakeRecord,
) {
  const issues: Array<IntakeIssue> = [];
  let after: string | null = null;
  do {
    const page: typeof BackfillPage.Type.data = yield* Sources.read(connection, (token) =>
      Linear.graphql(
        token,
        backfillQuery,
        { filter: intakeFilter(intake), after },
        decodeBackfillPage,
      ),
    );
    if (page.organization.id !== connection.workspace_id)
      return yield* Store.fail("workspace_mismatch", "Linear returned a different workspace.");
    for (const node of page.issues.nodes)
      issues.push({
        workspaceId: connection.workspace_id,
        issueId: node.id,
        identifier: node.identifier,
        title: shortIssueTitle(node.title),
        url: node.url,
        teamId: node.team.id,
        stateId: node.state.id,
        stateType: node.state.type,
        labelIds: node.labels.nodes.map(({ id }) => id),
        issueUpdatedAt: DateTime.formatIso(DateTime.makeUnsafe(node.updatedAt)),
        eligible: !node.trashed && !node.archivedAt,
      });
    after = page.issues.pageInfo.hasNextPage ? page.issues.pageInfo.endCursor : null;
  } while (after !== null && issues.length < BOARD_SNAPSHOT_CARD_LIMIT);
  return issues.slice(0, BOARD_SNAPSHOT_CARD_LIMIT);
});
