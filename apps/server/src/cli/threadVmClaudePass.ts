import * as Console from "effect/Console";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Command } from "effect/unstable/cli";
import { FetchHttpClient } from "effect/unstable/http";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { mintThreadVmClaudePass, ThreadVmClaudePassError } from "../relay/ThreadVmClaudePass.ts";
import { resolveCliAuthConfig } from "./config.ts";

const mintWithVmConfig = Effect.gen(function* () {
  const config = yield* resolveCliAuthConfig(
    { baseDir: Option.some("/home/user/.launchpad") },
    Option.some("None"),
  ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})));
  return yield* mintThreadVmClaudePass().pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerSecretStore.layer,
        ServerEnvironment.identityLayer,
        FetchHttpClient.layer,
      ).pipe(Layer.provide(ServerConfig.layer(config))),
    ),
  );
});

const isPassError = Schema.is(ThreadVmClaudePassError);

export const writeThreadVmClaudePass = <E, R>(
  mint: Effect.Effect<Redacted.Redacted<string>, E, R>,
) =>
  mint.pipe(
    Effect.flatMap((pass) => Console.log(Redacted.value(pass))),
    Effect.catch((error) =>
      Console.error(
        isPassError(error) ? error.message : "Could not obtain a Launchpad gateway pass.",
      ).pipe(
        Effect.andThen(
          Effect.sync(() => {
            process.exitCode = 1;
          }),
        ),
      ),
    ),
  );

export const threadVmClaudePassCommand = Command.make("__thread-vm-claude-pass").pipe(
  Command.unlisted,
  Command.withHandler(() => writeThreadVmClaudePass(mintWithVmConfig)),
);
