import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { writeThreadVmClaudePass } from "../cli/threadVmClaudePass.ts";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { THREAD_VM_IDENTITY_SECRET } from "./ThreadVmEnrollment.ts";
import { mintThreadVmClaudePass, ThreadVmClaudePassError } from "./ThreadVmClaudePass.ts";

const pass = "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ0aHJlYWQifQ.c2lnbmF0dXJl";
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const vm = {
  operationId: "00000000-0000-4000-8000-000000000001",
  scope: { allocationId: "allocation", threadId: "thread", repositoryId: "repo", generation: 2 },
  environmentId: "vm-environment",
  relayUrl: "https://relay.test",
  relayIssuer: "https://issuer.test",
  environmentCredential: "vm-credential-canary",
  cloudMintPublicKey: "key",
};

function fixture(options?: {
  readonly body?: unknown;
  readonly status?: number;
  readonly enrolled?: boolean;
  readonly environmentId?: string;
  readonly platform?: NodeJS.Platform;
  readonly workflowGuest?: boolean;
  readonly respond?: Effect.Effect<void>;
}) {
  const requests: { url: string; body: unknown; authorization: string | undefined }[] = [];
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(HostProcessPlatform, options?.platform ?? "linux"),
      Effect.provide(
        FileSystem.layerNoop({
          exists: (path) =>
            Effect.succeed(
              path === "/etc/launchpad/workflow-guest" && options?.workflowGuest === true,
            ),
        }),
      ),
      Effect.provideService(ServerSecretStore, {
        get: (name) =>
          Effect.succeed(
            name === THREAD_VM_IDENTITY_SECRET && options?.enrolled !== false
              ? Option.some(new TextEncoder().encode(encode(vm)))
              : Option.none(),
          ),
        set: () => Effect.die("Claude pass helper must not store a pass"),
        create: () => Effect.die("Claude pass helper must not store a pass"),
        remove: () => Effect.die("Claude pass helper must not modify secrets"),
        getOrCreateRandom: () => Effect.die("Claude pass helper must not create identity"),
      }),
      Effect.provideService(ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(
          EnvironmentId.make(options?.environmentId ?? vm.environmentId),
        ),
      }),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.gen(function* () {
            requests.push({
              url: request.url,
              authorization: request.headers.authorization,
              body:
                request.body._tag === "Uint8Array"
                  ? new TextDecoder().decode(request.body.body)
                  : null,
            });
            if (options?.respond) yield* options.respond;
            return HttpClientResponse.fromWeb(
              request,
              Response.json(options?.body ?? { pass, expiresAt: "2099-01-01T00:00:00.000Z" }, {
                status: options?.status ?? 200,
              }),
            );
          }),
        ),
      ),
    );
  return { requests, provide };
}

const refusal = (f: ReturnType<typeof fixture>) =>
  mintThreadVmClaudePass().pipe(f.provide, Effect.flip);

describe("VM Claude gateway pass helper", () => {
  it.effect("mints a pass for the installed VM scope with the environment credential", () =>
    Effect.gen(function* () {
      const f = fixture();
      expect(Redacted.value(yield* mintThreadVmClaudePass().pipe(f.provide))).toBe(pass);
      expect(f.requests).toEqual([
        {
          url: "https://relay.test/v1/environments/vm-environment/threads/thread/credentials/claude",
          authorization: "Bearer vm-credential-canary",
          body: '{"generation":2}',
        },
      ]);
    }),
  );

  it.effect("mints a workflow guest's pass for the proxy that serves its workflow user", () =>
    Effect.gen(function* () {
      const f = fixture({ workflowGuest: true });
      expect(Redacted.value(yield* mintThreadVmClaudePass().pipe(f.provide))).toBe(pass);
      expect(f.requests.map(({ url }) => url)).toEqual([
        "https://relay.test/v1/environments/vm-environment/threads/thread/credentials/claude",
      ]);
    }),
  );

  for (const [name, options] of [
    ["a non-Linux host", { platform: "darwin" }],
    ["an unenrolled machine", { enrolled: false }],
    ["a stale environment identity", { environmentId: "another-environment" }],
  ] as const) {
    it.effect(`refuses ${name} before any relay request`, () =>
      Effect.gen(function* () {
        const f = fixture(options);
        expect((yield* refusal(f)).reason).toBe("not_managed");
        expect(f.requests).toEqual([]);
      }),
    );
  }

  it.effect("reports a relay refusal without echoing the credential or the body", () =>
    Effect.gen(function* () {
      const f = fixture({
        status: 404,
        body: {
          _tag: "RelayTenancyNotFoundError",
          code: "tenancy_not_found",
          reason: "thread_not_found",
          traceId: "trace-vm-credential-canary",
        },
      });
      const error = yield* refusal(f);
      expect(error.reason).toBe("refused");
      expect(error.message).not.toContain("canary");
    }),
  );

  for (const [name, options] of [
    ["a relay failure", { status: 500, body: { message: "vm-credential-canary" } }],
    ["a malformed pass", { body: { pass: "not a jwt", expiresAt: "2099-01-01T00:00:00.000Z" } }],
  ] as const) {
    it.effect(`treats ${name} as unavailable`, () =>
      Effect.gen(function* () {
        const error = yield* refusal(fixture(options));
        expect(error.reason).toBe("unavailable");
        expect(error.message).not.toContain("canary");
      }),
    );
  }

  it.effect("gives up after ten seconds", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const f = fixture({
        respond: Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const work = yield* refusal(f).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* TestClock.adjust("10 seconds");
      expect((yield* Fiber.join(work)).reason).toBe("unavailable");
    }),
  );
});

describe("VM Claude gateway pass output", () => {
  const withExitCode = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => process.exitCode),
      () => effect,
      (previous) =>
        Effect.sync(() => {
          process.exitCode = previous;
        }),
    );

  it.effect("prints only the pass on stdout", () =>
    withExitCode(
      Effect.gen(function* () {
        yield* writeThreadVmClaudePass(Effect.succeed(Redacted.make(pass)));
        expect(yield* TestConsole.logLines).toEqual([pass]);
        expect(yield* TestConsole.errorLines).toEqual([]);
        expect(process.exitCode).toBeUndefined();
      }),
    ).pipe(Effect.provide(TestConsole.layer)),
  );

  it.effect("prints one reason on stderr and exits non-zero on failure", () =>
    withExitCode(
      Effect.gen(function* () {
        const failure = new ThreadVmClaudePassError({ reason: "refused" });
        yield* writeThreadVmClaudePass(Effect.fail(failure));
        expect(yield* TestConsole.logLines).toEqual([]);
        expect(yield* TestConsole.errorLines).toEqual([failure.message]);
        expect(process.exitCode).toBe(1);
      }),
    ).pipe(Effect.provide(TestConsole.layer)),
  );
});
