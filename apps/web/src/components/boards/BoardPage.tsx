import { intakeNotice, type PolledStore } from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import { BOARD_SNAPSHOT_CARD_LIMIT, type BoardSnapshot } from "@t3tools/contracts/boards";
import type { RelayOrganizationMember, RelayRepositorySummary } from "@t3tools/contracts/relay";
import {
  Link,
  useLocation,
  useNavigate,
  useRouter,
  useSearch,
  type HistoryState,
} from "@tanstack/react-router";
import { ArrowLeftIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { WorkflowAlert } from "../workflows/WorkflowAlert";
import { WorkflowPageFrame } from "../workflows/WorkflowPageFrame";
import { WorkflowRepositorySwitcher } from "../workflows/WorkflowRepositoryPicker";
import { useWorkflowClient } from "../workflows/workflowState";
import { BoardEditorGuard } from "./BoardEditorGuard";
import { INTAKE_NODE, type SelectSettings, type SettingsSelection } from "./settingsSelection";
import { BOARD_INTAKE_TARGET, BoardSettings } from "./BoardSettings";
import { BoardLanes } from "./BoardLanes";
import { CardDrawer } from "./CardDrawer";
import { CardWorkspace } from "./CardWorkspace";
import {
  ClosedCards,
  reloadClosedCards,
  useClosedCards,
  type ClosedCardsPager,
} from "./ClosedCards";
import { cardOpenedOnBoard } from "./boardNavigation";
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
type BoardSearch = {
  cardId?: string;
  view?: Exclude<BoardView, "board">;
  node?: string;
  step?: string;
};
type GoOptions = { replace?: boolean; hash?: string; resetScroll?: boolean; state?: HistoryState };

function useBoardRoute(
  repositoryId: WorkflowScope["repositoryId"],
  canEdit: boolean,
  ready: boolean,
) {
  const navigate = useNavigate();
  const router = useRouter();
  const search = useSearch({ from: "/workflows/$repositoryId/" });
  const openedOnBoard = useLocation({
    select: (location) => location.state.cardOpenedOnBoard === true,
  });
  const view: BoardView =
    search.view === "settings" && !canEdit && ready ? "board" : (search.view ?? "board");
  const go = (
    next: BoardSearch,
    { replace = false, hash, resetScroll = true, state }: GoOptions = {},
  ) =>
    void navigate({
      to: "/workflows/$repositoryId",
      params: { repositoryId },
      search: next,
      replace,
      resetScroll,
      ...(state ? { state } : {}),
      ...(hash ? { hash, hashScrollIntoView: false } : {}),
    });
  const openCard = (card: { readonly cardId: string }) =>
    go({ cardId: card.cardId }, { state: cardOpenedOnBoard });
  const closeCard = () =>
    openedOnBoard && router.history.canGoBack()
      ? router.history.back()
      : go(view === "board" ? {} : { view }, { replace: true });
  const select: SelectSettings = ({ node, step }) =>
    navigate({
      to: "/workflows/$repositoryId",
      params: { repositoryId },
      search: { view: "settings", ...(node ? { node } : {}), ...(step ? { step } : {}) },
      replace: true,
      resetScroll: false,
    });
  const selection: SettingsSelection = { node: search.node, step: search.step };
  return { cardId: search.cardId, view, selection, go, select, openCard, closeCard };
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
  const route = useBoardRoute(scope.repositoryId, canEdit, !!snapshot);
  const closed = useClosedCards(scope, call);
  const reload = useBoardReload(store, route.view === "board" ? closed : null, snapshot);
  const lanes = route.view === "board" && snapshot?.board !== null;
  const full = lanes || (route.view === "settings" && !!snapshot?.board);
  return (
    <WorkflowPageFrame width={full ? "full" : "wide"} contentClassName="gap-3 md:pt-3">
      <BoardHeader
        entry={entry}
        repositories={repositories}
        view={route.view}
        canEdit={canEdit}
        hasBoard={!!snapshot?.board}
        refreshing={reload.refreshing}
        onView={(next) => route.go(next === "board" ? {} : { view: next })}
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
      {route.view === "earlier" ? (
        <EarlierRuns key={reload.reloads} scope={scope} call={call} />
      ) : snapshot ? (
        <BoardContent
          scope={scope}
          call={call}
          store={store}
          closed={closed}
          snapshot={snapshot}
          view={route.view}
          actions={actions}
          organizationAdmin={organizationAdmin}
          route={route}
        />
      ) : state.error ? null : (
        <Spinner />
      )}
      {route.cardId ? (
        <CardDrawerContainer
          key={route.cardId}
          scope={scope}
          call={call}
          store={store}
          cardId={route.cardId}
          members={members}
          pending={actions.pendingCardIds.has(route.cardId)}
          organizationAdmin={organizationAdmin}
          onClose={route.closeCard}
          onMove={actions.requestMove}
          onRunAgain={actions.runAgain}
        />
      ) : null}
      {actions.dialog}
      {canEdit ? <BoardEditorGuard scope={scope} /> : null}
    </WorkflowPageFrame>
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
  route,
}: {
  scope: WorkflowScope;
  call: BoardCall;
  store: PolledStore<BoardSnapshot>;
  closed: ClosedCardsPager;
  snapshot: BoardSnapshot;
  view: Exclude<BoardView, "earlier">;
  actions: ReturnType<typeof useCardActions>;
  organizationAdmin: boolean;
  route: ReturnType<typeof useBoardRoute>;
}) {
  if (!snapshot.board)
    return <NoBoard scope={scope} call={call} store={store} canEdit={snapshot.canEdit} />;
  if (view === "settings")
    return (
      <BoardSettings
        scope={scope}
        call={call}
        store={store}
        snapshot={snapshot}
        selection={route.selection}
        onSelect={route.select}
        onTargetHandled={() => void route.select({ node: INTAKE_NODE })}
      />
    );
  return (
    <>
      <BoardNotices
        snapshot={snapshot}
        organizationAdmin={organizationAdmin}
        onSettings={() =>
          route.go({ view: "settings", node: INTAKE_NODE }, { hash: BOARD_INTAKE_TARGET })
        }
      />
      <BoardLanes
        snapshot={snapshot}
        pendingCardIds={actions.pendingCardIds}
        onOpen={route.openCard}
        onMove={actions.requestMove}
        onRunAgain={actions.runAgain}
      />
      <div className="max-w-5xl">
        <ClosedCards closed={closed} openCards={snapshot.cards} onOpen={route.openCard} />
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
    ? "New Linear issues no longer become cards because this repository lost its Linear access. Allow a Linear connection for it again under Workflow sources, then choose that connection in Linear intake settings."
    : "New Linear issues no longer become cards because this repository lost its Linear access. Ask an organization admin to allow a Linear connection for it again, then choose that connection in Linear intake settings.";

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
              Linear intake settings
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
  const closing = useRef(false);
  const retrying = useInFlight();
  useEffect(() => {
    if (revision !== undefined) void cardStore.invalidate();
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
      onClose={() => {
        if (closing.current) return;
        closing.current = true;
        onClose();
      }}
      onMove={onMove}
      onRunAgain={onRunAgain}
      retrying={retrying.busy}
      onRetry={() => retrying.track(() => cardStore.refresh())}
    />
  );
}
