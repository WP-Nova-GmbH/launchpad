import { type ModelSelection, ProviderInstanceId, type ServerSettings } from "@t3tools/contracts";

export const VM_CLAUDE_TEXT_GENERATION_MODEL = "claude-haiku-5-5";

type TextGenerationSettings = Pick<
  ServerSettings,
  "textGenerationModelSelection" | "sourceControlWriterModelSelection"
>;

export const vmTextGenerationSettings = <S extends TextGenerationSettings>(
  settings: S,
  threadModel: ModelSelection | undefined,
  vmMode: boolean,
): S =>
  vmMode && threadModel?.instanceId === "claudeAgent"
    ? {
        ...settings,
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: VM_CLAUDE_TEXT_GENERATION_MODEL,
        },
        sourceControlWriterModelSelection: null,
      }
    : settings;
