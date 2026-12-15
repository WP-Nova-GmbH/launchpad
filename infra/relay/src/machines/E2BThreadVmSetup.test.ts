import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import {
  RelayOrganizationId,
  RelayThreadVmCheckoutFailureProbe,
  RelayThreadVmWorkflowSetupEnvelope,
  RelayThreadVmSetupInput,
} from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";
import { makeE2BThreadVmSetup, sendSetupInput } from "./E2BThreadVmSetup.ts";

const settings = {
  apiUrl: "http://127.0.0.1:3000",
  sandboxUrl: "http://127.0.0.1:3002",
  apiKey: Redacted.make("management-secret"),
  templateId: "template:immutable",
  hostAddresses: [],
  timeoutMs: 900000,
};
const input: RelayThreadVmSetupInput = {
  workspace: {
    operationId: "operation",
    scope: {
      allocationId: "allocation",
      threadId: ThreadId.make("thread"),
      repositoryId: "repo",
      generation: 1,
    },
    canonicalKey: "github.com/acme/project",
    branch: "main",
    revision: "a".repeat(40),
  },
  title: "Selected title",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "selected-model" },
  createdAt: "2026-10-05T10:00:00.000Z",
};
const info = {
  sandboxID: "sandbox",
  templateID: "template",
  state: "running",
  envdVersion: "0.9",
  envdAccessToken: "transport-secret",
  metadata: {
    "launchpad.managed": "thread-vm-v1",
    "launchpad.allocation_id": "allocation",
    "launchpad.operation_id": "operation",
    "launchpad.thread_id": "thread",
    "launchpad.generation": "1",
  },
  lifecycle: { autoResume: false },
};
const receipt = {
  version: 1,
  operationId: "operation",
  environmentId: "environment",
  projectId: "vm:thread",
  scope: input.workspace.scope,
  workspaceRoot: "/workspace/project",
  revision: input.workspace.revision,
  sequence: 2,
  execution: "frozen",
};
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeInput = Schema.decodeUnknownSync(Schema.fromJsonString(RelayThreadVmSetupInput));
const decodeWorkflow = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayThreadVmWorkflowSetupEnvelope),
);
const decodeProbe = Schema.decodeUnknownSync(
  Schema.fromJsonString(RelayThreadVmCheckoutFailureProbe),
);
const fixture = () => {
  const transport = vi.fn<typeof fetch>(async () => Response.json(info));
  const guest = vi.fn(
    async (
      _connection: unknown,
      _payload: Redacted.Redacted<string>,
      _probe?: { readonly signal: AbortSignal },
    ) => encode({ status: "prepared", receipt }),
  );
  return { transport, guest, ...makeE2BThreadVmSetup(settings, transport, guest) };
};
describe("E2B guest preparation delivery", () => {
  it.effect("streams the full UTF-8 patch limit in order with a single complete envelope", () =>
    Effect.gen(function* () {
      const f = fixture();
      const patch = '🌍"\n'.repeat(1_666_666) + "abcd";
      const workflow = {
        jobId: "job",
        organizationId: RelayOrganizationId.make("org"),
        installationId: "installation",
        baseBranch: "main",
        cardId: "card",
        cardRebuild: { resultId: "result", patch },
      };
      const token = Redacted.make("test");
      yield* f.prepare("sandbox", "environment", { ...input, workflow }, token);
      const payload = f.guest.mock.calls[0]![1];
      const chunks: Uint8Array[] = [];
      yield* Effect.promise(() =>
        sendSetupInput(payload, async (chunk) => {
          chunks.push(chunk);
        }),
      );
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.every((chunk) => chunk.length <= 512 * 1024)).toBe(true);
      const text = new TextDecoder().decode(Buffer.concat(chunks));
      expect(text.indexOf("\n")).toBe(text.length - 1);
      const received = yield* decodeWorkflow(text);
      expect(received.input.workflow?.cardRebuild?.patch === patch).toBe(true);
      const oversized = { ...workflow, cardRebuild: { resultId: "result", patch: patch + "x" } };
      yield* f
        .prepare("sandbox", "environment", { ...input, workflow: oversized }, token)
        .pipe(Effect.flip);
      expect(f.guest).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("uses the private read-only recovery mode with no credentials in its payload", () =>
    Effect.gen(function* () {
      const f = fixture();
      const request = {
        environmentId: EnvironmentId.make("environment"),
        workspace: input.workspace,
      };
      const probe = f.recoverCheckoutFailure("sandbox", {
        ...request,
        templateId: settings.templateId,
      });
      f.guest.mockResolvedValueOnce(encode({ failureCode: "repository_unavailable" }));
      expect(yield* probe).toBe("repository_unavailable");
      const [, payload, mode] = f.guest.mock.calls[0]!;
      expect(mode?.signal).toBeInstanceOf(AbortSignal);
      expect(decodeProbe(Redacted.value(payload))).toEqual(request);
      expect(Redacted.value(payload)).not.toContain("secret");

      f.guest.mockResolvedValueOnce(encode({ failureCode: null }));
      expect(yield* probe).toBeNull();
      for (const reply of [
        { status: "blocked", code: "repository_unavailable" },
        { failureCode: "setup_unconfirmed" },
        { status: "prepared", receipt },
      ]) {
        f.guest.mockResolvedValueOnce(encode(reply));
        expect(yield* Effect.isFailure(probe)).toBe(true);
      }
    }),
  );

  it.effect(
    "uses non-waking discovery, delivers the exact intent and accepts only frozen readiness",
    () =>
      Effect.gen(function* () {
        const f = fixture();
        expect(yield* f.prepare("sandbox", "environment", input)).toEqual({
          status: "prepared",
          receipt,
        });
        expect(f.transport.mock.calls[0]?.[0]).toBe("http://127.0.0.1:3000/sandboxes/sandbox");
        expect(f.transport.mock.calls[0]?.[1]?.method).toBeUndefined();
        const payload = f.guest.mock.calls[0]![1];
        expect(decodeInput(Redacted.value(payload))).toEqual(input);
        expect(Redacted.value(payload)).not.toContain("management-secret");
        expect(Redacted.value(payload)).not.toContain("transport-secret");
        f.guest.mockResolvedValueOnce(
          encode({ status: "blocked", code: "provider_credentials_missing" }),
        );
        expect(yield* f.prepare("sandbox", "environment", input)).toEqual({
          status: "blocked",
          code: "provider_credentials_missing",
        });
      }),
  );
  it.effect(
    "rejects wrong identity, revision, project, workspace, generation and execution state",
    () =>
      Effect.gen(function* () {
        for (const change of [
          { environmentId: "other" },
          { operationId: "other" },
          { projectId: "other" },
          { revision: "b".repeat(40) },
          { workspaceRoot: "/other" },
          { execution: "active" },
          { scope: { ...receipt.scope, generation: 2 } },
          { scope: { ...receipt.scope, repositoryId: "other" } },
          { scope: { ...receipt.scope, threadId: "other" } },
          { scope: { ...receipt.scope, allocationId: "other" } },
        ]) {
          const f = fixture();
          f.guest.mockResolvedValueOnce(
            encode({ status: "prepared", receipt: { ...receipt, ...change } }),
          );
          expect(yield* f.prepare("sandbox", "environment", input).pipe(Effect.flip)).toMatchObject(
            { _tag: "ThreadVmComputeError", operation: "setup" },
          );
        }
      }),
  );
  it.effect(
    "does not run setup on paused or differently assigned VMs and sanitizes transport errors",
    () =>
      Effect.gen(function* () {
        const f = fixture();
        f.transport.mockResolvedValueOnce(Response.json({ ...info, state: "paused" }));
        yield* f.prepare("sandbox", "environment", input).pipe(Effect.flip);
        expect(f.guest).not.toHaveBeenCalled();
        f.guest.mockRejectedValueOnce(
          new Error("transport-secret management-secret private-output"),
        );
        const error = yield* f.prepare("sandbox", "environment", input).pipe(Effect.flip);
        expect(String(error)).not.toContain("secret");
        expect(error.message).toContain("unconfirmed");
      }),
  );
});
