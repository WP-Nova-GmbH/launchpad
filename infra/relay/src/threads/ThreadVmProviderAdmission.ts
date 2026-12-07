import type { PgClient } from "@effect/sql-pg/PgClient";
import { ModelSelection } from "@t3tools/contracts";
import { ClaudeVmGatewayError } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { tenancyNotFound } from "../http/tenancyErrors.ts";
import {
  makeThreadVmCodexAuthStore,
  type ThreadVmCodexAuthIdentity,
} from "./ThreadVmCodexAuthStore.ts";

export const threadVmSeedAndModelSql = (sql: PgClient) =>
  sql`LEFT JOIN LATERAL(SELECT initial_state::jsonb AS state FROM relay_thread_vm_setups s
    JOIN relay_thread_vm_allocations a USING(allocation_id)
    WHERE a.thread_id=t.thread_id AND initial_state IS NOT NULL ORDER BY a.allocation_id LIMIT 1) seed ON true
  LEFT JOIN LATERAL(SELECT event_json->'payload'->'modelSelection' AS value FROM relay_thread_history
    WHERE thread_id=t.thread_id AND event_json->>'type' IN('thread.created','thread.meta-updated')
      AND event_json->'payload'->'modelSelection' IS NOT NULL ORDER BY cursor DESC LIMIT 1) model ON true`;

const decodeModelSelection = Schema.decodeUnknownOption(ModelSelection);

export const threadVmProviderInstance = Effect.fn("relay.thread_vm.provider_instance")(function* (
  sql: PgClient,
  threadId: string,
) {
  const [row] = yield* sql<{
    modelSelection: unknown;
  }>`SELECT COALESCE(model.value, seed.state->'modelSelection') AS "modelSelection"
    FROM (SELECT ${threadId}::varchar AS thread_id) t ${threadVmSeedAndModelSql(sql)}`;
  if (row?.modelSelection == null) return "codex";
  return Option.match(decodeModelSelection(row.modelSelection), {
    onNone: () => undefined,
    onSome: (selection) => selection.instanceId,
  });
});

export const requireVmProviderAdmission = Effect.fn("relay.thread_vm.provider_admission")(
  function* (sql: PgClient, identity: ThreadVmCodexAuthIdentity) {
    const instance = yield* threadVmProviderInstance(sql, identity.threadId);
    if (instance === "codex")
      return yield* makeThreadVmCodexAuthStore(sql).requireAcknowledged(identity);
    if (instance !== "claudeAgent") return yield* tenancyNotFound("thread_not_found");
    const gateway =
      yield* sql`SELECT 1 FROM relay_claude_vm_gateways WHERE organization_id=${identity.organizationId}
        AND status<>'disconnected' FOR SHARE`;
    if (!gateway.length) return yield* new ClaudeVmGatewayError({ reason: "not_connected" });
  },
);
