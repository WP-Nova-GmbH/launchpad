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
          cards: [...state.cards, ...page.cards.filter((card) => !seen.has(card.cardId))],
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
      if (!state.loaded) return;
      const newest = (await readPage(undefined).catch(() => null))?.cards ?? [];
      const replaced = new Set([...openCardIds, ...newest.map(({ cardId }) => cardId)]);
      publish({
        ...state,
        cards: [...newest, ...state.cards.filter(({ cardId }) => !replaced.has(cardId))],
      });
    },
  };
}
