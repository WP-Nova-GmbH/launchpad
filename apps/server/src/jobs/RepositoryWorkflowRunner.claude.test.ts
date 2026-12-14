import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { harness, test, workflow } from "./RepositoryWorkflowRunner.test-fixture.ts";
import { prepareVmWorkflow } from "./RepositoryWorkflowRunner.vm-fixture.ts";
import * as Store from "./WorkflowRunStore.ts";

it.effect.each([
  { driver: "claudeAgent", started: true },
  { driver: "cursor", started: false },
])(
  "starts a VM run only on a provider with a workflow VM runtime ($driver)",
  ({ driver, started }) =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const codex = (yield* Ref.get(h.providers))[0]!;
        const instanceId = ProviderInstanceId.make(driver);
        yield* Ref.set(h.providers, [
          codex,
          {
            ...codex,
            instanceId,
            driver: ProviderDriverKind.make(driver),
            continuation: { groupKey: `${driver}:test-home` },
          },
        ]);
        const steps = workflow.definition.steps.map((step) =>
          step.kind === "agent"
            ? { ...step, modelSelection: { instanceId, model: "model" } }
            : step,
        );
        const { fence, binding, start } = yield* prepareVmWorkflow(h, steps);
        yield* fence.activate(binding);
        const runner = yield* h.newRunner;
        const result = yield* runner.handle(start);
        const run = yield* (yield* Store.WorkflowRunStore).get(start.jobId);
        if (started) {
          assert.equal(run?.providerContinuation?.driver, driver);
          assert.equal(run?.providerContinuation?.continuationKey, `${driver}:test-home`);
        } else {
          assert.isNull(run);
          assert.equal(result.outcome, "unavailable");
          assert.include(result.detail ?? "", "Codex or Claude provider");
        }
      }),
    ),
);
