import { describe, expect, it } from "vite-plus/test";
import { cardOpenedOnBoard, openCardNavigation } from "./boardNavigation";

describe("opening a card", () => {
  it("adds one history entry when no card is open", () => {
    expect(openCardNavigation(undefined, false)).toEqual({
      replace: false,
      state: cardOpenedOnBoard,
    });
  });

  it("swaps the open card in place so Back still returns to the board", () => {
    expect(openCardNavigation("a", true)).toEqual({ replace: true, state: cardOpenedOnBoard });
  });

  it("keeps a card opened from a link closing to the board without Back", () => {
    expect(openCardNavigation("a", false)).toEqual({ replace: true });
  });
});
