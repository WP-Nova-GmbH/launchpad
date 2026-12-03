import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import {
  DownloadIcon,
  FileTextIcon,
  ImageIcon,
  RefreshCwIcon,
  TerminalIcon,
  WorkflowIcon,
} from "lucide-react";
import { memo, type Ref } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { OrchestrationMessage, ChatAttachment } from "@t3tools/contracts";
import type { WorkflowIssueSnapshot } from "@t3tools/contracts/workflows";
import { cn } from "../../lib/utils";
import { parseTimestampDate } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";

export type AttachmentDownloadState = "downloading" | "failed";

const SAVED_MARKDOWN_PLUGINS = [remarkGfm];

const SavedMessageMarkdown = memo(ReactMarkdown);

function linearPromptPreview(text: string, issue: WorkflowIssueSnapshot, instruction: string) {
  // Only fold the exact issue block recorded for this run. Other text can include checkpoint answers or rework.
  if (
    !issue.identifier ||
    !instruction.startsWith(`Linear issue ${issue.identifier}: ${issue.title}\n${issue.url}\n`)
  )
    return null;
  const block = `\n\nJob context:\n${instruction}`;
  const start = text.lastIndexOf(block);
  if (start <= 0) return null;
  const tail = text.slice(start + block.length);
  if (tail && !tail.startsWith("\n\n")) return null;
  const constraint =
    "\n\nKeep all changes local. Continue only the current workflow step; human review and input checkpoints are handled by the workflow.";
  return {
    step: text.slice(0, start),
    context: tail.endsWith(constraint) ? tail.slice(0, -constraint.length) : tail,
  };
}

export const SavedConversationMessage = memo(function SavedConversationMessage({
  message,
  busy = false,
  attachmentDownloads,
  viewerAccountId,
  assistantLabel,
  linearIssue,
  issueInstruction,
  timeZone,
  focusRef,
  onDownload,
}: {
  message: OrchestrationMessage;
  busy?: boolean;
  attachmentDownloads: ReadonlyMap<string, AttachmentDownloadState>;
  viewerAccountId?: string;
  assistantLabel?: string | undefined;
  linearIssue?: WorkflowIssueSnapshot | undefined;
  issueInstruction?: string | undefined;
  timeZone?: string;
  focusRef?: Ref<HTMLElement> | undefined;
  onDownload: (file: ChatAttachment) => Promise<void>;
}) {
  const isUser = message.role === "user";
  const workflowTranscript = viewerAccountId !== undefined;
  const workflowPrompt =
    workflowTranscript && isUser && message.workflowOrigin?.kind === "automation";
  const preview =
    workflowPrompt && linearIssue && issueInstruction
      ? linearPromptPreview(message.text, linearIssue, issueInstruction)
      : null;
  const roleLabel = isUser
    ? "You"
    : message.role === "system"
      ? "System"
      : (assistantLabel ?? "Assistant");
  let authorLabel = message.author?.displayName ?? roleLabel;
  if (workflowTranscript) {
    authorLabel = roleLabel;
    if (workflowPrompt) authorLabel = "Workflow";
    else if (isUser && message.author?.userId !== viewerAccountId)
      authorLabel = message.author?.displayName ?? "Unknown author";
  }
  const assistantRow = workflowTranscript && message.role === "assistant";
  const messageClass =
    workflowTranscript && isUser
      ? "ms-auto w-fit max-w-[93%] rounded-xl rounded-ee-sm bg-(--run-layer) px-3.5 py-2.5 @[651px]/run-detail:max-w-[84%]"
      : isUser
        ? "ml-6 rounded-xl bg-muted/40 px-4 py-3"
        : workflowTranscript
          ? ""
          : "px-1";

  const sentAt = parseTimestampDate(message.createdAt);
  const body = (
    <>
      <div
        className={cn(
          "break-words text-sm leading-relaxed [&_p]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:bg-muted [&_pre]:p-3 [&_code]:font-mono [&_a]:text-primary [&_a]:underline [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5",
          workflowTranscript &&
            "leading-relaxed [&_:is(p,li:not(:has(pre,table)))]:max-w-[72ch] [&_p]:my-1 [&_p:last-child]:mb-0",
        )}
      >
        <SavedMessageMarkdown remarkPlugins={SAVED_MARKDOWN_PLUGINS}>
          {preview?.step ?? message.text}
        </SavedMessageMarkdown>
        {preview && linearIssue ? (
          <>
            <p className="text-xs text-muted-foreground">Linear issue {linearIssue.identifier}</p>
            {preview.context && (
              <SavedMessageMarkdown remarkPlugins={SAVED_MARKDOWN_PLUGINS}>
                {preview.context}
              </SavedMessageMarkdown>
            )}
            <details>
              <summary className="w-fit cursor-pointer py-1 text-xs text-muted-foreground">
                Full workflow prompt
              </summary>
              <pre className="whitespace-pre-wrap wrap-anywhere">{message.text}</pre>
            </details>
          </>
        ) : null}
      </div>
      {message.attachments?.length ? (
        <ul
          aria-label="Attachments"
          className="mt-2 divide-y divide-border/60 border-y border-border/60"
        >
          {message.attachments.map((file) => {
            const canDownload = file.type === "image" || file.type === "file";
            const state = attachmentDownloads.get(file.id);
            const downloading = state === "downloading";
            const failed = state === "failed";
            const disabled = downloading || (busy && !failed);
            const label = downloading ? "Downloading…" : failed ? "Retry download" : "Download";
            const FileIcon = file.type === "image" ? ImageIcon : FileTextIcon;

            return (
              <li key={file.id} className="flex items-center gap-2 py-1.5">
                <FileIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <span className="block text-sm font-medium whitespace-pre-wrap wrap-anywhere">
                    {file.name}
                  </span>
                  <div className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
                    <span>{formatAttachmentSize(file.sizeBytes)}</span>
                    <span role="status">
                      {downloading ? (
                        <span className="sr-only">Downloading {file.name}</span>
                      ) : failed ? (
                        <span className="text-destructive-foreground">
                          Download failed<span className="sr-only"> for {file.name}</span>
                        </span>
                      ) : null}
                    </span>
                  </div>
                </div>
                {canDownload ? (
                  <Button
                    size="compact"
                    variant={downloading ? "ghost" : "outline"}
                    data-saved-attachment-download=""
                    aria-label={`${label} ${file.name}`}
                    aria-disabled={disabled || undefined}
                    onClick={() => {
                      if (!disabled) void onDownload(file);
                    }}
                  >
                    {downloading ? (
                      <Spinner aria-hidden aria-label={undefined} role={undefined} />
                    ) : failed ? (
                      <RefreshCwIcon aria-hidden />
                    ) : (
                      <DownloadIcon aria-hidden />
                    )}
                    {label}
                  </Button>
                ) : (
                  <span className="text-xs text-muted-foreground">Download unavailable</span>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
    </>
  );
  return (
    <article
      ref={focusRef}
      tabIndex={focusRef ? -1 : undefined}
      className={cn(
        messageClass,
        assistantRow && "grid grid-cols-[26px_minmax(0,1fr)] gap-2.25",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
      )}
    >
      {assistantRow ? (
        <span className="grid size-6.5 place-items-center rounded-lg bg-(--run-accent-bg) text-(--run-accent)">
          <TerminalIcon aria-hidden className="size-4" />
        </span>
      ) : null}
      <div className="min-w-0">
        <div className="mb-1 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {workflowPrompt ? (
            <WorkflowIcon aria-hidden className="size-3.5 shrink-0 self-center" />
          ) : null}
          <span
            className={cn(
              "font-medium text-foreground",
              workflowTranscript && "text-sm font-semibold",
            )}
          >
            {authorLabel}
          </span>
          {sentAt ? (
            <time
              dateTime={message.createdAt}
              aria-label={sentAt.toLocaleString(undefined, { timeZone })}
            >
              {sentAt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", timeZone })}
            </time>
          ) : (
            <span>Time unavailable</span>
          )}
        </div>
        {message.role === "reasoning" ? (
          <details className="text-muted-foreground">
            <summary className="cursor-pointer py-1 text-xs">Reasoning</summary>
            {body}
          </details>
        ) : (
          body
        )}
      </div>
    </article>
  );
});
