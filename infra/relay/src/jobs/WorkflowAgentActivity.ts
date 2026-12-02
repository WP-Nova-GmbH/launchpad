import type { PgClient } from "@effect/sql-pg/PgClient";
import { isToolLifecycleItemType, ToolLifecycleItemType } from "@t3tools/contracts";
import {
  runningWorkflowVmAgent,
  workflowAgentPromptId,
  WORKFLOW_AGENT_ACTIVITY_MESSAGE_LIMIT,
  WORKFLOW_AGENT_MESSAGE_PAGE_SIZE,
  type WorkflowAgentMessagePage,
  type RepositoryWorkflowJob,
  type WorkflowAgentMessageQuery,
} from "@t3tools/contracts/workflows";
import * as Effect from "effect/Effect";
import type { WorkflowJobRecord } from "./Workflows.ts";
import { readWorkflowVmBinding, requireWorkflowVmViewer } from "./WorkflowVmBinding.ts";

// Provider titles and tool arguments can include commands, issue text or output.
const labels = {
  command_execution: "Running a command",
  file_change: "Editing files",
  web_search: "Searching the web",
  image_view: "Viewing an image",
  collab_agent_tool_call: "Working with another agent",
  mcp_tool_call: "Using a tool",
  dynamic_tool_call: "Using a tool",
} satisfies Record<ToolLifecycleItemType, string>;

function workflowAgentActivityTool(itemType: string | null): string | null {
  return itemType && isToolLifecycleItemType(itemType) ? labels[itemType] : null;
}

type ActivityMessage = WorkflowAgentMessagePage["messages"][number] & { finalCursor: number };

function readMessages(
  sql: PgClient,
  attempt: { threadId: string; environmentId: string; turnId: string; firstSequence: number },
  direction: "earlier" | "newer" | "lastUpdated",
  boundary: number | null,
  count: number,
) {
  const limit = WORKFLOW_AGENT_ACTIVITY_MESSAGE_LIMIT;
  const ascending = direction === "newer";
  const position = direction === "lastUpdated" ? sql`final_cursor` : sql`cursor`;
  const order = ascending ? sql`ASC` : sql`DESC`;
  // The ordered candidate scan and lateral lookup preserve LIMIT's early stop even when
  // blank completions must be skipped. Only candidates visited by the scan need their text.
  return sql<ActivityMessage>`
    WITH events AS NOT MATERIALIZED (
      SELECT h.cursor, h.event_json->'payload' AS payload FROM relay_thread_history h
      WHERE h.thread_id=${attempt.threadId} AND h.environment_id=${attempt.environmentId}
        AND h.source_sequence>=${attempt.firstSequence} AND h.event_json->>'type'='thread.message-sent'
        AND h.event_json#>>'{payload,role}'='assistant' AND h.event_json#>>'{payload,turnId}'=${attempt.turnId}
    ), positions AS (
      SELECT payload->>'messageId' AS id, min(cursor) AS cursor,
        max(cursor) FILTER (WHERE payload->>'streaming'='false') AS final_cursor
      FROM events GROUP BY payload->>'messageId'
    )
    SELECT c.cursor, c.final_cursor AS "finalCursor", excerpt.updated_at AS "updatedAt",
      (SELECT origin.event_json#>>'{payload,createdAt}' FROM relay_thread_history origin
        WHERE origin.thread_id=${attempt.threadId} AND origin.cursor=c.cursor) AS "createdAt",
      regexp_replace(left(excerpt.text, ${limit}), '^[[:space:]]+|[[:space:]]+$', '', 'g') AS text,
      length(excerpt.text)>${limit} AS truncated
    FROM (
      SELECT * FROM positions WHERE final_cursor IS NOT NULL
        ${boundary === null ? sql`` : ascending ? sql`AND ${position}>${boundary}` : sql`AND ${position}<${boundary}`}
      ORDER BY ${position} ${order} OFFSET 0
    ) c
    CROSS JOIN LATERAL (
      SELECT f.event_json#>>'{payload,updatedAt}' AS updated_at,
        CASE WHEN f.event_json#>>'{payload,text}'<>''
          THEN left(f.event_json#>>'{payload,text}', ${limit + 1})
          ELSE (SELECT left(string_agg(chunk.text, '' ORDER BY chunk.cursor), ${limit + 1}) FROM (
            SELECT d.cursor, left(d.payload->>'text', ${limit + 1}) AS text FROM events d
            WHERE d.cursor BETWEEN COALESCE((
              SELECT max(p.cursor) FROM events p WHERE p.cursor BETWEEN c.cursor AND c.final_cursor
                AND p.payload->>'messageId'=c.id AND p.payload->>'streaming'='false'
                AND p.payload->>'text'<>''
            ), c.cursor) AND c.final_cursor AND d.payload->>'messageId'=c.id AND d.payload->>'text'<>''
            ORDER BY d.cursor LIMIT ${limit + 1}
          ) chunk) END AS text
      FROM relay_thread_history f WHERE f.thread_id=${attempt.threadId} AND f.cursor=c.final_cursor
      OFFSET 0
    ) excerpt
    WHERE left(excerpt.text, ${limit}) ~ '[^[:space:]]'
    ORDER BY c.${position} ${order} LIMIT ${count}`;
}

/** Read only the redacted journal already mirrored by the VM. */
export const readWorkflowAgentActivity = Effect.fn("relay.workflow_agent_activity")(function* (
  sql: PgClient,
  row: WorkflowJobRecord,
  userId: string,
  agentMessages?: WorkflowAgentMessageQuery,
) {
  const job = row.record;
  const step = runningWorkflowVmAgent(job);
  if (!step || job.runtime?.kind !== "vm" || !job.workflow || !job.progress) return undefined;
  const threadId = job.runtime.threadId;
  const firstAgent = job.workflow.definition.steps.find((candidate) => candidate.kind === "agent");
  const promptId = workflowAgentPromptId(
    row.jobId,
    step.id,
    job.progress.generation ?? 0,
    firstAgent?.id !== step.id,
    job.progress.agentRetryAttempt,
    job.progress.round,
  );
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        // The binding, queue, and history must agree while the VM continues appending events.
        yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`;
        yield* requireWorkflowVmViewer(sql, row, userId);
        const vm = yield* readWorkflowVmBinding(sql, { ...row, threadId }).pipe(
          Effect.catchTag("RelayTenancyNotFoundError", () => Effect.succeed(null)),
        );
        if (!vm) return undefined;
        const [activity] = yield* sql<{
          turnId: string | null;
          firstSequence: number | null;
          itemType: string | null;
          toolCursor: number | null;
          toolUpdatedAt: string | null;
        }>`
      WITH queue AS (
        SELECT queue_json FROM relay_thread_current_queues WHERE thread_id=${threadId}
      ), attempt AS (
        SELECT admission->>'turnId' AS turn_id,
          COALESCE((admission#>>'{prompt,acceptedSequence}')::int, 0) AS first_sequence, false AS finalized
        FROM queue q, jsonb_array_elements(q.queue_json->'admissions') admission
        WHERE admission->>'messageId'=${promptId}
          AND admission->>'turnId'=q.queue_json->>'awaitingTurnId'
        UNION ALL
        -- The user message persists before buffered provider events and survives queue finalization.
        SELECT q.queue_json->>'finalizedTurnId', h.source_sequence, true
        FROM queue q JOIN relay_thread_history h ON h.thread_id=${threadId}
          AND h.environment_id=${vm.environmentId} AND h.event_json->>'type'='thread.message-sent'
          AND h.event_json#>>'{payload,role}'='user' AND h.event_json#>>'{payload,messageId}'=${promptId}
          AND h.event_json#>>'{payload,turnId}'=q.queue_json->>'finalizedTurnId'
        WHERE q.queue_json->>'awaitingTurnId' IS NULL AND q.queue_json->>'finalizedTurnId' IS NOT NULL
        LIMIT 1
      ), tools AS (
        SELECT h.cursor, activity->>'createdAt' AS updated_at,
          activity#>>'{payload,toolCallId}' AS call_id, activity#>>'{payload,itemType}' AS item_type,
          (activity->>'kind'='tool.completed' OR
            COALESCE(activity#>>'{payload,status}','') IN ('completed','failed','declined')) AS finished
        FROM attempt a JOIN relay_thread_history h
          ON h.thread_id=${threadId} AND h.environment_id=${vm.environmentId}
          AND h.source_sequence>=a.first_sequence
        CROSS JOIN LATERAL (SELECT h.event_json#>'{payload,activity}' AS activity) event
        WHERE h.event_json->>'type'='thread.activity-appended' AND activity->>'turnId'=a.turn_id
          AND activity->>'kind' IN ('tool.started','tool.updated','tool.completed')
          AND activity#>>'{payload,toolCallId}' IS NOT NULL
          AND activity#>>'{payload,itemType}' IN ${sql.in(ToolLifecycleItemType.literals)}
          AND activity#>>'{payload,agentId}' IS NULL AND activity#>>'{payload,parentToolUseId}' IS NULL
      ), calls AS (
        SELECT DISTINCT ON (call_id) * FROM tools ORDER BY call_id, finished DESC, cursor DESC
      )
      SELECT (SELECT turn_id FROM attempt) AS "turnId", (SELECT first_sequence FROM attempt) AS "firstSequence",
        (SELECT item_type FROM calls WHERE NOT finished AND NOT (SELECT finalized FROM attempt)
          ORDER BY cursor DESC LIMIT 1) AS "itemType",
        (SELECT cursor FROM calls ORDER BY cursor DESC LIMIT 1) AS "toolCursor",
        (SELECT updated_at FROM calls ORDER BY cursor DESC LIMIT 1) AS "toolUpdatedAt"
      FROM relay_workflow_jobs WHERE job_id=${row.jobId} AND revision=${row.revision}`;
        if (!activity) return undefined;

        const before = typeof agentMessages === "number" ? agentMessages : null;
        const after = typeof agentMessages === "object" ? agentMessages.after : null;
        const attempt =
          activity.turnId === null || activity.firstSequence === null
            ? null
            : {
                threadId,
                environmentId: vm.environmentId,
                turnId: activity.turnId,
                firstSequence: activity.firstSequence,
              };
        const latest = attempt
          ? (yield* readMessages(sql, attempt, "lastUpdated", null, 1))[0]
          : undefined;
        const summary: NonNullable<RepositoryWorkflowJob["agentActivity"]> = {
          message: latest?.text ?? null,
          tool: workflowAgentActivityTool(activity.itemType),
          updatedAt:
            latest && latest.finalCursor > (activity.toolCursor ?? 0)
              ? latest.updatedAt
              : activity.toolUpdatedAt,
        };
        if (agentMessages === undefined) return summary;
        const pageSize = WORKFLOW_AGENT_MESSAGE_PAGE_SIZE;
        const page = attempt
          ? yield* readMessages(
              sql,
              attempt,
              after === null ? "earlier" : "newer",
              after ?? before,
              pageSize + 1,
            )
          : [];
        const visible = page.slice(0, pageSize);
        if (after === null) visible.reverse();
        const messages = visible.map(({ cursor, text, truncated, createdAt, updatedAt }) => ({
          cursor,
          text,
          truncated,
          createdAt,
          updatedAt,
        }));
        const oldest = messages[0]?.cursor;
        const newest = messages.at(-1)?.cursor;
        const moreInDirection = page.length > pageSize;
        const hasEarlier =
          after === null
            ? moreInDirection
            : attempt &&
              oldest !== undefined &&
              (yield* readMessages(sql, attempt, "earlier", oldest, 1)).length > 0;
        const hasNewer =
          after !== null
            ? moreInDirection
            : before !== null &&
              attempt &&
              newest !== undefined &&
              (yield* readMessages(sql, attempt, "newer", newest, 1)).length > 0;
        return {
          ...summary,
          messagePage: {
            messages,
            before,
            ...(after === null ? {} : { after }),
            nextBefore: hasEarlier ? oldest! : null,
            nextAfter: hasNewer ? newest! : null,
          },
        };
      }),
    )
    .pipe(
      Effect.catchTag("SqlError", () =>
        Effect.logWarning("Workflow Agent activity could not be read.").pipe(Effect.as(undefined)),
      ),
    );
});
