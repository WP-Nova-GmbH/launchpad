import type {
  RepositoryWorkflowJob,
  WorkflowAgentMessageQuery,
} from "@t3tools/contracts/workflows";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { workflowActivityTimeLabel } from "@t3tools/client-runtime/relay/workflow-session";
import { TerminalIcon } from "lucide-react";
import { useRef } from "react";
import { Button } from "../ui/button";
import { formatShortTimestamp, formatAbsoluteTimestamp } from "../../timestampFormat";

export function WorkflowAgentMessages({
  name,
  activity,
  timestampFormat,
  readError,
  query,
  onPage,
}: {
  name: string;
  activity: RepositoryWorkflowJob["agentActivity"];
  timestampFormat: TimestampFormat;
  readError: boolean;
  query: WorkflowAgentMessageQuery;
  onPage: (query: WorkflowAgentMessageQuery) => void;
}) {
  const transcript = useRef<HTMLDivElement>(null);
  function changePage(next: WorkflowAgentMessageQuery) {
    // The clicked button may disappear while loading or at the end of the history.
    transcript.current?.focus({ preventScroll: true });
    onPage(next);
  }
  const page = activity?.messagePage;
  const newest = query === "latest";
  const ready =
    (page?.before ?? null) === (typeof query === "number" ? query : null) &&
    page?.after === (typeof query === "object" ? query.after : undefined);
  const messages = ready ? page?.messages : undefined;
  const nextBefore = ready ? page?.nextBefore : null;
  const nextAfter = ready ? page?.nextAfter : null;
  const emptyMessage = !ready
    ? readError || !activity
      ? "Couldn’t load these messages."
      : "Loading messages…"
    : !newest
      ? "No messages on this page."
      : activity
        ? "Waiting for the Agent’s first update."
        : "Live activity is unavailable.";
  const rows = messages?.length
    ? messages
    : [
        {
          cursor: 0,
          text: ready && newest ? activity?.message : null,
          createdAt: null,
          updatedAt: ready && newest ? activity?.updatedAt : null,
          truncated: false,
        },
      ];
  return (
    <div
      ref={transcript}
      role="group"
      aria-label="Agent messages"
      tabIndex={-1}
      className="space-y-5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      {!newest || nextBefore != null ? (
        <nav aria-label="Agent message history" className="flex flex-wrap gap-2">
          {nextBefore != null ? (
            <Button size="compact" variant="outline" onClick={() => changePage(nextBefore)}>
              Earlier messages
            </Button>
          ) : null}
          {nextAfter != null ? (
            <Button
              size="compact"
              variant="outline"
              onClick={() => changePage({ after: nextAfter })}
            >
              Newer messages
            </Button>
          ) : null}
          {!newest ? (
            <Button size="compact" variant="outline" onClick={() => changePage("latest")}>
              Back to live
            </Button>
          ) : null}
        </nav>
      ) : null}
      {rows.map((message, index) => {
        const current = newest && ready && index === rows.length - 1;
        const tool = current ? activity?.tool : null;
        const timestamp = message.createdAt ?? message.updatedAt;
        const laterActivity =
          current && activity?.updatedAt && activity.updatedAt !== timestamp
            ? activity.updatedAt
            : null;
        return (
          <div key={message.cursor} className="flex min-w-0 items-start gap-2.5">
            <span className="grid size-6.5 shrink-0 place-items-center rounded-lg bg-(--run-accent-bg) text-(--run-accent)">
              <TerminalIcon aria-hidden className="size-4" />
            </span>
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-baseline gap-x-2 text-xs">
                <span className="text-xs font-semibold text-foreground">{name}</span>
                {current && activity && !readError ? (
                  <span className="text-2xs font-semibold text-(--run-accent)">Live</span>
                ) : null}
                {timestamp ? (
                  <time
                    className="text-muted-foreground"
                    dateTime={timestamp}
                    aria-label={formatAbsoluteTimestamp(timestamp, timestampFormat)}
                  >
                    {message.createdAt
                      ? formatShortTimestamp(timestamp, timestampFormat)
                      : workflowActivityTimeLabel(timestamp)}
                  </time>
                ) : null}
              </div>
              {message.text ? (
                <p className="max-w-prose whitespace-pre-wrap wrap-anywhere text-sm leading-relaxed">
                  {message.text}
                  {message.truncated ? (
                    <>
                      <span aria-hidden>…</span>
                      <span className="sr-only"> Open conversation to read the full message.</span>
                    </>
                  ) : null}
                </p>
              ) : null}
              {tool ? <p className="text-sm text-muted-foreground">{tool}</p> : null}
              {laterActivity ? (
                <time dateTime={laterActivity} className="block text-xs text-muted-foreground">
                  {workflowActivityTimeLabel(laterActivity)}
                </time>
              ) : null}
              {!message.updatedAt && !message.text && !tool ? (
                <p className="text-sm text-muted-foreground">{emptyMessage}</p>
              ) : null}
            </div>
          </div>
        );
      })}
    </div>
  );
}
