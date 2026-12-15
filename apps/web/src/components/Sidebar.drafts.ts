import type { ThreadId } from "@t3tools/contracts";

import type { DraftSessionState } from "../composerDraftStore";

export function draftSessionKeepsRow(
  session: Pick<DraftSessionState, "promotedTo" | "threadId">,
  listedThreadIds: ReadonlySet<ThreadId>,
): boolean {
  return session.promotedTo == null && !listedThreadIds.has(session.threadId);
}
