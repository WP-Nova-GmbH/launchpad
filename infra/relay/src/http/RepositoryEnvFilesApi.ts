import {
  RELAY_ENV_FILE_TOTAL_MAX_BYTES,
  RelayClientPrincipal,
  RelayUpdateRepositoryEnvFiles,
} from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { HttpServerRequest } from "effect/unstable/http/HttpServerRequest";
import { RelaySecretBox } from "../auth/SecretBox.ts";
import { RelayDb } from "../db.ts";
import * as EnvFiles from "../jobs/RepositoryEnvFiles.ts";
import { mapRelayCommonApiErrors, relayInternalErrorResponse } from "./Api.ts";
import {
  lockMaintainableRepository,
  requireMaintainableRepository,
  resolveMembership,
} from "./TenancyApi.ts";
import { tenancyConflict, tenancyInvalid } from "./tenancyErrors.ts";

// JSON escaping and entry metadata make a request larger than the bytes it saves. Eight
// times the budget fits any realistic file; a flood of tiny keys is refused as over the limit.
const maxRequestBytes = RELAY_ENV_FILE_TOTAL_MAX_BYTES * 8;
const decodeUpdate = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayUpdateRepositoryEnvFiles),
);
const invalid = () => tenancyInvalid("env_files_invalid");

/** Keep parser causes, including the rejected body, out of HTTP errors and telemetry. */
const readUpdate = Effect.fnUntraced(function* (request: HttpServerRequest) {
  const type = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  if (type && type !== "application/json") return yield* invalid();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const body = yield* request.stream.pipe(
    Stream.runFoldEffect(
      () => ({ bytes: 0, text: "" }),
      ({ bytes, text }, chunk) =>
        bytes + chunk.byteLength > maxRequestBytes
          ? tenancyInvalid("env_files_limit")
          : Effect.try(() => ({
              bytes: bytes + chunk.byteLength,
              text: text + decoder.decode(chunk, { stream: true }),
            })).pipe(Effect.catch(invalid)),
    ),
    Effect.catchTag("HttpServerError", invalid),
  );
  const text = body.text + (yield* Effect.try(() => decoder.decode()).pipe(Effect.catch(invalid)));
  return yield* decodeUpdate(text).pipe(Effect.catch(invalid));
});

export const getRepositoryEnvFiles = Effect.fn("relay.api.repository_env_files.get")(function* (
  repositoryId: string,
) {
  const { userId } = yield* RelayClientPrincipal;
  const membership = yield* resolveMembership({ userId });
  const repository = yield* requireMaintainableRepository({ membership, repositoryId });
  const scope = { organizationId: repository.organizationId, repositoryId };
  const sql = (yield* RelayDb).$client;
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        yield* lockMaintainableRepository(sql, { ...scope, userId }, "read");
        return yield* EnvFiles.getRepositoryEnvFiles(sql, scope).pipe(
          Effect.catch(() => relayInternalErrorResponse("persistence_failed")),
        );
      }),
    )
    .pipe(Effect.catchTag("SqlError", () => relayInternalErrorResponse("persistence_failed")));
}, mapRelayCommonApiErrors("not_authorized"));

export const updateRepositoryEnvFiles = Effect.fn("relay.api.repository_env_files.update")(
  function* (repositoryId: string, request: HttpServerRequest) {
    const { userId } = yield* RelayClientPrincipal;
    const membership = yield* resolveMembership({ userId });
    const organizationId = membership.organization.organizationId;
    yield* requireMaintainableRepository({ membership, repositoryId });
    const payload = yield* readUpdate(request);
    const sql = (yield* RelayDb).$client;
    const box = yield* RelaySecretBox;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* lockMaintainableRepository(sql, { organizationId, repositoryId, userId }, "write");
          return yield* EnvFiles.updateRepositoryEnvFiles(
            sql,
            box,
            { organizationId, repositoryId },
            payload,
          ).pipe(
            Effect.catchTag(
              "RepositoryEnvFilesError",
              Effect.fnUntraced(function* ({ reason }) {
                switch (reason) {
                  case "conflict":
                    return yield* tenancyConflict("env_files_changed");
                  case "invalid":
                    return yield* tenancyInvalid("env_files_invalid");
                  case "limit":
                    return yield* tenancyInvalid("env_files_limit");
                  case "storage":
                    return yield* relayInternalErrorResponse("persistence_failed");
                }
              }),
            ),
          );
        }),
      )
      .pipe(Effect.catchTag("SqlError", () => relayInternalErrorResponse("persistence_failed")));
  },
  mapRelayCommonApiErrors("not_authorized"),
);
