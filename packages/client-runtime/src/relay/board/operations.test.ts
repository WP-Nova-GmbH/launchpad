import type { BoardCard, BoardSnapshot, ClosedCardPage } from "@t3tools/contracts/boards";
import { WorkflowConflictError, WorkflowInvalidError } from "@t3tools/contracts/workflows";
import { describe, expect, it, vi } from "vite-plus/test";
import { ManagedRelayRequestFailedError } from "../managedRelay.ts";
import { createClosedCards } from "./closedCards.ts";
import {
  boardRequestError,
  moveBoardCard,
  runBoardStageAgain,
  STALE_CARD_MESSAGE,
} from "./operations.ts";
import { createPolledStore } from "./polledStore.ts";
import { card, job, snapshot, stage } from "./testBoard.ts";

const stages = [stage("todo"), stage("implement", ["done"]), stage("done")];
const failed = { reason: "job_failed", detail: "Failed", at: "2026-12-04T10:00:00.000Z" } as const;
const conflict = new ManagedRelayRequestFailedError({
  action: "moveBoardCard",
  cause: new WorkflowConflictError({ message: "This card changed." }),
});
const { job: _job, ...movedCard } = card("1", "done", { revision: 2, activeVisitId: "visit-2" });
const moved: BoardCard = movedCard;

const deferred = <A>() => {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const boardStore = (reads: Array<Promise<BoardSnapshot>>) => {
  const read = vi.fn(() => reads.shift() ?? Promise.reject(new Error("No more reads")));
  return { store: createPolledStore(read, () => "Could not load the board."), read };
};

describe("polled board store", () => {
  it("polls while watched and keeps a local change over a read that started before it", async () => {
    vi.useFakeTimers();
    const initial = snapshot(stages, [card("1", "implement", { job: job("running") })]);
    const late = deferred<BoardSnapshot>();
    const { store, read } = boardStore([Promise.resolve(initial), late.promise]);
    const stop = store.watch();
    try {
      await store.refresh();
      expect(store.getSnapshot()).toEqual({ value: initial, pending: false, error: null });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(read).toHaveBeenCalledTimes(2);
      store.update((value) => ({ ...value, truncated: true }));
      late.resolve(initial);
      await late.promise;
      await Promise.resolve();
      expect(store.getSnapshot().value?.truncated).toBe(true);
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it("keeps one poll running until the last watcher leaves", async () => {
    vi.useFakeTimers();
    const read = vi.fn(async () => snapshot(stages, []));
    const store = createPolledStore(read, () => "Could not load the board.");
    const stopBoard = store.watch();
    const stopDrawer = store.watch();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(read).toHaveBeenCalledTimes(2);
      stopDrawer();
      stopDrawer();
      await store.refresh();
      expect(read).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(read).toHaveBeenCalledTimes(4);
      stopBoard();
      expect(store.refresh()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(read).toHaveBeenCalledTimes(4);
    } finally {
      stopBoard();
      vi.useRealTimers();
    }
  });

  it("reads again after an invalidation instead of settling with a read from before it", async () => {
    const before = snapshot(stages, [card("1", "implement")]);
    const after = snapshot(stages, [card("1", "done", { revision: 2 })]);
    const earlier = deferred<BoardSnapshot>();
    const later = deferred<BoardSnapshot>();
    const { store, read } = boardStore([earlier.promise, later.promise]);
    const stop = store.watch();
    try {
      void store.refresh();
      const invalidated = store.invalidate();
      later.resolve(after);
      earlier.resolve(before);
      await invalidated;
      expect(read).toHaveBeenCalledTimes(2);
      expect(store.getSnapshot()).toEqual({ value: after, pending: false, error: null });
    } finally {
      stop();
    }
  });

  it("keeps the last board and reports an error when a poll fails", async () => {
    const initial = snapshot(stages, []);
    const { store } = boardStore([Promise.resolve(initial), Promise.reject(new Error("offline"))]);
    const stop = store.watch();
    try {
      await store.refresh();
      store.update((value) => value);
      await store.refresh();
      expect(store.getSnapshot()).toEqual({
        value: initial,
        pending: false,
        error: "Could not load the board.",
      });
    } finally {
      stop();
    }
  });
});

describe("moving and running cards", () => {
  it("moves a card in place with the revision the person saw, then refreshes", async () => {
    const before = snapshot(
      stages,
      [card("1", "implement", { job: job("running") }), card("2", "done")],
      {
        trails: {
          "1": {
            visitCount: 2,
            visits: [
              { stageId: "todo", stageName: "Todo", by: "linear", stopped: false },
              { stageId: "implement", stageName: "Implement", by: "person", stopped: false },
            ],
          },
        },
      },
    );
    const after = deferred<BoardSnapshot>();
    const { store } = boardStore([Promise.resolve(before), after.promise]);
    const stop = store.watch();
    try {
      await store.refresh();
      const send = vi.fn(async () => moved);
      const outcome = await moveBoardCard(store, send, {
        card: card("1", "implement"),
        stageId: "done",
        cancelRunningJob: true,
      });
      expect(send).toHaveBeenCalledWith({
        expectedRevision: 1,
        stageId: "done",
        cancelRunningJob: true,
      });
      expect(outcome).toEqual({ kind: "changed", card: moved });
      const value = store.getSnapshot().value;
      expect(value?.cards.map(({ cardId, stageId, job }) => [cardId, stageId, job])).toEqual([
        ["2", "done", null],
        ["1", "done", null],
      ]);
      expect(value?.trails?.["1"]).toEqual({
        visitCount: 3,
        visits: [
          { stageId: "todo", stageName: "Todo", by: "linear", stopped: false },
          { stageId: "implement", stageName: "Implement", by: "person", stopped: false },
          { stageId: "done", stageName: "Done", by: "person", stopped: false },
        ],
      });
      await moveBoardCard(store, send, { card: moved, stageId: "todo", cancelRunningJob: false });
      expect(send).toHaveBeenLastCalledWith({ expectedRevision: 2, stageId: "todo" });
    } finally {
      stop();
    }
  });

  it("reloads the board and reports a changed card when the revision is stale", async () => {
    const reloaded = snapshot(stages, [card("1", "done", { revision: 5 })]);
    const { store, read } = boardStore([
      Promise.resolve(snapshot(stages, [])),
      Promise.resolve(reloaded),
    ]);
    const stop = store.watch();
    try {
      await store.refresh();
      const outcome = await moveBoardCard(store, () => Promise.reject(conflict), {
        card: card("1", "implement"),
        stageId: "done",
        cancelRunningJob: false,
      });
      expect(outcome).toEqual({ kind: "stale", message: STALE_CARD_MESSAGE });
      expect(read).toHaveBeenCalledTimes(2);
      expect(store.getSnapshot().value).toEqual(reloaded);
      const refused = new Error("offline");
      await expect(
        moveBoardCard(store, () => Promise.reject(refused), {
          card: card("1", "done"),
          stageId: "todo",
          cancelRunningJob: false,
        }),
      ).rejects.toBe(refused);
    } finally {
      stop();
    }
  });

  it("clears a stop in place when the stage runs again", async () => {
    const stopped = card("1", "implement", { stop: failed, job: job("failed") });
    const before = snapshot(stages, [stopped], {
      trails: {
        "1": {
          visitCount: 1,
          visits: [{ stageId: "implement", stageName: "Implement", by: "person", stopped: true }],
        },
      },
    });
    const { store } = boardStore([Promise.resolve(before), new Promise(() => {})]);
    const stop = store.watch();
    try {
      await store.refresh();
      const { job: _ignored, ...rerun } = { ...stopped, stop: null, revision: 2 };
      const send = vi.fn(async () => rerun);
      await runBoardStageAgain(store, send, stopped);
      expect(send).toHaveBeenCalledWith({ expectedRevision: 1 });
      const value = store.getSnapshot().value;
      expect(value?.cards[0]).toMatchObject({ stop: null, job: null, revision: 2 });
      expect(value?.trails?.["1"]?.visits[0]?.stopped).toBe(false);
    } finally {
      stop();
    }
  });

  it("passes the relay's reason through for conflicts and refusals only", () => {
    expect(boardRequestError(conflict, "Could not save.")).toBe("This card changed.");
    expect(
      boardRequestError(
        new ManagedRelayRequestFailedError({
          action: "saveBoard",
          cause: new WorkflowInvalidError({ message: "Todo still holds cards." }),
        }),
        "Could not save.",
      ),
    ).toBe("Todo still holds cards.");
    expect(boardRequestError(new Error("socket closed"), "Could not save.")).toBe(
      "Could not save.",
    );
  });
});

describe("closed cards", () => {
  it("pages until the relay has no more, without repeating a card", async () => {
    const pages = [
      { cards: [moved], nextCursor: "a" },
      { cards: [moved, { ...moved, cardId: "2" }], nextCursor: null },
    ];
    const readPage = vi.fn(async () => pages.shift() ?? { cards: [], nextCursor: null });
    const closed = createClosedCards(readPage, () => "Could not load closed cards.");
    await closed.loadMore();
    await closed.loadMore();
    await closed.loadMore();
    expect(readPage.mock.calls).toEqual([[undefined], ["a"]]);
    expect(closed.getSnapshot()).toMatchObject({ nextCursor: null, loaded: true });
    expect(closed.getSnapshot().cards.map(({ cardId }) => cardId)).toEqual(["1", "2"]);
  });

  it("puts newly closed cards first, drops reopened ones and keeps the pages already shown", async () => {
    const pages = [
      { cards: [moved, { ...moved, cardId: "2" }], nextCursor: "a" },
      { cards: [{ ...moved, cardId: "3" }], nextCursor: null },
      {
        cards: [
          { ...moved, cardId: "2" },
          { ...moved, cardId: "4" },
        ],
        nextCursor: "b",
      },
    ];
    const readPage = vi.fn(async () => pages.shift() ?? Promise.reject(new Error("offline")));
    const closed = createClosedCards(readPage, () => "Could not load closed cards.");
    await closed.refresh([]);
    await closed.loadMore();
    await closed.loadMore();
    await closed.refresh([]);
    await closed.refresh(["3"]);
    expect(readPage.mock.calls).toEqual([[undefined], ["a"], [undefined], [undefined]]);
    expect(closed.getSnapshot()).toMatchObject({ nextCursor: null, error: null });
    expect(closed.getSnapshot().cards.map(({ cardId }) => cardId)).toEqual(["2", "4", "1"]);
  });

  const answeredOutOfOrder = () => {
    const replies = [
      deferred<ClosedCardPage>(),
      deferred<ClosedCardPage>(),
      deferred<ClosedCardPage>(),
    ] as const;
    const waiting = [...replies];
    const closed = createClosedCards(
      () => waiting.shift()?.promise ?? Promise.reject(new Error("No more reads")),
      () => "Could not load closed cards.",
    );
    const page = (cardIds: ReadonlyArray<string>, nextCursor: string | null = null) => ({
      cards: cardIds.map((cardId) => ({ ...moved, cardId })),
      nextCursor,
    });
    const shown = () => closed.getSnapshot().cards.map(({ cardId }) => cardId);
    return { closed, replies, page, shown };
  };

  it("lets a refresh that answers late neither hide a closed card nor show a reopened one", async () => {
    const { closed, replies, page, shown } = answeredOutOfOrder();
    const first = closed.loadMore();
    replies[0].resolve(page(["1", "r"]));
    await first;
    const older = closed.refresh(["x"]);
    const newer = closed.refresh(["r"]);
    replies[2].resolve(page(["x", "1"]));
    await newer;
    replies[1].resolve(page(["r", "1"]));
    await older;
    expect(shown()).toEqual(["x", "1"]);
  });

  it("leaves out a reopened card from a page that was already loading", async () => {
    const { closed, replies, page, shown } = answeredOutOfOrder();
    const first = closed.loadMore();
    replies[0].resolve(page(["1"], "a"));
    await first;
    const more = closed.loadMore();
    const refreshed = closed.refresh(["r"]);
    replies[2].resolve(page(["1"], "a"));
    await refreshed;
    replies[1].resolve(page(["r"]));
    await more;
    expect(shown()).toEqual(["1"]);
  });

  it("starts over from the newest page when more cards closed than it holds", async () => {
    const { closed, replies, page, shown } = answeredOutOfOrder();
    const first = closed.loadMore();
    replies[0].resolve(page(["old"]));
    await first;
    const refreshed = closed.refresh([]);
    replies[1].resolve(page(["new-1", "new-2"], "b"));
    await refreshed;
    expect(closed.getSnapshot().nextCursor).toBe("b");
    const more = closed.loadMore();
    replies[2].resolve(page(["new-3", "old"]));
    await more;
    expect(shown()).toEqual(["new-1", "new-2", "new-3", "old"]);
  });

  it("keeps a restart when a refresh from before it answers late", async () => {
    const { closed, replies, page, shown } = answeredOutOfOrder();
    const first = closed.loadMore();
    replies[0].resolve(page(["old"]));
    await first;
    const older = closed.refresh(["a"]);
    const newer = closed.refresh([]);
    replies[2].resolve(page(["new-1", "new-2"], "b"));
    await newer;
    replies[1].resolve(page(["old"]));
    await older;
    expect(shown()).toEqual(["new-1", "new-2"]);
    expect(closed.getSnapshot().nextCursor).toBe("b");
  });

  it("drops a Show more page that was asked for before a restart", async () => {
    const { closed, replies, page, shown } = answeredOutOfOrder();
    const first = closed.loadMore();
    replies[0].resolve(page(["old-1"], "a"));
    await first;
    const more = closed.loadMore();
    const refreshed = closed.refresh([]);
    replies[2].resolve(page(["new-1", "new-2"], "b"));
    await refreshed;
    replies[1].resolve(page(["old-2"]));
    await more;
    expect(shown()).toEqual(["new-1", "new-2"]);
    expect(closed.getSnapshot()).toMatchObject({ nextCursor: "b", pending: false });
  });
});
