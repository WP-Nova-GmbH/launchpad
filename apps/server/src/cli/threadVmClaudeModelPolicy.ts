import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/unstable/cli";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  resolveClaudeModelsForVersion,
} from "../provider/ClaudeModelCatalog.ts";

const ClaudeModelPolicy = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  defaultModel: Schema.String,
  models: Schema.Array(Schema.Struct({ slug: Schema.String, name: Schema.String })),
});

const encodePolicy = Schema.encodeEffect(Schema.fromJsonString(ClaudeModelPolicy));

export function managedClaudeModelPolicy(claudeVersion: string) {
  const models = resolveClaudeModelsForVersion(BUNDLED_CLAUDE_MODEL_CATALOG, claudeVersion);
  const defaultModel = (models.find((model) => model.isDefault) ?? models[0])?.slug;
  if (!defaultModel) return null;
  return {
    schemaVersion: 1 as const,
    defaultModel,
    models: models.map(({ slug, name }) => ({ slug, name })),
  };
}

export const threadVmClaudeModelPolicyCommand = Command.make("__thread-vm-claude-model-policy", {
  claudeVersion: Flag.String("claude-version"),
}).pipe(
  Command.unlisted,
  Command.withHandler(({ claudeVersion }) => {
    const policy = managedClaudeModelPolicy(claudeVersion);
    return policy
      ? encodePolicy(policy).pipe(Effect.flatMap(Console.log))
      : Console.error(`No built-in Claude models support Claude Code ${claudeVersion}.`).pipe(
          Effect.andThen(
            Effect.sync(() => {
              process.exitCode = 1;
            }),
          ),
        );
  }),
);
