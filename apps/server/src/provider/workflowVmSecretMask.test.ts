import {
  EventId,
  ProviderDriverKind,
  ThreadId,
  type ProviderRuntimeEvent,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { classifyApprovalRequest } from "../jobs/approvalClassification.ts";
import { workflowReviewSecretMatcher } from "../relay/WorkflowVmAttempts.ts";
import { workflowVmSecretMask } from "./workflowVmSecretMask.ts";

describe("workflow VM output masking", () => {
  it("preserves the typed capacity reason when a secret appears in the failure message", () => {
    const mask = workflowVmSecretMask({
      environment: { SECRET: "capacity" },
      hasSecrets: true,
      secretNames: ["SECRET"],
    });
    const completion = mask({
      eventId: EventId.make("capacity-event"),
      threadId: ThreadId.make("workflow"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      type: "turn.completed",
      payload: {
        state: "failed",
        failureReason: "model-capacity",
        errorMessage: "Selected model is at capacity. Please try a different model.",
      },
    });
    expect(completion?.payload).toEqual({
      state: "failed",
      failureReason: "model-capacity",
      errorMessage: "Selected model is at [redacted]. Please try a different model.",
    });
  });

  it("withholds split chunks and preserves a masked final result", () => {
    const mask = workflowVmSecretMask({
      environment: { SECRET: "a+b[.\nsecret-tail", VARIABLE: "visible" },
      hasSecrets: true,
      secretNames: ["SECRET"],
    });
    const base = {
      eventId: EventId.make("event"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread"),
      createdAt: "2026-01-01T00:00:00.000Z",
    } as const;
    for (const delta of ["a+b", "[.\nsecret-", "tail"])
      expect(
        mask({ ...base, type: "content.delta", payload: { streamKind: "assistant_text", delta } }),
      ).toBeNull();
    const completed: ProviderRuntimeEvent = {
      ...base,
      type: "item.completed",
      payload: {
        itemType: "assistant_message",
        detail: "visible a+b[.\nsecret-tail",
        data: { output: "secret-tail" },
      },
      raw: {
        source: "codex.app-server.notification",
        method: "item/completed",
        payload: { text: "secret-tail" },
      },
    };
    expect(mask(completed)).toEqual({
      ...base,
      type: "item.completed",
      payload: {
        itemType: "assistant_message",
        detail: "visible [redacted]",
        data: { output: "[redacted]" },
      },
    });
    const secretInForbiddenCommand = workflowVmSecretMask({
      environment: { SECRET: "git push" },
      hasSecrets: true,
      secretNames: ["SECRET"],
    })({
      ...base,
      type: "request.opened",
      payload: {
        requestType: "command_execution_approval",
        detail: "git push origin HEAD",
      },
    });
    expect(secretInForbiddenCommand?.type).toBe("request.opened");
    if (secretInForbiddenCommand?.type === "request.opened") {
      expect(secretInForbiddenCommand.payload.detail).not.toContain("git push");
      expect(
        classifyApprovalRequest({
          requestType: secretInForbiddenCommand.payload.requestType,
          detail: secretInForbiddenCommand.payload.detail,
        }),
      ).toMatchObject({ kind: "deny" });
    }
  });

  it("leaves fragments shorter than the secret minimum visible", () => {
    const mask = workflowVmSecretMask({
      environment: { LEGACY: "1", KEY: "long-secret-body\nQ==" },
      hasSecrets: true,
      secretNames: ["LEGACY", "KEY"],
    });
    const masked = mask({
      eventId: EventId.make("short-event"),
      threadId: ThreadId.make("workflow"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      type: "item.completed",
      payload: { itemType: "assistant_message", detail: "step 1: long-secret-body Q==" },
    });
    expect(masked?.payload).toEqual({
      itemType: "assistant_message",
      detail: "step 1: [redacted] Q==",
    });
  });
});

describe("workflow review secret matching", () => {
  it("matches long secret lines and ignores short fragments", () => {
    const contains = workflowReviewSecretMatcher(["1", "-----BEGIN-----\nlong-secret-body\nQ=="]);
    expect(contains("const retries = 1;")).toBe(false);
    expect(contains("padding Q==")).toBe(false);
    expect(contains("+long-secret-body")).toBe(true);
  });
});
