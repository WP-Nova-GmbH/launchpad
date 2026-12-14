import type {
  BoardAttentionList,
  BoardCardDetail,
  BoardSnapshot,
  ClosedCardPage,
} from "@t3tools/contracts/boards";
import { createClosedCards } from "./closedCards.ts";
import { boardRequestError } from "./operations.ts";
import { createPolledStore } from "./polledStore.ts";

export const createBoardStore = (read: (signal: AbortSignal) => Promise<BoardSnapshot>) =>
  createPolledStore(read, (cause) => boardRequestError(cause, "Could not load the board."));

export const createBoardCardStore = (read: (signal: AbortSignal) => Promise<BoardCardDetail>) =>
  createPolledStore(read, (cause) => boardRequestError(cause, "Could not load this card."));

export const createBoardAttentionStore = (
  read: (signal: AbortSignal) => Promise<BoardAttentionList>,
) => createPolledStore(read, () => "Could not load cards that need you.");

export const createClosedBoardCards = (
  readPage: (cursor: string | undefined) => Promise<ClosedCardPage>,
) =>
  createClosedCards(readPage, (cause) => boardRequestError(cause, "Could not load closed cards."));

export function visitsNewestFirst<A extends { readonly enteredAt: string }>(
  visits: ReadonlyArray<A>,
): ReadonlyArray<A> {
  return visits.reduceRight<Array<A>>((newest, visit) => {
    newest.push(visit);
    return newest;
  }, []);
}
