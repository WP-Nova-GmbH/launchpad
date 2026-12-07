import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as CardIntake from "../boards/CardIntake.ts";
import { RelayDb } from "../db.ts";
import * as Sources from "../workflowSources/Store.ts";
import * as Fence from "./Fence.ts";
import { FRESHNESS_MS, WebhookError, type NormalizedEvent } from "./Linear.ts";

const isWebhookError = Schema.is(WebhookError);
export const admit = Effect.fn("workflowEvents.admit")(function* (event: NormalizedEvent) {
  const config = yield* Fence.configuration;
  if (!config) return yield* new WebhookError({ status: 503, code: "not_configured" });
  const { applicationId, organizationId } = config;
  const sql = (yield* RelayDb).$client;
  const received = (yield* DateTime.now).epochMilliseconds;
  if (event.kind === "ignored") {
    if (Math.abs(received - event.deliveredAt) > FRESHNESS_MS)
      return yield* new WebhookError({ status: 401, code: "stale_event" });
    return { duplicate: false, cards: 0 };
  }
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        yield* Fence.lock(applicationId, event.workspaceId);
        if ((yield* Sources.configuredFor(organizationId)) !== applicationId)
          return yield* new WebhookError({ status: 503, code: "not_configured" });
        const prior =
          yield* sql`SELECT 1 FROM relay_workflow_occurrences WHERE application_id=${applicationId} AND workspace_id=${event.workspaceId} AND event_key=${event.eventKey}`;
        if (prior.length) return { duplicate: true, cards: 0 };
        if (
          Math.abs(received - event.deliveredAt) > FRESHNESS_MS ||
          Date.parse(event.occurredAt) > received + FRESHNESS_MS
        )
          return yield* new WebhookError({ status: 401, code: "stale_event" });
        const stamp = yield* Fence.timestamp;
        const occurrenceId = `linear:${event.eventKey}`;
        const storeOccurrence = (
          facts: object,
        ) => sql`INSERT INTO relay_workflow_occurrences (occurrence_id,application_id,workspace_id,event_key,event_type,occurred_at,received_at,facts)
      VALUES (${occurrenceId},${applicationId},${event.workspaceId},${event.eventKey},${event.kind},${event.occurredAt},${stamp},${sql.json(facts)})`;
        if (event.kind === "revocation") {
          yield* storeOccurrence({});
          // Begin, disconnect and callback all take the attempt before its connection.
          const attempt = yield* Sources.attempt(organizationId, applicationId, true);
          const [connection] =
            yield* sql<Sources.Connection>`SELECT * FROM relay_workflow_connections
            WHERE organization_id=${organizationId} AND application_id=${applicationId} AND workspace_id=${event.workspaceId} FOR UPDATE`;
          if (
            !connection ||
            connection.status !== "connected" ||
            (connection.authorization_started_at &&
              Date.parse(connection.authorization_started_at) > Date.parse(event.occurredAt))
          )
            return { duplicate: false, cards: 0 };
          const cutoff = (yield* Fence.revocationCutoff(applicationId, event.workspaceId))!;
          const now = Date.parse(yield* Fence.timestamp);
          yield* sql`UPDATE relay_workflow_connections SET status='reconnect_required',authorization_epoch=authorization_epoch+1,
              credential_version=credential_version+1,payload_sealed=NULL,delivery_evidence=NULL,
              health='{"code":"reconnect_required","retryAt":null}'::jsonb WHERE connection_id=${connection.connection_id}`;
          // A later reconnect may continue, but it must commit against the new epoch.
          if (
            attempt?.connection_id === connection.connection_id &&
            attempt.expected_epoch === connection.authorization_epoch &&
            (attempt.status === "pending" ||
              (attempt.status === "exchanging" &&
                attempt.started_at &&
                Date.parse(attempt.started_at) > Date.parse(cutoff))) &&
            attempt.expires_at &&
            Date.parse(attempt.expires_at) > now
          )
            yield* sql`UPDATE relay_workflow_authorizations SET expected_epoch=${connection.authorization_epoch + 1},version=version+1
              WHERE organization_id=${organizationId} AND application_id=${applicationId}`;
          return { duplicate: false, cards: 0 };
        }
        const [organization] =
          yield* sql`SELECT organization_id FROM relay_organizations WHERE organization_id=${organizationId} FOR SHARE`;
        const attempt = yield* Sources.attempt(organizationId, applicationId);
        const [connection] = yield* sql<Sources.Connection>`SELECT * FROM relay_workflow_connections
          WHERE organization_id=${organizationId} AND application_id=${applicationId} AND workspace_id=${event.workspaceId} FOR UPDATE`;
        const occurrenceTime = Date.parse(event.occurredAt);
        if (
          !organization ||
          !connection ||
          !attempt ||
          connection.status !== "connected" ||
          !connection.payload_sealed
        )
          return { duplicate: false, cards: 0 };
        const source = { organizationId, connection, admissionEnabled: config.admissionEnabled };
        if (event.kind === "removal") {
          yield* storeOccurrence(event.facts);
          return { duplicate: false, cards: yield* CardIntake.applyIssueRemoval(source, event) };
        }
        const launchpadStatusWrite =
          event.entered && !!event.actorId && event.actorId === connection.viewer_id;
        yield* storeOccurrence({
          ...event.facts,
          ...(event.entered ? { launchpadStatusWrite } : {}),
        });
        const cards = yield* CardIntake.applyIssueEvent(source, event, launchpadStatusWrite);
        if (
          launchpadStatusWrite ||
          !event.eligible ||
          occurrenceTime <= Date.parse(connection.activated_at)
        )
          return { duplicate: false, cards };
        const c = connection;
        const proof = Fence.evidence(c, config.generation) ?? {
          generation: config.generation,
          epoch: c.authorization_epoch,
          teams: {},
        };
        const observed = proof.teams[event.facts.teamId];
        const old = observed ?? { created: false, entered: false };
        const next = {
          created: old.created || event.action === "create",
          entered: old.entered || event.entered,
        };
        if (
          !attempt.exchange_lease_until &&
          (old.created !== next.created || old.entered !== next.entered) &&
          (observed || Object.keys(proof.teams).length < 256)
        ) {
          const evidence = { ...proof, teams: { ...proof.teams, [event.facts.teamId]: next } };
          yield* sql`UPDATE relay_workflow_connections SET delivery_evidence=${sql.json(evidence)} WHERE connection_id=${c.connection_id} AND authorization_epoch=${c.authorization_epoch}`;
        }
        return { duplicate: false, cards };
      }),
    )
    .pipe(
      Effect.mapError((e) =>
        isWebhookError(e) ? e : new WebhookError({ status: 500, code: "admission_failed" }),
      ),
    );
});
