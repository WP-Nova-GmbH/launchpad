import * as NodeCrypto from "node:crypto";
import type { RelayThreadVmSetupInput } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import type { ProcessRunner } from "../processRunner.ts";

export type ThreadVmCardRebuild = NonNullable<
  NonNullable<RelayThreadVmSetupInput["workflow"]>["cardRebuild"]
>;

export const CARD_PUBLISHED_HEAD_REF = "refs/t3/transfer/card-head";
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

export const cardRebuildDigest = (rebuild: Pick<ThreadVmCardRebuild, "patch">) =>
  NodeCrypto.createHash("sha256")
    .update(rebuild.patch === null ? "base" : `patch:${rebuild.patch}`)
    .digest("hex");

export function validCardRebuild(rebuild: ThreadVmCardRebuild) {
  if (rebuild.patch === null) return rebuild.resultId === null && !rebuild.patchSha256;
  return (
    rebuild.resultId !== null &&
    (rebuild.patchSha256 === undefined ||
      NodeCrypto.createHash("sha256").update(rebuild.patch).digest("hex") === rebuild.patchSha256)
  );
}

export const cardRebuildNotice = (rebuild: ThreadVmCardRebuild) =>
  rebuild.patch !== null
    ? "Rebuilt the workspace from the base commit and the latest saved result"
    : "Rebuilt the workspace from the base commit";

export const importCardPublishedHead = <E>(
  git: (args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) => Effect.Effect<string, E>,
  input: { readonly remote: string; readonly branch: string; readonly env: NodeJS.ProcessEnv },
  invalid: E,
) =>
  Effect.gen(function* () {
    const ref = `refs/heads/${input.branch}`;
    const listed = (yield* git(["ls-remote", "--refs", "--", input.remote, ref], input.env)).trim();
    if (listed === "") return null;
    const [sha, observed, ...rest] = listed.split(/\s+/u);
    if (rest.length || observed !== ref || !sha || !oid.test(sha))
      return yield* Effect.fail(invalid);
    yield* git(["fetch", "--no-tags", "--no-write-fetch-head", input.remote, sha], input.env);
    yield* git(["update-ref", CARD_PUBLISHED_HEAD_REF, sha]);
    return sha;
  });

export const applyCardRebuildPatch = (
  runner: ProcessRunner["Service"],
  workspaceRoot: string,
  patch: string,
  env: NodeJS.ProcessEnv,
) =>
  patch.trim() === ""
    ? Effect.succeed(true)
    : runner
        .run({
          command: "git",
          args: ["-C", workspaceRoot, "apply", "--binary", "--whitespace=nowarn", "-"],
          stdin: patch,
          env,
          timeout: "15 minutes",
          maxOutputBytes: 65536,
          outputMode: "truncate",
        })
        .pipe(
          Effect.map((result) => result.code === 0 && !result.timedOut),
          Effect.orElseSucceed(() => false),
        );
