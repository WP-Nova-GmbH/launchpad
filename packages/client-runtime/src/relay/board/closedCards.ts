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
  let refreshes = 0;
  let restarts = 0;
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
      const list = restarts;
      publish({ ...state, pending: true, error: null });
      try {
        const page = await readPage(cursor);
        if (list !== restarts) return publish({ ...state, pending: false });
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
      const ticket = ++refreshes;
      const page = await readPage(undefined).catch(() => null);
      if (ticket !== refreshes) return;
      const newest = page?.cards ?? [];
      const shown = new Set(state.cards.map(({ cardId }) => cardId));
      if (page && !newest.some(({ cardId }) => shown.has(cardId))) {
        restarts += 1;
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
