import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { RelayDb } from "../db.ts";
import { saveBoardIntake } from "../http/BoardsApi.ts";
import * as Boards from "./Boards.ts";
import { setupBoard } from "./test-board.ts";
import { asUser, databaseUrl } from "./test-fixture.ts";
import { cardFor, intakeSource, linearApi, withIntake } from "./test-intake.ts";

const intake = {
  enabled: true,
  grantId: "grant",
  teamId: "team",
  stateId: "todo",
  labelIds: ["agent"],
  inProgressStateId: "doing",
};

const knownStates = new Set(["todo", "doing"]);
const status = (id: unknown) =>
  typeof id === "string" && knownStates.has(id)
    ? { id, name: id, archivedAt: null, team: { id: "team" } }
    : null;

const waiting = {
  id: "waiting",
  identifier: "ENG-1",
  title: "Waiting",
  url: "https://linear.app/team/issue/ENG-1",
  updatedAt: "2026-01-01T00:00:00.000Z",
  archivedAt: null,
  trashed: false,
  team: { id: "team" },
  state: { id: "todo", type: "unstarted" },
  labels: { nodes: [{ id: "agent" }] },
};

const linear = (backfill: () => Response) =>
  linearApi(({ query, variables }) => {
    if (query.includes("BoardIntakeBackfill")) return backfill();
    return Response.json({
      data: {
        organization: { id: "workspace" },
        team: { id: "team", name: "Team", archivedAt: null },
        ...("state" in variables ? { state: status(variables.state) } : {}),
        ...("labels" in variables
          ? {
              labels: {
                nodes: [
                  {
                    id: "agent",
                    name: "agent",
                    archivedAt: null,
                    isGroup: false,
                    team: { id: "team" },
                  },
                ],
                pageInfo: { hasNextPage: false },
              },
            }
          : {}),
      },
    });
  });

const backfillPage = () =>
  Response.json({
    data: {
      organization: { id: "workspace" },
      issues: { nodes: [waiting], pageInfo: { hasNextPage: false, endCursor: null } },
    },
  });

const setup = Effect.gen(function* () {
  yield* setupBoard;
  yield* intakeSource;
  const board = yield* Boards.read("repo");
  if (!board) throw new Error("The board should exist.");
  return board.revision;
});

const backfills = (requests: ReadonlyArray<{ query: string }>) =>
  requests.filter(({ query }) => query.includes("BoardIntakeBackfill")).length;

describe.skipIf(!databaseUrl)("saving board intake (PostgreSQL)", () => {
  it.effect("lets an editor turn intake on and adds cards for issues already waiting", () =>
    withIntake(
      Effect.gen(function* () {
        const revision = yield* setup;
        const api = linear(backfillPage);
        const save = (userId: string, expectedRevision: number, settings = intake) =>
          asUser(userId)(saveBoardIntake("repo", { expectedRevision, intake: settings })).pipe(
            Effect.provide(api.layer),
          );

        expect((yield* Effect.flip(save("developer", revision)))._tag).toBe(
          "RelayTenancyForbiddenError",
        );
        const saved = yield* save("maintainer", revision);
        expect(saved.board?.revision).toBe(revision + 1);
        expect(saved.board?.intake).toMatchObject({
          ...intake,
          workspaceId: "workspace",
          needsGrant: false,
          backfill: { outcome: "done", cards: 1 },
        });
        expect((yield* cardFor("waiting"))?.card.state).toBe("open");

        const narrowed = yield* save("maintainer", revision + 1, { ...intake, labelIds: [] });
        expect(narrowed.board?.intake?.effectiveAfter).toBe(saved.board?.intake?.effectiveAfter);
        expect(backfills(api.requests)).toBe(1);
        expect((yield* Effect.flip(save("maintainer", revision + 1)))._tag).toBe(
          "WorkflowConflictError",
        );

        const off = yield* save("maintainer", revision + 2, { ...intake, enabled: false });
        expect(off.board?.intake).toMatchObject({ enabled: false, effectiveAfter: null });
        yield* save("maintainer", revision + 3);
        expect(backfills(api.requests)).toBe(2);
      }),
    ),
  );

  it.effect("refuses settings Linear or the connection cannot support", () =>
    withIntake(
      Effect.gen(function* () {
        const revision = yield* setup;
        const api = linear(backfillPage);
        const refusal = (settings: typeof intake) =>
          asUser("maintainer")(
            saveBoardIntake("repo", { expectedRevision: revision, intake: settings }),
          ).pipe(Effect.provide(api.layer), Effect.flip);

        expect(yield* refusal({ ...intake, stateId: "missing" })).toMatchObject({
          _tag: "WorkflowInvalidError",
          message: "The selected Linear team, state or labels are unavailable.",
        });
        expect((yield* refusal({ ...intake, grantId: "other" }))._tag).toBe("WorkflowInvalidError");
        const sql = (yield* RelayDb).$client;
        yield* sql`UPDATE relay_workflow_connections SET can_update_issue_status=false`;
        expect((yield* refusal(intake)).message).toMatch(/enable Linear issue status updates/);
        expect((yield* Boards.read("repo"))?.intake).toBeNull();
      }),
    ),
  );

  it.effect("lets an editor turn intake off after its Linear grant is withdrawn", () =>
    withIntake(
      Effect.gen(function* () {
        const revision = yield* setup;
        const api = linear(backfillPage);
        const save = (expectedRevision: number, settings = intake) =>
          asUser("maintainer")(
            saveBoardIntake("repo", { expectedRevision, intake: settings }),
          ).pipe(Effect.provide(api.layer));
        const refused = (settings: typeof intake) =>
          Effect.flip(save(revision + 1, settings)).pipe(Effect.map(({ _tag }) => _tag));
        yield* save(revision);
        expect(yield* refused({ ...intake, enabled: false, stateId: "missing" })).toBe(
          "WorkflowInvalidError",
        );
        const sql = (yield* RelayDb).$client;
        yield* sql`UPDATE relay_workflow_repository_grants SET revoked=true`;
        expect(yield* refused(intake)).toBe("WorkflowInvalidError");
        expect(yield* refused({ ...intake, enabled: false, grantId: "other" })).toBe(
          "WorkflowInvalidError",
        );
        const off = yield* save(revision + 1, { ...intake, enabled: false });
        expect(off.board?.intake).toMatchObject({
          enabled: false,
          workspaceId: "workspace",
          effectiveAfter: null,
        });
        expect((yield* Effect.flip(save(revision + 2)))._tag).toBe("WorkflowInvalidError");
      }),
    ),
  );

  it.effect("keeps intake on when adding cards for waiting issues fails", () =>
    withIntake(
      Effect.gen(function* () {
        const revision = yield* setup;
        const api = linear(() => Response.json({}, { status: 503 }));
        const saved = yield* asUser("maintainer")(
          saveBoardIntake("repo", { expectedRevision: revision, intake }),
        ).pipe(Effect.provide(api.layer));
        expect(saved.board?.intake).toMatchObject({
          enabled: true,
          backfill: { outcome: "failed", cards: 0 },
        });
        expect(yield* cardFor("waiting")).toBeNull();
      }),
    ),
  );
});
