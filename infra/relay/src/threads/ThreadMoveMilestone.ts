import * as Effect from "effect/Effect";
import type { ThreadMove } from "./ThreadPlacementStore.ts";

export type ThreadMoveMilestone =
  | "begun"
  | "vm_create_started"
  | "vm_created"
  | "vm_enrolled"
  | "encoding_selected"
  | "stage_started"
  | "frozen"
  | "published"
  | "vm_server_starting"
  | "vm_server_started"
  | "ready"
  | "committed"
  | "completed"
  | "participant_failed"
  | "aborting";

export const logThreadMoveMilestone = (
  milestone: ThreadMoveMilestone,
  fields: { readonly operationId: string } & Readonly<Record<string, string | number | null>>,
) => Effect.logInfo("Thread move milestone", { milestone, ...fields });

export const tapThreadMoveMilestone =
  (milestone: ThreadMoveMilestone) =>
  <E, R>(self: Effect.Effect<ThreadMove, E, R>) =>
    Effect.tap(self, (move) =>
      logThreadMoveMilestone(milestone, { operationId: move.operationId, phase: move.phase }),
    );
