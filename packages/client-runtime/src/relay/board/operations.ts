import {
  BOARD_TRAIL_VISIT_LIMIT,
  type BoardCard,
  type BoardCardTrail,
  type BoardSnapshot,
  type MoveBoardCard,
  type ResetBoardCard,
  type RunBoardStageAgain,
} from "@t3tools/contracts/boards";
import { WorkflowConflictError, WorkflowInvalidError } from "@t3tools/contracts/workflows";
import * as Schema from "effect/Schema";
import { ManagedRelayRequestFailedError } from "../managedRelay.ts";
import type { PolledStore } from "./polledStore.ts";

const isRequestFailed = Schema.is(ManagedRelayRequestFailedError);
const isConflict = Schema.is(WorkflowConflictError);
const isInvalid = Schema.is(WorkflowInvalidError);

export const isBoardConflict = (cause: unknown) =>
  isConflict(cause) || (isRequestFailed(cause) && isConflict(cause.cause));

export function boardRequestError(cause: unknown, fallback: string) {
  if (isConflict(cause) || isInvalid(cause)) return cause.message;
  if (isRequestFailed(cause) && (isConflict(cause.cause) || isInvalid(cause.cause)))
    return cause.cause.message;
  return fallback;
}

export const STALE_CARD_MESSAGE =
  "This card changed while you were looking at it. The board has been reloaded.";

function appendTrailVisit(
  trail: BoardCardTrail | undefined,
  visit: BoardCardTrail["visits"][number],
): BoardCardTrail {
  const visits = [...(trail?.visits ?? []), visit];
  return {
    visitCount: (trail?.visitCount ?? 0) + 1,
    visits: visits.slice(Math.max(0, visits.length - BOARD_TRAIL_VISIT_LIMIT)),
  };
}

function applyMovedCard(snapshot: BoardSnapshot, card: BoardCard): BoardSnapshot {
  const stage = snapshot.board?.stages.find(({ stageId }) => stageId === card.stageId);
  const cards = [
    ...snapshot.cards.filter(({ cardId }) => cardId !== card.cardId),
    { ...card, job: null },
  ];
  if (!snapshot.trails || !stage) return { ...snapshot, cards };
  const trail = appendTrailVisit(snapshot.trails[card.cardId], {
    stageId: stage.stageId,
    stageName: stage.name,
    by: "person",
    stopped: false,
  });
  return { ...snapshot, cards, trails: { ...snapshot.trails, [card.cardId]: trail } };
}

function applyRerunCard(snapshot: BoardSnapshot, card: BoardCard): BoardSnapshot {
  const cards = snapshot.cards.map((current) =>
    current.cardId === card.cardId ? { ...card, job: null } : current,
  );
  const trail = snapshot.trails?.[card.cardId];
  const last = trail?.visits.at(-1);
  if (!snapshot.trails || !trail || !last) return { ...snapshot, cards };
  const visits = [...trail.visits.slice(0, -1), { ...last, stopped: false }];
  return {
    ...snapshot,
    cards,
    trails: { ...snapshot.trails, [card.cardId]: { ...trail, visits } },
  };
}

export type BoardChange =
  | { readonly kind: "changed"; readonly card: BoardCard }
  | { readonly kind: "stale"; readonly message: string };

async function change(
  store: PolledStore<BoardSnapshot>,
  send: () => Promise<BoardCard>,
  apply: (snapshot: BoardSnapshot, card: BoardCard) => BoardSnapshot,
): Promise<BoardChange> {
  try {
    const card = await send();
    store.update((snapshot) => apply(snapshot, card));
    void store.refresh();
    return { kind: "changed", card };
  } catch (cause) {
    if (!isBoardConflict(cause)) throw cause;
    await store.refresh();
    return { kind: "stale", message: STALE_CARD_MESSAGE };
  }
}

export const moveBoardCard = (
  store: PolledStore<BoardSnapshot>,
  send: (payload: MoveBoardCard) => Promise<BoardCard>,
  input: {
    readonly card: Pick<BoardCard, "revision">;
    readonly stageId: string;
    readonly cancelRunningJob: boolean;
  },
) =>
  change(
    store,
    () =>
      send({
        expectedRevision: input.card.revision,
        stageId: input.stageId,
        ...(input.cancelRunningJob ? { cancelRunningJob: true } : {}),
      }),
    applyMovedCard,
  );

export const runBoardStageAgain = (
  store: PolledStore<BoardSnapshot>,
  send: (payload: RunBoardStageAgain) => Promise<BoardCard>,
  card: Pick<BoardCard, "revision">,
) => change(store, () => send({ expectedRevision: card.revision }), applyRerunCard);

export const resetBoardCard = (
  store: PolledStore<BoardSnapshot>,
  send: (payload: ResetBoardCard) => Promise<BoardCard>,
  card: Pick<BoardCard, "revision">,
) => change(store, () => send({ expectedRevision: card.revision }), applyMovedCard);
