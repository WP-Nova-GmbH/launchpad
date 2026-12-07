import { intakeNotice, type PolledStore } from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import {
  BOARD_SNAPSHOT_CARD_LIMIT,
  type Board,
  type BoardSnapshot,
} from "@t3tools/contracts/boards";
import type { RelayOrganizationMember, RelayRepositorySummary } from "@t3tools/contracts/relay";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { ArrowLeftIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { WorkflowAlert } from "../workflows/WorkflowAlert";
import { WorkflowRepositorySwitcher } from "../workflows/WorkflowRepositoryPicker";
import { useWorkflowClient } from "../workflows/workflowState";
import { BoardEditor } from "./BoardEditor";
import { BoardEditorGuard } from "./BoardEditorGuard";
import { BoardIntakeSettings } from "./BoardIntakeSettings";
import { BoardLanes } from "./BoardLanes";
import { CardDrawer } from "./CardDrawer";
import { CardWorkspace } from "./CardWorkspace";
import {
  ClosedCards,
  reloadClosedCards,
  useClosedCards,
  type ClosedCardsPager,
} from "./ClosedCards";
import { NoBoard } from "./CreateBoard";
import { EarlierRuns } from "./EarlierRuns";
import {
  useBoardCardStore,
  useBoardStore,
  useInFlight,
  useOrganizationMembers,
  usePolled,
  type BoardCall,
} from "./boardHooks";
import { RetryButton } from "./RetryButton";
import { useCardActions } from "./useCardActions";

type BoardView = "board" | "settings" | "earlier";
type BoardSearch = { cardId?: string; view?: Exclude<BoardView, "board"> };

function useBoardRoute(
  repositoryId: WorkflowScope["repositoryId"],
  canEdit: boolean,
  ready: boolean,
) {
  const navigate = useNavigate();
  const search = useSearch({ from: "/workflows/$repositoryId/" });
  const view: BoardView =
    search.view === "settings" && !canEdit && ready ? "board" : (search.view ?? "board");
  const go = (next: BoardSearch, { replace = false } = {}) =>
    void navigate({
      to: "/workflows/$repositoryId",
      params: { repositoryId },
      search: next,
      replace,
    });
  return { cardId: search.cardId, view, go };
}

export function BoardPage({
  scope,
  entry,
  repositories,
  organizationAdmin,
}: {
  scope: WorkflowScope;
  entry: RelayRepositorySummary;
  repositories: ReadonlyArray<RelayRepositorySummary>;
  organizationAdmin: boolean;
}) {
  const call = useWorkflowClient(scope);
  const store = useBoardStore(scope, call);
  const state = usePolled(store);
  const members = useOrganizationMembers(call);
  const actions = useCardActions({ scope, call, store });
  const snapshot = state.value;
  const canEdit = snapshot?.canEdit === true && !!snapshot.board;
  const { cardId, view, go } = useBoardRoute(scope.repositoryId, canEdit, !!snapshot);
  const closed = useClosedCards(scope, call);
  const reload = useBoardReload(store, view === "board" ? closed : null, snapshot);
  return (
    <>
      <BoardHeader
        entry={entry}
        repositories={repositories}
        view={view}
        canEdit={canEdit}
        hasBoard={!!snapshot?.board}
        refreshing={reload.refreshing}
        onView={(next) => go(next === "board" ? {} : { view: next })}
        onRefresh={reload.refresh}
      />
      {state.error ? (
        <BoardLoadError
          error={state.error}
          stale={!!snapshot}
          retrying={reload.retrying}
          onRetry={reload.retry}
        />
      ) : null}
      {view === "earlier" ? (
        <div className="max-w-5xl">
          <EarlierRuns key={reload.reloads} scope={scope} call={call} />
        </div>
      ) : snapshot ? (
        <BoardContent
          scope={scope}
          call={call}
          store={store}
          closed={closed}
          snapshot={snapshot}
          view={view}
          actions={actions}
          organizationAdmin={organizationAdmin}
          go={go}
        />
      ) : state.error ? null : (
        <Spinner />
      )}
      {cardId ? (
        <CardDrawerContainer
          key={cardId}
          scope={scope}
          call={call}
          store={store}
          cardId={cardId}
          members={members}
          pending={actions.pendingCardIds.has(cardId)}
          organizationAdmin={organizationAdmin}
          onClose={() => go(view === "board" ? {} : { view }, { replace: true })}
          onMove={actions.requestMove}
          onRunAgain={actions.runAgain}
        />
      ) : null}
      {actions.dialog}
      {canEdit ? <BoardEditorGuard scope={scope} /> : null}
    </>
  );
}

function useBoardReload(
  store: PolledStore<BoardSnapshot>,
  closed: ClosedCardsPager | null,
  snapshot: BoardSnapshot | null,
) {
  const [reloads, setReloads] = useState(0);
  const refreshing = useInFlight();
  const retrying = useInFlight();
  return {
    reloads,
    refreshing: refreshing.busy,
    retrying: retrying.busy,
    refresh: () => {
      setReloads((count) => count + 1);
      refreshing.track(() =>
        Promise.all([
          store.refresh(),
          closed ? reloadClosedCards(closed, snapshot?.cards ?? []) : undefined,
        ]),
      );
    },
    retry: () => retrying.track(() => store.refresh()),
  };
}

function BoardLoadError({
  error,
  stale,
  retrying,
  onRetry,
}: {
  error: string;
  stale: boolean;
  retrying: boolean;
  onRetry: () => void;
}) {
  return (
    <WorkflowAlert
      title="Could not load the board"
      variant={stale ? "warning" : "error"}
      actions={<RetryButton busy={retrying} onRetry={onRetry} />}
    >
      {error}
      {stale ? " Showing the last loaded board." : null}
    </WorkflowAlert>
  );
}

function BoardContent({
  scope,
  call,
  store,
  closed,
  snapshot,
  view,
  actions,
  organizationAdmin,
  go,
}: {
  scope: WorkflowScope;
  call: BoardCall;
  store: PolledStore<BoardSnapshot>;
  closed: ClosedCardsPager;
  snapshot: BoardSnapshot;
  view: Exclude<BoardView, "earlier">;
  actions: ReturnType<typeof useCardActions>;
  organizationAdmin: boolean;
  go: (search: BoardSearch) => void;
}) {
  if (!snapshot.board)
    return (
      <div className="max-w-5xl">
        <NoBoard scope={scope} call={call} store={store} canEdit={snapshot.canEdit} />
      </div>
    );
  if (view === "settings")
    return (
      <div className="max-w-5xl">
        <BoardSettings scope={scope} call={call} store={store} snapshot={snapshot} />
      </div>
    );
  return (
    <>
      <BoardNotices
        snapshot={snapshot}
        organizationAdmin={organizationAdmin}
        onSettings={() => go({ view: "settings" })}
      />
      <BoardLanes
        snapshot={snapshot}
        pendingCardIds={actions.pendingCardIds}
        onOpen={(card) => go({ cardId: card.cardId })}
        onMove={actions.requestMove}
        onRunAgain={actions.runAgain}
      />
      <div className="max-w-5xl">
        <ClosedCards
          closed={closed}
          openCards={snapshot.cards}
          onOpen={(card) => go({ cardId: card.cardId })}
        />
      </div>
    </>
  );
}

function BoardHeader({
  entry,
  repositories,
  view,
  canEdit,
  hasBoard,
  refreshing,
  onView,
  onRefresh,
}: {
  entry: RelayRepositorySummary;
  repositories: ReadonlyArray<RelayRepositorySummary>;
  view: BoardView;
  canEdit: boolean;
  hasBoard: boolean;
  refreshing: boolean;
  onView: (view: BoardView) => void;
  onRefresh: () => void;
}) {
  const navigate = useNavigate();
  return (
    <>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button
          variant="ghost"
          size="sm"
          render={<Link to="/workflows" activeOptions={{ exact: true }} />}
        >
          <ArrowLeftIcon aria-hidden />
          Repositories
        </Button>
        <div className="w-fit min-w-0 max-w-full">
          <WorkflowRepositorySwitcher
            current={entry}
            repositories={repositories}
            inline
            onSelect={(repositoryId) =>
              void navigate({ to: "/workflows/$repositoryId", params: { repositoryId } })
            }
          />
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b pb-2">
        <BoardViewSwitch
          view={view}
          canEdit={canEdit}
          hasBoard={hasBoard}
          refreshing={refreshing}
          onView={onView}
          onRefresh={onRefresh}
        />
      </div>
    </>
  );
}

function BoardViewSwitch({
  view,
  canEdit,
  hasBoard,
  refreshing,
  onView,
  onRefresh,
}: {
  view: BoardView;
  canEdit: boolean;
  hasBoard: boolean;
  refreshing: boolean;
  onView: (view: BoardView) => void;
  onRefresh: () => void;
}) {
  const views: ReadonlyArray<readonly [BoardView, string]> = hasBoard
    ? [
        ["board", "Cards"],
        ["earlier", "Earlier runs"],
        ...(canEdit ? ([["settings", "Settings"]] as const) : []),
      ]
    : [
        ["board", "Board"],
        ["earlier", "Earlier runs"],
      ];
  return (
    <>
      <div className="flex flex-wrap items-center gap-1">
        {views.map(([value, label]) => (
          <Button
            key={value}
            size="sm"
            variant={value === view ? "secondary" : "ghost"}
            aria-pressed={value === view}
            onClick={() => onView(value)}
          >
            {label}
          </Button>
        ))}
      </div>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Refresh board"
              aria-disabled={refreshing || undefined}
              onClick={() => {
                if (!refreshing) onRefresh();
              }}
            />
          }
        >
          <RefreshIcon refreshing={refreshing} />
        </TooltipTrigger>
        <TooltipPopup>Refresh board</TooltipPopup>
      </Tooltip>
    </>
  );
}

const lostAccessNotice = (organizationAdmin: boolean) =>
  organizationAdmin
    ? "New Linear issues no longer become cards because this repository lost its Linear access. Allow a Linear connection for it again under Workflow sources, then choose that connection in Intake settings."
    : "New Linear issues no longer become cards because this repository lost its Linear access. Ask an organization admin to allow a Linear connection for it again, then choose that connection in Intake settings.";

function BoardNotices({
  snapshot,
  organizationAdmin,
  onSettings,
}: {
  snapshot: BoardSnapshot;
  organizationAdmin: boolean;
  onSettings: () => void;
}) {
  const intake = intakeNotice(snapshot);
  return (
    <>
      {snapshot.truncated ? (
        <WorkflowAlert title="Some cards are not shown" variant="info">
          This board has more than {BOARD_SNAPSHOT_CARD_LIMIT} open cards. Only the first{" "}
          {BOARD_SNAPSHOT_CARD_LIMIT} are shown.
        </WorkflowAlert>
      ) : null}
      {intake ? (
        <WorkflowAlert
          title={
            intake === "missing"
              ? "Intake is not set up"
              : intake === "needs_grant"
                ? "Intake lost its Linear access"
                : "Intake is off"
          }
          variant={intake === "needs_grant" ? "warning" : "info"}
          announce={false}
          actions={
            <Button variant="outline" size="sm" onClick={onSettings}>
              Intake settings
            </Button>
          }
        >
          {intake === "needs_grant"
            ? lostAccessNotice(organizationAdmin)
            : "New Linear issues do not become cards until intake is on."}
        </WorkflowAlert>
      ) : null}
    </>
  );
}

function BoardSettings({
  scope,
  call,
  store,
  snapshot,
}: {
  scope: WorkflowScope;
  call: BoardCall;
  store: PolledStore<BoardSnapshot>;
  snapshot: BoardSnapshot;
}) {
  const { board } = snapshot;
  if (!board) return null;
  return (
    <div className="flex flex-col gap-8">
      <section aria-labelledby="board-stages-settings" className="flex flex-col gap-3">
        <h2 id="board-stages-settings" className="text-base font-semibold">
          Stages
        </h2>
        <BoardEditor scope={scope} call={call} store={store} board={board} cards={snapshot.cards} />
      </section>
      <section aria-labelledby="board-intake-settings" className="flex flex-col gap-3">
        <div className="space-y-1">
          <h2 id="board-intake-settings" className="text-base font-semibold">
            Intake
          </h2>
          <p className="text-sm text-muted-foreground">
            Linear issues that match become cards in the landing stage.
          </p>
        </div>
        <BoardIntakeSettings scope={scope} call={call} store={store} board={board} />
      </section>
      {board.leftOutWorkflows?.length ? (
        <LeftOutWorkflows workflows={board.leftOutWorkflows} />
      ) : null}
    </div>
  );
}

function LeftOutWorkflows({ workflows }: { workflows: NonNullable<Board["leftOutWorkflows"]> }) {
  return (
    <section aria-labelledby="board-left-out-workflows" className="flex flex-col gap-3">
      <div className="space-y-1">
        <h2 id="board-left-out-workflows" className="text-base font-semibold">
          Workflows left out
        </h2>
        <p className="text-sm text-muted-foreground">
          These workflows did not become stages when this board was created.
        </p>
      </div>
      <ul className="flex flex-col divide-y rounded-lg border">
        {workflows.map((workflow) => (
          <li
            key={`${workflow.name}:${workflow.reason}`}
            className="flex flex-col gap-0.5 px-3 py-2 text-sm"
          >
            <span className="font-medium">{workflow.name}</span>
            <span className="text-muted-foreground">{workflow.reason}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function CardDrawerContainer({
  scope,
  call,
  store,
  cardId,
  members,
  pending,
  organizationAdmin,
  onClose,
  onMove,
  onRunAgain,
}: {
  scope: WorkflowScope;
  call: BoardCall;
  store: PolledStore<BoardSnapshot>;
  cardId: string;
  members: ReadonlyMap<string, RelayOrganizationMember>;
  pending: boolean;
  organizationAdmin: boolean;
  onClose: () => void;
  onMove: Parameters<typeof CardDrawer>[0]["onMove"];
  onRunAgain: Parameters<typeof CardDrawer>[0]["onRunAgain"];
}) {
  const cardStore = useBoardCardStore(scope, call, cardId);
  const detail = usePolled(cardStore);
  const snapshot = usePolled(store).value;
  const revision = snapshot?.cards.find((card) => card.cardId === cardId)?.revision;
  useEffect(() => {
    if (revision !== undefined) void cardStore.refresh();
  }, [cardStore, revision]);
  return (
    <CardDrawer
      scope={scope}
      open
      detail={detail}
      snapshot={snapshot}
      members={members}
      pending={pending}
      workspace={
        detail.value ? (
          <CardWorkspace
            scope={scope}
            detail={detail.value}
            organizationAdmin={organizationAdmin}
          />
        ) : null
      }
      onClose={onClose}
      onMove={onMove}
      onRunAgain={onRunAgain}
      onRetry={() => void cardStore.refresh()}
    />
  );
}
