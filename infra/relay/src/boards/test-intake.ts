import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { RelayDb } from "../db.ts";
import type { BoardIntakeRecord } from "../persistence/boardSchema.ts";
import { clock, configured, issue, receive } from "../workflowEvents/test-fixture.ts";
import * as Store from "../workflowSources/Store.ts";
import { createConnection } from "../workflowSources/test-fixture.ts";
import * as BoardCardReads from "./BoardCardReads.ts";
import { withStages } from "./test-stage.ts";

export const withIntake = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  withStages(configured(program));

export const allowRepository = Effect.fnUntraced(function* (repositoryId: string, grantId: string) {
  yield* Store.allow(
    repositoryId,
    "admin",
    { grantId, connectionId: "connection", previousGrantId: null },
    "native-app",
  );
  const sql = (yield* RelayDb).$client;
  yield* sql`UPDATE relay_workflow_repository_grants
    SET created_at=${Store.iso((yield* clock) - 10_000)} WHERE grant_id=${grantId}`;
});

export const intakeSource = Effect.gen(function* () {
  yield* createConnection();
  const sql = (yield* RelayDb).$client;
  yield* sql`UPDATE relay_workflow_connections SET activated_at=${Store.iso((yield* clock) - 10_000)},
    viewer_id='launchpad', can_update_issue_status=true`;
  yield* allowRepository("repo", "grant");
});

export const setIntake = Effect.fnUntraced(function* (
  overrides: Partial<BoardIntakeRecord> = {},
  repositoryId = "repo",
) {
  const sql = (yield* RelayDb).$client;
  const record: BoardIntakeRecord = {
    enabled: true,
    grantId: "grant",
    teamId: "team",
    stateId: "todo",
    labelIds: ["agent"],
    inProgressStateId: "doing",
    workspaceId: "workspace",
    effectiveAfter: Store.iso((yield* clock) - 5_000),
    backfill: null,
    ...overrides,
  };
  yield* sql`UPDATE relay_boards SET intake=${sql.json(record)} WHERE repository_id=${repositoryId}`;
});

export const linearIssue = (
  time: number,
  data: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
) =>
  issue(time, {
    action: "update",
    updatedFrom: { stateId: "backlog" },
    ...extra,
    data: {
      ...issue(time).data,
      stateId: "todo",
      labelIds: ["agent"],
      state: { type: "unstarted" },
      ...data,
    },
  });

export const deliver = Effect.fnUntraced(function* (payload: unknown) {
  const response = yield* receive(payload);
  if (response.status !== 200) throw new Error(`The webhook answered ${response.status}.`);
});

export const cardFor = Effect.fnUntraced(function* (issueId: string, repositoryId = "repo") {
  const sql = (yield* RelayDb).$client;
  const [row] = yield* sql<{ cardId: string }>`
    SELECT card_id AS "cardId" FROM relay_board_cards c
    JOIN relay_boards b ON b.board_id=c.board_id
    WHERE b.repository_id=${repositoryId} AND c.issue_id=${issueId}`;
  if (!row) return null;
  return yield* BoardCardReads.readCard(repositoryId, row.cardId);
});

export const cardCount = Effect.gen(function* () {
  const sql = (yield* RelayDb).$client;
  const [row] = yield* sql<{ count: number }>`SELECT count(*)::int AS count FROM relay_board_cards`;
  return row?.count ?? 0;
});

type GraphqlBody = { readonly query: string; readonly variables: Record<string, unknown> };

export const linearApi = (answer: (body: GraphqlBody) => Response) => {
  const requests: Array<GraphqlBody> = [];
  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      if (request.body._tag !== "Uint8Array") throw new Error("Linear requests carry JSON.");
      const body = JSON.parse(new TextDecoder().decode(request.body.body)) as GraphqlBody;
      requests.push(body);
      return Effect.succeed(HttpClientResponse.fromWeb(request, answer(body)));
    }),
  );
  return { layer, requests };
};
