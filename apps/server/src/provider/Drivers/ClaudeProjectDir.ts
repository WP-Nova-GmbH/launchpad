import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const MAX_SANITIZED_LENGTH = 200;
const PROJECT_DIR_OVERRIDE = /^[A-Za-z0-9_-]{1,64}$/;

const javaStringHash = (value: string) => {
  let hash = 0;
  for (let index = 0; index < value.length; index++)
    hash = ((hash << 5) - hash + value.charCodeAt(index)) | 0;
  return hash;
};

export const encodeClaudeProjectDir = (canonicalCwd: string) => {
  const sanitized = canonicalCwd.replace(/[^a-zA-Z0-9]/g, "-");
  return sanitized.length <= MAX_SANITIZED_LENGTH
    ? sanitized
    : `${sanitized.slice(0, MAX_SANITIZED_LENGTH)}-${Math.abs(javaStringHash(canonicalCwd)).toString(36)}`;
};

export const claudeProjectDirName = (
  canonicalCwd: string,
  environment: {
    readonly CLAUDE_CONFIG_DIR?: string;
    readonly CLAUDE_CODE_PROJECT_DIR_NAME?: string;
  },
) => {
  const override = environment.CLAUDE_CONFIG_DIR
    ? environment.CLAUDE_CODE_PROJECT_DIR_NAME
    : undefined;
  return override && PROJECT_DIR_OVERRIDE.test(override)
    ? override
    : encodeClaudeProjectDir(canonicalCwd);
};

export const canonicalClaudeCwd = Effect.fnUntraced(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolved = path.resolve(cwd);
  const real = yield* fs.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
  return (yield* HostProcessPlatform) === "darwin" ? real.normalize("NFC") : real;
});
