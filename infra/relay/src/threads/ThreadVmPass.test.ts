import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import { ThreadVmComputeError } from "../machines/E2BThreadVmCompute.ts";
import { runThreadVmPass } from "./ThreadVmPass.ts";

const capture = () => {
  const entries: Array<{ message: unknown; cause: Cause.Cause<unknown> }> = [];
  const logger = Logger.make(({ message, cause }) => {
    entries.push({ message, cause });
  });
  return { entries, layer: Logger.layer([logger], { mergeWithExisting: false }) };
};

describe("thread VM passes", () => {
  it.effect("a failed pass logs why it failed", () => {
    const logs = capture();
    const failure = new ThreadVmComputeError({ operation: "create", message: "E2B rejected it" });
    return Effect.gen(function* () {
      yield* runThreadVmPass(Effect.fail(failure), "Thread VM provisioning will retry.");
      expect(logs.entries).toHaveLength(1);
      expect(logs.entries[0]?.message).toEqual(["Thread VM provisioning will retry."]);
      expect(Cause.squash(logs.entries[0]!.cause)).toBe(failure);
    }).pipe(Effect.provide(logs.layer));
  });
});
