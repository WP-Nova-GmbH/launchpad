import type { BoardCard, ClosedCardPage } from "@t3tools/contracts/boards";

export interface ClosedCardsState {
  readonly cards: ReadonlyArray<BoardCard>;
  readonly nextCursor: string | null;
  readonly loaded: boolean;
  readonly pending: boolean;
  readonly error: string | null;
}

const initial: ClosedCardsState = {
  cards: [],
  nextCursor: null,
  loaded: false,
  pending: false,
  error: null,
};

export function createClosedCards(
  readPage: (cursor: string | undefined) => Promise<ClosedCardPage>,
  failure: (cause: unknown) => string,
) {
  let state = initial;
  let open = new Set<string>();
  const stillClosed = (cards: ReadonlyArray<BoardCard>) =>
    cards.filter(({ cardId }) => !open.has(cardId));
  const listeners = new Set<() => void>();
  const publish = (next: ClosedCardsState) => {
    state = next;
    for (const listener of listeners) listener();
  };
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async loadMore() {
      if (state.pending || (state.loaded && state.nextCursor === null)) return;
      const cursor = state.nextCursor ?? undefined;
      publish({ ...state, pending: true, error: null });
      try {
        const page = await readPage(cursor);
        const seen = new Set(state.cards.map((card) => card.cardId));
        publish({
          cards: [
            ...state.cards,
            ...stillClosed(page.cards).filter((card) => !seen.has(card.cardId)),
          ],
          nextCursor: page.nextCursor,
          loaded: true,
          pending: false,
          error: null,
        });
      } catch (cause) {
        publish({ ...state, pending: false, error: failure(cause) });
      }
    },
    async refresh(openCardIds: ReadonlyArray<string>) {
      open = new Set(openCardIds);
      if (!state.loaded) return;
      const page = await readPage(undefined).catch(() => null);
      const newest = stillClosed(page?.cards ?? []);
      const shown = new Set(state.cards.map(({ cardId }) => cardId));
      if (page && !page.cards.some(({ cardId }) => shown.has(cardId))) {
        publish({ ...state, cards: newest, nextCursor: page.nextCursor });
        return;
      }
      const fresh = new Set(newest.map(({ cardId }) => cardId));
      publish({
        ...state,
        cards: [...newest, ...stillClosed(state.cards).filter(({ cardId }) => !fresh.has(cardId))],
      });
    },
  };
}
