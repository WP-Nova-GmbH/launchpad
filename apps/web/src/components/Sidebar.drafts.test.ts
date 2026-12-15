import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { draftSessionKeepsRow } from "./Sidebar.drafts";

const threadId = ThreadId.make("thread-draft");
const otherThreadId = ThreadId.make("thread-other");

describe("draftSessionKeepsRow", () => {
  it("keeps a row for a draft whose thread is not listed yet", () => {
    expect(draftSessionKeepsRow({ threadId, promotedTo: null }, new Set([otherThreadId]))).toBe(
      true,
    );
    expect(draftSessionKeepsRow({ threadId }, new Set())).toBe(true);
  });

  it("drops the row once the draft's thread is listed, even before promotion", () => {
    expect(draftSessionKeepsRow({ threadId, promotedTo: null }, new Set([threadId]))).toBe(false);
  });

  it("drops the row once the draft is promoted", () => {
    const promotedTo = scopeThreadRef(EnvironmentId.make("environment-vm"), threadId);
    expect(draftSessionKeepsRow({ threadId, promotedTo }, new Set())).toBe(false);
  });
});
