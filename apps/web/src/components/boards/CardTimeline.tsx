import {
  handoffNotePreview,
  visitEntryLabel,
  visitsNewestFirst,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { StageVisit } from "@t3tools/contracts/boards";
import type { RelayOrganizationMember } from "@t3tools/contracts/relay";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { formatAbsoluteTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { memberName } from "./boardHooks";

const entryDots: Record<StageVisit["entry"]["by"], string> = {
  linear: "bg-muted-foreground/40",
  person: "bg-warning",
  agent: "bg-primary",
};

export function CardTimeline({
  scope,
  visits,
  members,
}: {
  scope: WorkflowScope;
  visits: ReadonlyArray<StageVisit>;
  members: ReadonlyMap<string, RelayOrganizationMember>;
}) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  return (
    <section aria-labelledby="card-timeline" className="flex flex-col gap-2">
      <h3 id="card-timeline" className="text-sm font-medium">
        Timeline
      </h3>
      <ol className="flex flex-col">
        {visitsNewestFirst(visits).map((visit, index, all) => (
          <li key={visit.visitId} className="grid grid-cols-[0.75rem_minmax(0,1fr)] gap-x-2.5">
            <span className="flex flex-col items-center pt-1.5">
              <span
                aria-hidden
                className={cn(
                  "size-2.5 shrink-0 rounded-full",
                  entryDots[visit.entry.by],
                  visit.leftAt === null && "ring-3 ring-ring/24",
                )}
              />
              {index < all.length - 1 ? (
                <span aria-hidden className="mt-1 w-px flex-1 bg-border" />
              ) : null}
            </span>
            <div className="flex min-w-0 flex-col gap-1 pb-4 text-sm">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="font-medium">{visit.stageName}</span>
                <time dateTime={visit.enteredAt} className="text-xs text-muted-foreground">
                  {formatAbsoluteTimestamp(visit.enteredAt, timestampFormat)}
                </time>
              </div>
              <p className="text-muted-foreground wrap-anywhere">
                {visitEntryLabel(visit.entry, (userId) => memberName(members, userId))}
              </p>
              {visit.jobIds.length > 0 ? (
                <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
                  {visit.jobIds.map((jobId, jobIndex) => (
                    <Link
                      key={jobId}
                      to="/workflows/$repositoryId/jobs/$jobId"
                      params={{ repositoryId: scope.repositoryId, jobId }}
                      className="underline underline-offset-4"
                    >
                      {visit.jobIds.length > 1 ? `Job ${jobIndex + 1}` : "Job"}
                    </Link>
                  ))}
                </p>
              ) : null}
              {visit.handoffNote ? <HandoffNote note={visit.handoffNote} /> : null}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

function HandoffNote({ note }: { note: string }) {
  const [expanded, setExpanded] = useState(false);
  const preview = handoffNotePreview(note);
  return (
    <div className="rounded-md bg-muted/50 p-2 text-xs">
      <p className="font-medium">Handoff note</p>
      <p className="whitespace-pre-wrap wrap-anywhere text-muted-foreground">
        {preview && !expanded ? preview : note}
      </p>
      {preview ? (
        <Button variant="link" size="xs" onClick={() => setExpanded((value) => !value)}>
          {expanded ? "Show less" : "Show the whole note"}
        </Button>
      ) : null}
    </div>
  );
}
