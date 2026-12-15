import {
  ClaudeVmGatewayError,
  claudeGatewayHostChanged,
  RelayApi,
  RelayAuthInvalidError,
  RelayClientPrincipal,
  RelayInternalError,
  RelayTenancyConflictError,
  RelayTenancyForbiddenError,
  RelayTenancyInvalidError,
  RelayTenancyNotFoundError,
  type RelayClaudeVmGatewayConnect,
  type RelayClaudeVmGatewayUpdate,
  type RelayOrgRole,
} from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import { RelaySecretBox } from "../auth/SecretBox.ts";
import { RelayDb } from "../db.ts";
import { ClaudeGatewayHttp } from "../tenancy/ClaudeGatewayHttp.ts";
import { parseClaudeGatewayBaseUrl } from "../tenancy/ClaudeGatewayProbe.ts";
import {
  makeClaudeVmGateways,
  type ClaudeVmGatewayActor,
  type ClaudeVmGateways,
} from "../tenancy/ClaudeVmGateways.ts";
import { appendRelayCredentialResponseHeaders, relayInternalErrorResponse } from "./Api.ts";
import { requireAdmin, resolveMembership } from "./TenancyApi.ts";

const refuse = (reason: ClaudeVmGatewayError["reason"]) => new ClaudeVmGatewayError({ reason });
const ClaudeVmGatewayWireError = Schema.Union([
  ClaudeVmGatewayError,
  RelayAuthInvalidError,
  RelayTenancyForbiddenError,
  RelayTenancyNotFoundError,
  RelayTenancyConflictError,
  RelayTenancyInvalidError,
  RelayInternalError,
]);
const isWireError = Schema.is(ClaudeVmGatewayWireError);

export const makeClaudeVmGatewayActions = (input: {
  readonly store: ClaudeVmGateways;
  readonly http: ClaudeGatewayHttp["Service"];
  readonly secrets: RelaySecretBox["Service"];
}) => {
  const { store, http, secrets } = input;
  const normalisedUrl = (baseUrl: string) => {
    const url = parseClaudeGatewayBaseUrl(baseUrl);
    return url ? Effect.succeed(url) : Effect.fail(refuse("invalid_url"));
  };
  const requireWorking = (baseUrl: string, token: string) =>
    http
      .probe(baseUrl, token)
      .pipe(
        Effect.flatMap((errorCode) => (errorCode ? Effect.fail(refuse(errorCode)) : Effect.void)),
      );
  const seal = (token: string) =>
    secrets.seal(token).pipe(Effect.map((sealed) => ({ sealed, hint: token.slice(-4) })));
  const stored = Effect.fn("claude_vm_gateway.action.stored")(function* (
    organizationId: string,
    expectedEpoch: number,
  ) {
    const current = yield* store.readForForwarding(organizationId);
    if (!current) return yield* refuse("not_connected");
    if (current.epoch !== expectedEpoch) return yield* refuse("stale");
    return current;
  });

  const status = (organizationId: string, role: RelayOrgRole) =>
    store
      .read(organizationId)
      .pipe(Effect.map((state) => (role === "admin" ? state : { ...state, tokenHint: null })));

  const connect = Effect.fn("claude_vm_gateway.action.connect")(function* (
    actor: ClaudeVmGatewayActor,
    payload: RelayClaudeVmGatewayConnect,
  ) {
    const baseUrl = yield* normalisedUrl(payload.baseUrl);
    if ((yield* store.read(actor.organizationId)).status !== "disconnected")
      return yield* refuse("already_connected");
    yield* requireWorking(baseUrl, payload.token);
    return yield* store.connect(actor, baseUrl, yield* seal(payload.token));
  });

  const update = Effect.fn("claude_vm_gateway.action.update")(function* (
    actor: ClaudeVmGatewayActor,
    payload: RelayClaudeVmGatewayUpdate,
  ) {
    if (payload.baseUrl === undefined && payload.token === undefined)
      return yield* refuse("invalid_request");
    const requestedUrl =
      payload.baseUrl === undefined ? null : yield* normalisedUrl(payload.baseUrl);
    const current = yield* stored(actor.organizationId, payload.expectedEpoch);
    if (
      requestedUrl &&
      payload.token === undefined &&
      claudeGatewayHostChanged(current.baseUrl, requestedUrl)
    )
      return yield* refuse("token_required");
    const baseUrl = requestedUrl ?? current.baseUrl;
    yield* requireWorking(baseUrl, payload.token ?? current.token);
    const token = payload.token === undefined ? null : yield* seal(payload.token);
    return yield* store.update(actor, payload.expectedEpoch, baseUrl, token);
  });

  const test = Effect.fn("claude_vm_gateway.action.test")(function* (
    actor: ClaudeVmGatewayActor,
    expectedEpoch: number,
  ) {
    const current = yield* stored(actor.organizationId, expectedEpoch);
    const errorCode = yield* http.probe(current.baseUrl, current.token);
    return yield* store.recordTest(actor, expectedEpoch, errorCode);
  });

  const disconnect = (actor: ClaudeVmGatewayActor, expectedEpoch: number) =>
    store.disconnect(actor, expectedEpoch);

  return { status, connect, update, test, disconnect };
};

const respond = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  appendRelayCredentialResponseHeaders.pipe(
    Effect.andThen(effect),
    Effect.catch((error): Effect.Effect<never, typeof ClaudeVmGatewayWireError.Type> =>
      isWireError(error) ? Effect.fail(error) : relayInternalErrorResponse("persistence_failed"),
    ),
  );

export const claudeVmGatewayApi = HttpApiBuilder.group(RelayApi, "claudeVmGateway", (handlers) =>
  Effect.gen(function* () {
    const secrets = yield* RelaySecretBox;
    const actions = makeClaudeVmGatewayActions({
      store: makeClaudeVmGateways((yield* RelayDb).$client, secrets),
      http: yield* ClaudeGatewayHttp,
      secrets,
    });
    const admin = Effect.gen(function* () {
      const { userId } = yield* RelayClientPrincipal;
      const membership = yield* requireAdmin({ userId });
      return { userId, organizationId: membership.organization.organizationId };
    });
    return handlers
      .handle("status", () =>
        respond(
          Effect.gen(function* () {
            const { userId } = yield* RelayClientPrincipal;
            const membership = yield* resolveMembership({ userId });
            return yield* actions.status(membership.organization.organizationId, membership.role);
          }),
        ),
      )
      .handle("connect", ({ payload }) =>
        respond(Effect.flatMap(admin, (actor) => actions.connect(actor, payload))),
      )
      .handle("update", ({ payload }) =>
        respond(Effect.flatMap(admin, (actor) => actions.update(actor, payload))),
      )
      .handle("test", ({ payload }) =>
        respond(Effect.flatMap(admin, (actor) => actions.test(actor, payload.expectedEpoch))),
      )
      .handle("disconnect", ({ payload }) =>
        respond(Effect.flatMap(admin, (actor) => actions.disconnect(actor, payload.expectedEpoch))),
      );
  }),
);
