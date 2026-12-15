import * as Effect from "effect/Effect";
import * as Encoding from "effect/Encoding";
import * as Redacted from "effect/Redacted";
import { mintThreadVmRepositoryCredential } from "./ThreadVmRepositoryCredentials.ts";
import { workspaceGit } from "./ThreadWorkspaceGit.ts";

export const GITHUB_REPOSITORY = /^github\.com\/[a-z0-9-]+\/[a-z0-9_.-]+$/iu;

export const githubFetchEnvironment = (token: Redacted.Redacted<string>) => ({
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader",
  GIT_CONFIG_VALUE_0: `Authorization: Basic ${Encoding.encodeBase64(`x-access-token:${Redacted.value(token)}`)}`,
  GIT_CONFIG_KEY_1: "http.followRedirects",
  GIT_CONFIG_VALUE_1: "false",
  GIT_TRACE_CURL: "0",
  GIT_CURL_VERBOSE: "0",
});

export const threadGithubRepository = (canonicalKeys: ReadonlyArray<string> | undefined) => {
  const github = canonicalKeys?.filter((key) => GITHUB_REPOSITORY.test(key)) ?? [];
  return github.length === 1 ? github[0] : undefined;
};

export const fetchThreadVmRepositoryCommit =
  (canonicalKey: string) => (checkout: string, commit: string) =>
    Effect.gen(function* () {
      const { token } = yield* mintThreadVmRepositoryCredential(canonicalKey);
      yield* workspaceGit(
        checkout,
        ["fetch", "--no-tags", "--no-write-fetch-head", `https://${canonicalKey}.git`, commit],
        { env: githubFetchEnvironment(token) },
      );
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not fetch a move's base history from GitHub.", error.message),
      ),
    );
