import { createClosedBoardCards } from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { BoardCard, BoardSnapshot } from "@t3tools/contracts/boards";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { WorkflowAlert } from "../workflows/WorkflowAlert";
import type { BoardCall } from "./boardHooks";

export function useClosedCards(scope: WorkflowScope, call: BoardCall) {
  const { repositoryId } = scope;
  return useMemo(
    () =>
      createClosedBoardCards((cursor) =>
        call((client, token) =>
          client.pageClosedCards({
            clerkToken: token,
            repositoryId,
            ...(cursor === undefined ? {} : { cursor }),
          }),
        ),
      ),
    [call, repositoryId],
  );
}

export type ClosedCardsPager = ReturnType<typeof useClosedCards>;

export const reloadClosedCards = (closed: ClosedCardsPager, openCards: BoardSnapshot["cards"]) =>
  closed.getSnapshot().loaded
    ? closed.refresh(openCards.map(({ cardId }) => cardId))
    : closed.loadMore();

export function ClosedCards({
  closed,
  openCards,
  selectedCardId,
  onOpen,
}: {
  closed: ClosedCardsPager;
  openCards: BoardSnapshot["cards"];
  selectedCardId: string | undefined;
  onOpen: (card: BoardCard) => void;
}) {
  const state = useSyncExternalStore(closed.subscribe, closed.getSnapshot, closed.getSnapshot);
  useEffect(() => {
    if (!closed.getSnapshot().loaded) void closed.loadMore();
  }, [closed]);
  const openIds = openCards.map(({ cardId }) => cardId).join();
  useEffect(() => {
    void closed.refresh(openIds.split(","));
  }, [closed, openIds]);
  return (
    <section aria-labelledby="closed-cards" className="flex flex-col gap-3">
      <h2 id="closed-cards" className="text-sm font-medium">
        Closed
      </h2>
      {state.cards.length > 0 ? (
        <ul className="flex flex-col divide-y rounded-lg border">
          {state.cards.map((card) => (
            <ClosedCardRow
              key={card.cardId}
              card={card}
              selected={card.cardId === selectedCardId}
              onOpen={onOpen}
            />
          ))}
        </ul>
      ) : state.loaded && !state.error ? (
        <p className="text-sm text-muted-foreground">Closed cards show up here.</p>
      ) : null}
      {state.error ? (
        <WorkflowAlert
          title="Could not load closed cards"
          actions={
            <Button variant="outline" size="sm" onClick={() => void closed.loadMore()}>
              Retry
            </Button>
          }
        >
          {state.error}
        </WorkflowAlert>
      ) : null}
      {state.pending ? <Spinner /> : null}
      {state.nextCursor && !state.pending && !state.error ? (
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          onClick={() => void closed.loadMore()}
        >
          Show more closed cards
        </Button>
      ) : null}
    </section>
  );
}

function ClosedCardRow({
  card,
  selected,
  onOpen,
}: {
  card: BoardCard;
  selected: boolean;
  onOpen: (card: BoardCard) => void;
}) {
  return (
    <li>
      <button
        type="button"
        data-card-id={card.cardId}
        aria-current={selected || undefined}
        onClick={() => onOpen(card)}
        className="flex w-full cursor-pointer items-baseline gap-3 px-3 py-2 text-left text-sm hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none aria-[current]:bg-accent"
      >
        <span className="shrink-0 text-xs text-muted-foreground">{card.issue.identifier}</span>
        <span className="min-w-0 flex-1 truncate">{card.issue.title}</span>
        {card.closedAt ? (
          <time dateTime={card.closedAt} className="shrink-0 text-xs text-muted-foreground">
            {new Date(card.closedAt).toLocaleDateString()}
          </time>
        ) : null}
      </button>
    </li>
  );
}
