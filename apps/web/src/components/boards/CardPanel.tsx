import {
  boardStage,
  cardRouteTrail,
  moveTargets,
  type PolledState,
  type PolledStore,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type {
  BoardCard,
  BoardCardDetail,
  BoardCardSummary,
  BoardSnapshot,
  BoardStage,
} from "@t3tools/contracts/boards";
import type { RelayOrganizationMember } from "@t3tools/contracts/relay";
import { EllipsisIcon, ExternalLinkIcon, XIcon } from "lucide-react";
import { useEffect, useId, useRef, type ReactNode } from "react";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { Sheet, SheetPopup } from "../ui/sheet";
import { Spinner } from "../ui/spinner";
import { WorkflowAlert } from "../workflows/WorkflowAlert";
import { RouteTrailView } from "./BoardCard";
import { useBoardCardStore, useInFlight, usePolled, type BoardCall } from "./boardHooks";
import { CardNow } from "./CardNow";
import { CardTimeline } from "./CardTimeline";
import { CardWorkspace } from "./CardWorkspace";
import { RetryButton } from "./RetryButton";
import type { useCardActions } from "./useCardActions";

type MoveCard = (card: BoardCardSummary, stage: BoardStage) => void;
type RunAgain = (card: BoardCardSummary) => void;
type ResetCard = (card: BoardCardSummary) => void;
type CardActions = ReturnType<typeof useCardActions>;

type CardPanelProps = Parameters<typeof CardPanelContainer>[0];

export function CardPanelSlot({
  cardId,
  ...props
}: Omit<CardPanelProps, "cardId"> & { cardId: string | undefined }) {
  return cardId ? <CardPanelContainer key={cardId} cardId={cardId} {...props} /> : null;
}

function CardPanelContainer({
  scope,
  call,
  store,
  cardId,
  members,
  organizationAdmin,
  actions,
  onClose,
}: {
  scope: WorkflowScope;
  call: BoardCall;
  store: PolledStore<BoardSnapshot>;
  cardId: string;
  members: ReadonlyMap<string, RelayOrganizationMember>;
  organizationAdmin: boolean;
  actions: Pick<CardActions, "pendingCardIds" | "requestMove" | "runAgain" | "requestReset">;
  onClose: () => void;
}) {
  const docked = useMediaQuery("lg");
  const cardStore = useBoardCardStore(scope, call, cardId);
  const detail = usePolled(cardStore);
  const snapshot = usePolled(store).value;
  const revision = snapshot?.cards.find((card) => card.cardId === cardId)?.revision;
  const closing = useRef(false);
  const retrying = useInFlight();
  const headingId = useId();
  useEffect(() => {
    if (revision !== undefined) void cardStore.invalidate();
  }, [cardStore, revision]);
  useEffect(() => {
    if (docked) document.getElementById(headingId)?.focus();
  }, [docked, headingId]);
  const close = () => {
    if (closing.current) return;
    closing.current = true;
    if (docked) boardCardTarget(cardId)?.focus();
    onClose();
  };
  const content = (
    <CardPanel
      scope={scope}
      headingId={headingId}
      detail={detail}
      snapshot={snapshot}
      members={members}
      pending={actions.pendingCardIds.has(cardId)}
      workspace={
        detail.value ? (
          <CardWorkspace
            scope={scope}
            detail={detail.value}
            organizationAdmin={organizationAdmin}
          />
        ) : null
      }
      onClose={close}
      onMove={actions.requestMove}
      onRunAgain={actions.runAgain}
      onReset={actions.requestReset}
      retrying={retrying.busy}
      onRetry={() => retrying.track(() => cardStore.refresh())}
    />
  );
  return (
    <CardPanelFrame docked={docked} headingId={headingId} cardId={cardId} onClose={close}>
      {content}
    </CardPanelFrame>
  );
}

function CardPanelFrame({
  docked,
  headingId,
  cardId,
  onClose,
  children,
}: {
  docked: boolean;
  headingId: string;
  cardId: string;
  onClose: () => void;
  children: ReactNode;
}) {
  if (docked)
    return (
      <aside
        aria-labelledby={headingId}
        className="flex w-88 shrink-0 flex-col border-s bg-popover"
        onKeyDown={(event) => {
          if (event.key === "Escape" && event.currentTarget.contains(event.target as Node))
            onClose();
        }}
      >
        {children}
      </aside>
    );
  return (
    <Sheet open onOpenChange={(next) => (next ? undefined : onClose())}>
      <SheetPopup
        size="wide"
        showCloseButton={false}
        aria-labelledby={headingId}
        initialFocus={() => document.getElementById(headingId)}
        finalFocus={() => boardCardTarget(cardId)}
      >
        {children}
      </SheetPopup>
    </Sheet>
  );
}

function boardCardTarget(cardId: string) {
  return (
    document.querySelector<HTMLElement>(`[data-card-id="${CSS.escape(cardId)}"]`) ??
    document.querySelector<HTMLElement>('[data-board-view][aria-pressed="true"]')
  );
}

function CardPanel({
  scope,
  headingId,
  detail,
  snapshot,
  members,
  pending,
  workspace,
  onClose,
  onMove,
  onRunAgain,
  onReset,
  retrying,
  onRetry,
}: {
  scope: WorkflowScope;
  headingId: string;
  detail: PolledState<BoardCardDetail>;
  snapshot: BoardSnapshot | null;
  members: ReadonlyMap<string, RelayOrganizationMember>;
  pending: boolean;
  workspace: ReactNode;
  onClose: () => void;
  onMove: MoveCard;
  onRunAgain: RunAgain;
  onReset: ResetCard;
  retrying: boolean;
  onRetry: () => void;
}) {
  const card = detail.value?.card;
  const summary = snapshot?.cards.find(({ cardId }) => cardId === card?.cardId);
  const stage = snapshot && card ? boardStage(snapshot, card.stageId) : undefined;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <CardPanelHeader
        headingId={headingId}
        card={card}
        summary={card?.state === "open" ? summary : undefined}
        stage={stage}
        snapshot={snapshot}
        pending={pending}
        onMove={onMove}
        onReset={onReset}
        onClose={onClose}
      />
      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 pb-6">
        {detail.error ? (
          <WorkflowAlert
            title="Could not load this card"
            actions={<RetryButton busy={retrying} onRetry={onRetry} />}
          >
            {detail.error}
          </WorkflowAlert>
        ) : null}
        {!detail.value ? (
          detail.error ? null : (
            <Spinner />
          )
        ) : (
          <>
            <CardNow
              scope={scope}
              card={detail.value.card}
              job={summary?.job ?? null}
              stage={stage}
              runAgain={summary ? { pending, run: () => onRunAgain(summary) } : null}
            />
            {workspace}
            <CardTimeline scope={scope} visits={detail.value.visits} members={members} />
          </>
        )}
      </div>
    </div>
  );
}

function CardPanelHeader({
  headingId,
  card,
  summary,
  stage,
  snapshot,
  pending,
  onMove,
  onReset,
  onClose,
}: {
  headingId: string;
  card: BoardCard | undefined;
  summary: BoardCardSummary | undefined;
  stage: BoardStage | undefined;
  snapshot: BoardSnapshot | null;
  pending: boolean;
  onMove: MoveCard;
  onReset: ResetCard;
  onClose: () => void;
}) {
  const stageName = stage?.name ?? "";
  const trail = card ? cardRouteTrail(card, stageName, snapshot?.trails?.[card.cardId]) : null;
  return (
    <header className="flex items-start gap-1 px-5 pt-4 pb-3">
      <div className="min-w-0 flex-1">
        {card ? (
          <a
            href={card.issue.url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-4 hover:underline"
          >
            {card.issue.identifier}
            <ExternalLinkIcon aria-hidden className="size-3" />
          </a>
        ) : null}
        <h2
          id={headingId}
          tabIndex={-1}
          className="text-lg leading-snug font-semibold wrap-anywhere outline-none"
        >
          {card ? card.issue.title : "Card"}
        </h2>
        {card && card.state !== "closed" ? (
          <div className="mt-1 flex items-center gap-2 text-sm text-muted-foreground">
            <span>{stageName}</span>
            {trail && summary ? <RouteTrailView trail={trail} /> : null}
          </div>
        ) : null}
      </div>
      {summary && snapshot ? (
        <CardActionsMenu
          summary={summary}
          targets={moveTargets(snapshot, summary)}
          pending={pending}
          onMove={onMove}
          onReset={onReset}
        />
      ) : null}
      <Button size="icon" variant="ghost" aria-label="Close" onClick={onClose}>
        <XIcon />
      </Button>
    </header>
  );
}

function CardActionsMenu({
  summary,
  targets,
  pending,
  onMove,
  onReset,
}: {
  summary: BoardCardSummary;
  targets: ReadonlyArray<BoardStage>;
  pending: boolean;
  onMove: MoveCard;
  onReset: ResetCard;
}) {
  return (
    <Menu
      onOpenChange={(open, details) => {
        if (open && pending) details.cancel();
      }}
    >
      <MenuTrigger
        render={
          <Button
            size="icon"
            variant="ghost"
            aria-label="Card actions"
            aria-disabled={pending || undefined}
          />
        }
      >
        <EllipsisIcon />
      </MenuTrigger>
      <MenuPopup align="end">
        {targets.length > 0 ? (
          <>
            <MenuGroup>
              <MenuGroupLabel>Move to</MenuGroupLabel>
              {targets.map((target) => (
                <MenuItem key={target.stageId} onClick={() => onMove(summary, target)}>
                  {target.name}
                </MenuItem>
              ))}
            </MenuGroup>
            <MenuSeparator />
          </>
        ) : null}
        <MenuItem variant="destructive" onClick={() => onReset(summary)}>
          Reset card…
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
