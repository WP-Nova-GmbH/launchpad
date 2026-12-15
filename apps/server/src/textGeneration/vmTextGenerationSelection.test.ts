import { ProviderInstanceId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { vmTextGenerationSettings } from "./vmTextGenerationSelection.ts";

const selection = (instanceId: string, model: string) => ({
  instanceId: ProviderInstanceId.make(instanceId),
  model,
});
const settings = {
  textGenerationModelSelection: selection("codex", "gpt-5-mini"),
  sourceControlWriterModelSelection: selection("codex", "gpt-5"),
};

it("gives a Claude VM thread Claude's small model for every text", () => {
  expect(
    vmTextGenerationSettings(settings, selection("claudeAgent", "claude-opus-4-5"), true),
  ).toEqual({
    textGenerationModelSelection: selection("claudeAgent", "claude-haiku-5-5"),
    sourceControlWriterModelSelection: null,
  });
});

it("keeps the configured selection for Codex VM threads and outside VMs", () => {
  expect(vmTextGenerationSettings(settings, selection("codex", "gpt-5"), true)).toBe(settings);
  expect(
    vmTextGenerationSettings(settings, selection("claudeAgent", "claude-opus-4-5"), false),
  ).toBe(settings);
  expect(vmTextGenerationSettings(settings, undefined, true)).toBe(settings);
});
