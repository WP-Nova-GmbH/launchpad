import type * as Path from "effect/Path";
import {
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type OrganizationSkillPaths,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import { ProviderAdapterValidationError } from "../Errors.ts";

export const readSelectedManifests = Effect.fn("readSelectedManifests")(function* (
  provider: "claudeAgent" | "codex",
  paths: OrganizationSkillPaths,
  fileSystem: FileSystem.FileSystem,
) {
  return yield* Effect.forEach(paths, ({ name, path }) =>
    fileSystem.readFileString(path).pipe(
      Effect.map((contents) => ({ name, path, contents })),
      Effect.mapError(
        () =>
          new ProviderAdapterValidationError({
            provider,
            operation: "sendTurn",
            issue: `Could not read the selected organization skill "${name}".`,
          }),
      ),
    ),
  );
});

export function organizationSkillInstructions(
  skills: ReadonlyArray<{ name: string; path: string; contents: string }>,
  promptLength: number,
  fsPath: Path.Path,
) {
  const locations = skills.map(
    ({ name, path }) =>
      `Use the selected organization skill "${name}" at ${path}. Resolve its helper files relative to ${fsPath.dirname(path)}.`,
  );
  // An uploaded manifest can exceed the prompt limit. Its exact file is still
  // available to the Agent; never truncate skill instructions halfway through.
  let remaining = PROVIDER_SEND_TURN_MAX_INPUT_CHARS - promptLength - locations.join("\n\n").length;
  return skills.map(({ contents }, index) => {
    const heading = locations[index]!;
    if (contents.length + 2 > remaining) return heading;
    remaining -= contents.length + 2;
    return `${heading}\n\n${contents}`;
  });
}
