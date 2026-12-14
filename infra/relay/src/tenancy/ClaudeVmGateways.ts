import type { PgClient } from "@effect/sql-pg/PgClient";
import {
  ClaudeVmGatewayError,
  type ClaudeVmGatewayErrorCode,
  type RelayClaudeVmGateway,
} from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { RelaySecretBox } from "../auth/SecretBox.ts";

export interface ClaudeVmGatewayActor {
  readonly organizationId: string;
  readonly userId: string;
}

export interface SealedClaudeVmGatewayToken {
  readonly sealed: string;
  readonly hint: string;
}

const stateColumns = `epoch, status, error_code AS "errorCode", base_url AS "baseUrl",
  token_hint AS "tokenHint", checked_at AS "checkedAt"`;
const disconnectedState: RelayClaudeVmGateway = {
  status: "disconnected",
  errorCode: null,
  baseUrl: null,
  tokenHint: null,
  checkedAt: null,
  epoch: 0,
};
const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const refuse = (reason: ClaudeVmGatewayError["reason"]) => new ClaudeVmGatewayError({ reason });
const healthStatus = (errorCode: ClaudeVmGatewayErrorCode | null) =>
  errorCode ? "failing" : "connected";

const makeAdminTransaction =
  (sql: PgClient) =>
  <E, R>(
    actor: ClaudeVmGatewayActor,
    expected: "disconnected" | number,
    write: (timestamp: string) => Effect.Effect<ReadonlyArray<RelayClaudeVmGateway>, E, R>,
  ) =>
    Effect.gen(function* () {
      const timestamp = yield* now;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const admins = yield* sql`SELECT 1 FROM relay_organization_members
            WHERE organization_id=${actor.organizationId} AND user_id=${actor.userId} AND role='admin' FOR SHARE`;
          if (!admins.length) return yield* refuse("access_denied");
          if (expected === "disconnected")
            yield* sql`INSERT INTO relay_claude_vm_gateways(organization_id,status,updated_at)
              VALUES(${actor.organizationId},'disconnected',${timestamp}) ON CONFLICT DO NOTHING`;
          const [current = disconnectedState] = yield* sql<RelayClaudeVmGateway>`SELECT
            ${sql.literal(stateColumns)} FROM relay_claude_vm_gateways
            WHERE organization_id=${actor.organizationId} FOR UPDATE`;
          if (expected === "disconnected" && current.status !== "disconnected")
            return yield* refuse("already_connected");
          if (expected !== "disconnected" && current.status === "disconnected")
            return yield* refuse("not_connected");
          if (expected !== "disconnected" && current.epoch !== expected)
            return yield* refuse("stale");
          const [row = disconnectedState] = yield* write(timestamp);
          return row;
        }),
      );
    });

const makeForwarding = (sql: PgClient, secrets: RelaySecretBox["Service"]) => ({
  readForForwarding: Effect.fn("claude_vm_gateway.read_for_forwarding")(function* (
    organizationId: string,
  ) {
    const [row] = yield* sql<{
      epoch: number;
      status: "connected" | "failing";
      errorCode: ClaudeVmGatewayErrorCode | null;
      baseUrl: string;
      tokenSealed: string;
    }>`SELECT epoch, status, error_code AS "errorCode", base_url AS "baseUrl",
      token_sealed AS "tokenSealed" FROM relay_claude_vm_gateways
      WHERE organization_id=${organizationId} AND status<>'disconnected'`;
    if (!row) return null;
    const { tokenSealed, ...gateway } = row;
    return { ...gateway, token: yield* secrets.open(tokenSealed) };
  }),
  recordHealth: Effect.fn("claude_vm_gateway.record_health")(function* (
    organizationId: string,
    epoch: number,
    errorCode: ClaudeVmGatewayErrorCode | null,
  ) {
    const timestamp = yield* now;
    const rows = yield* sql`UPDATE relay_claude_vm_gateways SET status=${healthStatus(errorCode)},
      error_code=${errorCode},checked_at=${timestamp},updated_at=${timestamp}
      WHERE organization_id=${organizationId} AND epoch=${epoch} AND status<>'disconnected'
      RETURNING organization_id`;
    return rows.length === 1;
  }),
});

export function makeClaudeVmGateways(sql: PgClient, secrets: RelaySecretBox["Service"]) {
  const asAdmin = makeAdminTransaction(sql);
  const returningState = sql.literal(stateColumns);
  return {
    read: Effect.fn("claude_vm_gateway.read")(function* (organizationId: string) {
      const [row] = yield* sql<RelayClaudeVmGateway>`SELECT ${returningState}
        FROM relay_claude_vm_gateways WHERE organization_id=${organizationId}`;
      return row ?? disconnectedState;
    }),
    connect: (actor: ClaudeVmGatewayActor, baseUrl: string, token: SealedClaudeVmGatewayToken) =>
      asAdmin(
        actor,
        "disconnected",
        (timestamp) => sql<RelayClaudeVmGateway>`UPDATE relay_claude_vm_gateways SET epoch=epoch+1,
          status='connected',error_code=NULL,base_url=${baseUrl},token_sealed=${token.sealed},
          token_hint=${token.hint},checked_at=${timestamp},updated_at=${timestamp}
          WHERE organization_id=${actor.organizationId} RETURNING ${returningState}`,
      ).pipe(Effect.withSpan("claude_vm_gateway.connect")),
    update: (
      actor: ClaudeVmGatewayActor,
      expectedEpoch: number,
      baseUrl: string,
      token: SealedClaudeVmGatewayToken | null,
    ) =>
      asAdmin(
        actor,
        expectedEpoch,
        (timestamp) => sql<RelayClaudeVmGateway>`UPDATE relay_claude_vm_gateways SET epoch=epoch+1,
          status='connected',error_code=NULL,base_url=${baseUrl},
          token_sealed=COALESCE(${token?.sealed ?? null},token_sealed),
          token_hint=COALESCE(${token?.hint ?? null},token_hint),checked_at=${timestamp},updated_at=${timestamp}
          WHERE organization_id=${actor.organizationId} RETURNING ${returningState}`,
      ).pipe(Effect.withSpan("claude_vm_gateway.update")),
    recordTest: (
      actor: ClaudeVmGatewayActor,
      expectedEpoch: number,
      errorCode: ClaudeVmGatewayErrorCode | null,
    ) =>
      asAdmin(
        actor,
        expectedEpoch,
        (timestamp) => sql<RelayClaudeVmGateway>`UPDATE relay_claude_vm_gateways
          SET status=${healthStatus(errorCode)},error_code=${errorCode},checked_at=${timestamp},
          updated_at=${timestamp} WHERE organization_id=${actor.organizationId} RETURNING ${returningState}`,
      ).pipe(Effect.withSpan("claude_vm_gateway.record_test")),
    disconnect: (actor: ClaudeVmGatewayActor, expectedEpoch: number) =>
      asAdmin(
        actor,
        expectedEpoch,
        (timestamp) => sql<RelayClaudeVmGateway>`UPDATE relay_claude_vm_gateways SET epoch=epoch+1,
          status='disconnected',error_code=NULL,base_url=NULL,token_sealed=NULL,token_hint=NULL,
          checked_at=NULL,updated_at=${timestamp}
          WHERE organization_id=${actor.organizationId} RETURNING ${returningState}`,
      ).pipe(Effect.withSpan("claude_vm_gateway.disconnect")),
    ...makeForwarding(sql, secrets),
  };
}

export type ClaudeVmGateways = ReturnType<typeof makeClaudeVmGateways>;
