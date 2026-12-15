import {
  currentThreadVmBackup,
  runThreadVmPanelAction,
  type ThreadVmPanelAction,
} from "@t3tools/client-runtime/relay/threadVmPanelActions";
import { portableThreadPlacementsAtom } from "@t3tools/client-runtime/relay/portableThreadPresentation";
import { threadMoveQueueOwnership } from "@t3tools/client-runtime/relay/threadMoveQueuePresentation";
import { savedVmRequestSettled } from "@t3tools/client-runtime/relay/threadVmActionSubmission";
import { useThreadVmActionJournal } from "../../state/use-thread-vm-actions";
import { claudeVmGatewayBlock, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { threadMoveRelayUrl } from "../../state/thread-move-submissions";
import { useOpenLink } from "../../browser/useOpenLink";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId, ThreadId, ThreadPromptQueue } from "@t3tools/contracts";
import type {
  RelayThreadVmStatus,
  RelayPortableThreadPlacement,
  RelayThreadVmReplacementCandidate,
  RelayThreadVmProviderAuth,
  RelayThreadVmProviderAuthBinding,
  RelayThreadVmBackupRecoveryCandidate,
  ThreadMoveWaitingForAuth,
} from "@t3tools/contracts/relay";
import {
  threadVmPresentation,
  threadVmWorkerAuthState,
  threadVmProviderAuthPresentation,
  threadVmAuthSourcePresentation,
  threadVmAuthSourceChoice,
  threadVmBackupRecoveryUnavailable,
  threadVmConfirmationDetail,
  threadVmText,
  type ThreadVmControlAction,
  type ThreadVmPrimaryAction,
  type ThreadVmProviderAuthDialogView,
} from "@t3tools/client-runtime/relay/threadVmControls";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { threadEnvironment, threadVmControls, threadVmActionJournal } from "../../state/threads";
import { useThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useClaudeVmGatewayStatus } from "../../cloud/managedRelayState";
import { useAtomCommand } from "../../state/use-atom-command";
import { randomUUID } from "../../lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Radio, RadioGroup } from "../ui/radio-group";
import {
  AppWindowIcon,
  ArchiveRestoreIcon,
  ArrowUpRightIcon,
  CheckCircle2Icon,
  CircleXIcon,
  GaugeIcon,
  HistoryIcon,
  LogInIcon,
  PlayIcon,
  RefreshCwIcon,
  ReplaceIcon,
  RotateCcwIcon,
  Trash2Icon,
  UserRoundCogIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import {
  AlertDialog,
  AlertDialogPopup,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
} from "../ui/alert-dialog";
export function useThreadMovePlacement(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  recoverUnavailable = false,
) {
  const session = useAtomValue(managedRelaySessionAtom);
  const proofs = useAtomValue(portableThreadPlacementsAtom);
  const location = useAtomValue(
    threadVmControls.locationViewAtom(environmentId, threadId, recoverUnavailable),
  );
  return proofs?.session === session && proofs.relayUrl === threadMoveRelayUrl()
    ? (proofs.placements.get(threadId) ?? location?.placement)
    : location?.placement;
}

type ThreadVmUi = {
  label: string;
  caption: string;
  tone: "danger" | "success" | "attention" | "neutral";
  notice: ReactNode;
  refresh: ReactNode;
  moveAction: { label: string; disabled: boolean; onPress: () => void } | null;
  moveFeedback: ReactNode;
  ownsMoveNotice: (queue: ThreadPromptQueue | null | undefined) => boolean;
  actions: (close: () => void, standalone?: boolean) => ReactNode;
  trigger: RefObject<HTMLButtonElement | null>;
};
const ThreadVmUiContext = createContext<ThreadVmUi | null>(null);
export const useThreadVmUi = () => useContext(ThreadVmUiContext);
export function ThreadVmNotice({ queue }: { queue?: ThreadPromptQueue | undefined }) {
  const ui = useThreadVmUi();
  return ui?.ownsMoveNotice(queue) ? null : (ui?.notice ?? null);
}
export function ThreadVmMenuActions({ onAction }: { onAction: () => void }) {
  return useThreadVmUi()?.actions(onAction) ?? null;
}

export function ThreadVmRefreshButton() {
  return useThreadVmUi()?.refresh ?? null;
}

function Panel({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-2 px-3 py-2 text-xs">{children}</div>;
}
function Note({ children }: { children: ReactNode }) {
  return (
    <p className="w-full text-xs text-muted-foreground" role="status">
      {children}
    </p>
  );
}
function ActionButton({
  label,
  onPress,
  disabled,
  danger,
}: {
  label: string;
  onPress: () => void;
  disabled: boolean;
  danger?: boolean;
}) {
  return (
    <Button
      size="xs"
      variant={danger ? "destructive" : "secondary"}
      disabled={disabled}
      onClick={onPress}
    >
      {label}
    </Button>
  );
}
const menuRowClassName =
  "flex w-full cursor-pointer items-center gap-3 rounded-md px-3 py-2 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&>svg]:size-4 [&>svg]:shrink-0";
const primaryActionIcons: Record<ThreadVmPrimaryAction, LucideIcon> = {
  resume: PlayIcon,
  restore: ArchiveRestoreIcon,
  reset: RotateCcwIcon,
  sign_in: LogInIcon,
  replace: ReplaceIcon,
  cancel_setup: CircleXIcon,
  cancel_restore: CircleXIcon,
  cancel_reset: CircleXIcon,
  check: RefreshCwIcon,
};
function MenuAction({
  label,
  icon: Icon,
  onPress,
  disabled,
  danger,
}: {
  label: string;
  icon: LucideIcon;
  onPress: () => void;
  disabled: boolean;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onPress}
      className={`${menuRowClassName} ${danger ? "text-destructive-foreground hover:bg-destructive/10" : "text-foreground hover:bg-accent [&>svg]:text-muted-foreground"}`}
    >
      <Icon aria-hidden />
      <span className="min-w-0 flex-1">{label}</span>
    </button>
  );
}
function Field({
  label,
  value,
  onChange,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  return (
    <label className="grid w-full gap-1">
      {label}
      <Input value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)} />
    </label>
  );
}

/** Standalone recovery remains available when the VM cannot open a live chat. */
export function ThreadVmControls(props: { environmentId: EnvironmentId; threadId: ThreadId }) {
  return (
    <ThreadVmControlsProvider {...props}>
      <ThreadVmRecoveryControls />
    </ThreadVmControlsProvider>
  );
}
export function ThreadVmRecoveryControls({
  hideRefresh = false,
  queue,
}: {
  hideRefresh?: boolean;
  queue?: ThreadPromptQueue | null;
}) {
  const ui = useThreadVmUi();
  if (!ui || (queue !== undefined && ui.ownsMoveNotice(queue))) return null;
  return (
    <div className="grid gap-2">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          {ui.notice ?? (
            <p className="text-sm font-medium" role="status">
              {ui.label}
            </p>
          )}
        </div>
        {!hideRefresh && <ThreadVmRefreshButton />}
      </div>
      {ui.actions(() => {}, true)}
    </div>
  );
}
export function ThreadVmControlsProvider({
  environmentId,
  threadId,
  children,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  children: ReactNode;
}) {
  const placement = useThreadMovePlacement(environmentId, threadId);
  const view = useAtomValue(threadVmControls.viewAtom(environmentId, threadId));
  const session = useAtomValue(managedRelaySessionAtom);
  const data = view?.data;
  const status = data?.status;
  const activeStatus =
    !data?.deletion &&
    status &&
    (status.allocation ||
      status.savedDisk ||
      status.reset ||
      status.restore ||
      status.finalSave ||
      status.replacement ||
      status.pendingProviderAuth)
      ? status
      : null;
  // Keep the chat subtree mounted when a local thread first acquires a VM.
  return (
    <ThreadVmControlPanel
      key={`${session?.accountId ?? "signed-out"}:${threadMoveRelayUrl()}:${environmentId}:${threadId}`}
      environmentId={environmentId}
      threadId={threadId}
      status={activeStatus}
      placement={placement}
      candidates={data?.candidates ?? []}
      readError={view?.error ?? null}
      deletionNote={
        data?.deletion
          ? data.deletion.phase === "completed"
            ? "Thread permanently deleted."
            : "Thread deleted. Removing its VM and saved data…"
          : null
      }
      accountId={view?.accountId ?? session?.accountId ?? ""}
      providerAuth={view?.providerAuth ?? null}
      providerAuthError={view?.providerAuthError ?? null}
      providerAuthPending={view?.providerAuthPending ?? false}
      authTransitionKey={view?.authTransitionKey ?? null}
      workerAuth={
        view?.workerAuth !== undefined
          ? view.workerAuth
          : threadVmWorkerAuthState(placement, activeStatus)
      }
      queuePaused={view?.queuePaused ?? false}
    >
      {children}
    </ThreadVmControlPanel>
  );
}

function VmCodexAccountDialog({
  environmentId,
  threadId,
  accountId,
  value,
  readError,
  loading,
  authTransitionKey,
  forceChoice,
  onChoiceSaved,
  onOpenOrganizationSettings,
  onCheckStatus,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  accountId: string;
  value: RelayThreadVmProviderAuth | null;
  readError: string | null;
  loading: boolean;
  authTransitionKey: string | null;
  forceChoice: boolean;
  onChoiceSaved: () => void;
  onOpenOrganizationSettings: () => void;
  onCheckStatus: () => void;
}) {
  const display = useAtomValue(
    threadVmControls.providerAuthDialogViewAtom(environmentId, threadId),
  );
  useEffect(() => {
    if (forceChoice && display.phase === "saving") onChoiceSaved();
  }, [forceChoice, display.phase, onChoiceSaved]);
  const connected = display.phase === "connected" && !(forceChoice && display.canManage);
  return (
    <div className="grid w-full gap-4 px-3 pb-4 text-sm">
      {connected ? (
        <>
          <div className="flex items-center gap-2 font-medium" role="status" aria-live="polite">
            <CheckCircle2Icon className="size-5 text-success" aria-hidden />
            Account connected
          </div>
          <VmCodexAccountIdentity source={display.source} />
          <Note>VM preparation continues automatically.</Note>
        </>
      ) : display.canManage && display.binding ? (
        <VmCodexSignIn
          key={`${accountId}:${display.binding.allocationId}:${display.binding.operationId}:${authTransitionKey}`}
          environmentId={environmentId}
          threadId={threadId}
          accountId={accountId}
          binding={display.binding}
          display={display}
          value={value}
          readError={readError}
          loading={loading}
          forceChoice={forceChoice}
          onChoiceSaved={onChoiceSaved}
          onOpenOrganizationSettings={onOpenOrganizationSettings}
        />
      ) : (
        <>
          <p className="font-medium" role="status" aria-live="polite">
            {display.phase === "changed"
              ? "This VM request changed"
              : display.error
                ? threadVmText.signInCheckFailed
                : threadVmText.checkingSignIn}
          </p>
          <VmCodexAccountIdentity source={display.source} />
          <Note>
            {display.phase === "changed"
              ? threadVmText.requestChanged
              : "Checking whether Codex is ready in this VM."}
          </Note>
          {display.error ? (
            <>
              <p role="alert" className="text-destructive">
                {display.error}
              </p>
              <div>
                <ActionButton label="Check status" disabled={loading} onPress={onCheckStatus} />
              </div>
            </>
          ) : null}
        </>
      )}
    </div>
  );
}

function VmCodexAccountIdentity({ source }: { source: ThreadVmProviderAuthDialogView["source"] }) {
  if (!source) return null;
  return (
    <div className="grid gap-1">
      <p className="font-medium">
        {source.mode === "organization" ? "Organization Codex" : "Personal sign-in"}
      </p>
      {source.mode === "organization" && source.connection.label ? (
        <p className="text-muted-foreground">{source.connection.label}</p>
      ) : null}
    </div>
  );
}

function VmCodexSignIn({
  environmentId,
  threadId,
  accountId,
  binding,
  display,
  value,
  readError,
  loading,
  forceChoice,
  onChoiceSaved,
  onOpenOrganizationSettings,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  accountId: string;
  binding: RelayThreadVmProviderAuthBinding;
  display: ThreadVmProviderAuthDialogView;
  value: RelayThreadVmProviderAuth | null;
  readError: string | null;
  loading: boolean;
  forceChoice: boolean;
  onChoiceSaved: () => void;
  onOpenOrganizationSettings: () => void;
}) {
  const dispatch = useAtomCommand(threadVmControls.providerAuthAction, { reportFailure: false });
  const sourceState = useAtomValue(
    threadVmControls.providerAuthSourceViewAtom(environmentId, threadId),
  );
  const sourceData = sourceState.data;
  const selection = sourceState.selection;
  const savingChoice = selection.phase === "saving";
  const unknownChoice = selection.phase === "unknown";
  const choiceLocked = savingChoice || unknownChoice;
  const requested = choiceLocked ? selection.requested : null;
  const accountSelectionRequired = sourceData?.accountSelectionRequired === true;
  const accountSource = accountSelectionRequired ? null : (sourceData?.source ?? value?.authSource);
  const choice = threadVmAuthSourceChoice(accountSource, sourceData?.connection);
  const selectedValue = requested
    ? requested.mode === "organization"
      ? `organization:${requested.connectionId}`
      : "personal"
    : choice.selectedValue;
  const organizationValue =
    requested?.mode === "organization"
      ? `organization:${requested.connectionId}`
      : choice.organizationValue;
  const openLink = useOpenLink(null);
  const [busy, setBusy] = useState(false),
    [failure, setFailure] = useState<{ scope: string; message: string } | null>(null);
  const scopeKey = JSON.stringify([
    accountSource,
    sourceData?.selectionRevision,
    selection.phase,
    selection.requested,
  ]);
  const error = failure?.scope === scopeKey ? failure.message : null;
  const setError = (message: string | null) =>
    setFailure(message ? { scope: scopeKey, message } : null);
  const actionRevision = useRef(0);
  const [now, setNow] = useState(() => Date.now());
  const expiresAt = value?.auth.expiresAt;
  useEffect(() => {
    if (!expiresAt) return;
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.max(0, Date.parse(expiresAt) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [expiresAt]);
  const presentation =
    value && !accountSelectionRequired && !choiceLocked
      ? threadVmProviderAuthPresentation(
          {
            ...value,
            organizationConnection: sourceData?.connection ?? null,
            ...(accountSource ? { authSource: accountSource } : {}),
          },
          now,
        )
      : null;
  const waitingForVerification =
    display.phase !== "connected" &&
    accountSource?.mode !== "organization" &&
    (value?.requirement === "authenticated" || value?.auth.phase === "succeeded");
  const errors = new Set([
    selection.error,
    display.error,
    error ?? (choiceLocked ? null : readError),
    choiceLocked ? null : (sourceData?.error ?? sourceState.error),
  ]);
  const run = async (action: Parameters<typeof dispatch>[0]["action"]) => {
    if (
      busy ||
      !display.canManage ||
      savingChoice ||
      (unknownChoice && action.type !== "check_selection" && action.type !== "retry_selection")
    )
      return;
    setBusy(true);
    setError(null);
    const revision = ++actionRevision.current;
    try {
      const result = await dispatch({ environmentId, threadId, accountId, binding, action });
      if (action.type === "select_source") onChoiceSaved();
      if (result._tag === "Failure" && actionRevision.current === revision) {
        const failure = squashAtomCommandFailure(result);
        setError(
          failure instanceof Error
            ? failure.message
            : "Could not confirm VM sign-in. Check its status before retrying.",
        );
      }
    } finally {
      setBusy(false);
    }
  };
  const open = async () => {
    if (!presentation?.url || busy) return;
    setError(null);
    const revision = ++actionRevision.current;
    try {
      await openLink(presentation.url, { recordHistory: false });
    } catch {
      if (actionRevision.current === revision)
        setError("Could not open the Codex sign-in page. Try opening the link again.");
    }
  };
  return (
    <section aria-label="VM Codex sign-in" className="grid w-full gap-4">
      {accountSelectionRequired || forceChoice ? <Note>{threadVmText.chooseAccount}</Note> : null}
      {!sourceData?.unsupported ? (
        <RadioGroup
          aria-label="Codex account for this VM"
          value={selectedValue}
          disabled={busy || choiceLocked || sourceState.isPending}
          onValueChange={(mode) => {
            if (mode === "personal")
              void run({ type: "select_source", source: { mode: "personal" } });
            else if (mode === organizationValue && sourceData?.connection?.connectionId)
              void run({
                type: "select_source",
                source: { mode: "organization", connectionId: sourceData.connection.connectionId },
              });
          }}
        >
          <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-4 focus-within:ring-2 focus-within:ring-ring has-[[data-checked]]:border-primary has-[[data-disabled]]:cursor-not-allowed has-[[data-disabled]]:opacity-60">
            <Radio
              value={organizationValue}
              disabled={sourceData?.connection?.status !== "connected"}
            />
            <span className="grid min-w-0 flex-1 gap-1">
              <span className="flex flex-wrap items-center justify-between gap-2 font-medium">
                Organization Codex
                {sourceData?.connection?.status === "connected" ? (
                  <span className="rounded-md border border-border px-1.5 py-0.5 text-xs font-normal text-muted-foreground">
                    Connected
                  </span>
                ) : null}
              </span>
              {sourceData?.connection?.label ? (
                <span className="break-words text-xs text-muted-foreground">
                  {sourceData.connection.label}
                </span>
              ) : null}
            </span>
          </label>
          <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-4 focus-within:ring-2 focus-within:ring-ring has-[[data-checked]]:border-primary has-[[data-disabled]]:cursor-not-allowed has-[[data-disabled]]:opacity-60">
            <Radio value="personal" />
            <span className="grid gap-1">
              <span className="font-medium">Personal sign-in</span>
              <span className="text-xs text-muted-foreground">
                Sign in separately inside this VM
              </span>
            </span>
          </label>
        </RadioGroup>
      ) : null}
      {!sourceData?.unsupported ? <Note>Your choice will be used for future VM moves.</Note> : null}
      {sourceData?.connection?.status !== "connected" && !sourceData?.unsupported ? (
        <>
          <Note>
            Connect Codex for VMs in Organization settings to use the organization account.
          </Note>
          <div>
            <ActionButton
              label="Open organization settings"
              disabled={busy || choiceLocked || sourceState.isPending}
              onPress={onOpenOrganizationSettings}
            />
          </div>
        </>
      ) : null}
      {(!accountSelectionRequired && !forceChoice) || choiceLocked ? (
        <div className="grid gap-2">
          <p className="font-medium" role="status" aria-live="polite">
            {savingChoice
              ? "Saving choice…"
              : unknownChoice
                ? "Could not confirm choice"
                : accountSelectionRequired
                  ? "Choose a Codex account"
                  : readError && selection.phase === "confirmed" && !presentation
                    ? "Could not check Codex sign-in"
                    : accountSource?.mode === "organization"
                      ? display.phase === "attention"
                        ? "Codex needs attention"
                        : "Checking Codex sign-in"
                      : waitingForVerification
                        ? "Checking Codex sign-in"
                        : (presentation?.title ?? "Checking Codex sign-in in the new VM")}
          </p>
          <Note>
            {savingChoice
              ? "Saving the account selected for this VM."
              : unknownChoice
                ? threadVmText.choiceUnconfirmed
                : accountSelectionRequired
                  ? threadVmText.chooseAccount
                  : selection.phase === "confirmed" && !presentation
                    ? readError
                      ? "Your account choice is saved. Check sign-in status to try again."
                      : "Your account choice is saved. Checking Codex sign-in in this VM."
                    : waitingForVerification
                      ? "Checking whether Codex is ready in this VM."
                      : errors.has(presentation?.message ?? null)
                        ? null
                        : (presentation?.message ??
                          "The VM is preparing. Its Codex sign-in status will appear here.")}
          </Note>
        </div>
      ) : null}
      {presentation?.userCode ? (
        <p>
          Enter code{" "}
          <code className="select-all rounded bg-muted px-2 py-1 font-mono text-sm">
            {presentation.userCode}
          </code>{" "}
          on the sign-in page.
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {unknownChoice ? (
          <>
            <ActionButton
              label={busy ? "Checking choice…" : "Check selection"}
              disabled={busy}
              onPress={() => void run({ type: "check_selection" })}
            />
            <ActionButton
              label="Retry same choice"
              disabled={busy}
              onPress={() => void run({ type: "retry_selection" })}
            />
          </>
        ) : null}
        {presentation?.userCode ? (
          <ActionButton
            label="Copy code"
            disabled={busy}
            onPress={() => {
              const revision = actionRevision.current;
              void navigator.clipboard.writeText(presentation.userCode!).catch(() => {
                if (actionRevision.current === revision)
                  setError("Could not copy the code. Select and copy it above.");
              });
            }}
          />
        ) : null}
        {presentation?.canStart ? (
          <ActionButton
            label={presentation.startLabel}
            disabled={busy || loading}
            onPress={() => void run({ type: "start" })}
          />
        ) : null}
        {presentation?.url ? (
          <ActionButton
            label="Open Codex sign-in page"
            disabled={busy}
            onPress={() => void open()}
          />
        ) : null}
        {presentation?.canCancel && value?.auth.flowId ? (
          <ActionButton
            label="Cancel sign-in"
            disabled={busy}
            onPress={() => void run({ type: "cancel", flowId: value.auth.flowId! })}
          />
        ) : null}
        {!accountSelectionRequired &&
        !choiceLocked &&
        (readError || display.error || display.phase === "attention") ? (
          <ActionButton
            label={busy || loading ? "Checking sign-in…" : "Check sign-in status"}
            disabled={busy || loading}
            onPress={() => void run({ type: "refresh" })}
          />
        ) : null}
      </div>
      {[...errors].map((message) =>
        message ? (
          <p key={message} role="alert" className="text-destructive">
            {message}
          </p>
        ) : null,
      )}
    </section>
  );
}

function useVmClaudeGateway(environmentId: EnvironmentId, threadId: ThreadId, inVm: boolean) {
  const thread = useThreadShell({ environmentId, threadId });
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const driver = config?.providers.find(
    (item) => item.instanceId === thread?.modelSelection.instanceId,
  )?.driver;
  const gateway = useClaudeVmGatewayStatus(inVm && driver === "claudeAgent");
  return {
    claude: driver === "claudeAgent",
    block: inVm
      ? claudeVmGatewayBlock(gateway.data, { driver, inVm, canOpenSettings: true })
      : null,
  };
}

function VmCodexAccountSummary({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) {
  const state = useAtomValue(threadVmControls.providerAuthSourceViewAtom(environmentId, threadId));
  const openLink = useOpenLink(null);
  const source = state.data?.source;
  const [error, setError] = useState<string | null>(null);
  if (!source)
    return state.data?.error || state.error ? (
      <Note>{state.data?.error ?? state.error}</Note>
    ) : null;
  const presentation = threadVmAuthSourcePresentation(source);
  return (
    <div className="grid gap-0.5">
      <div className="px-3 pb-1">
        <Note>
          {presentation.label}. {presentation.detail}
        </Note>
      </div>
      {source.mode === "organization" ? (
        <a
          href="https://chatgpt.com/settings/usage"
          className={`${menuRowClassName} text-foreground hover:bg-accent [&>svg]:text-muted-foreground`}
          onClick={(event) => {
            event.preventDefault();
            void openLink("https://chatgpt.com/settings/usage", { recordHistory: false }).catch(
              () => setError("Could not open ChatGPT usage settings."),
            );
          }}
        >
          <GaugeIcon aria-hidden />
          <span className="min-w-0 flex-1">Manage usage</span>
          <ArrowUpRightIcon aria-hidden />
        </a>
      ) : null}
      {error ? (
        <div className="px-3">
          <Note>{error}</Note>
        </div>
      ) : null}
    </div>
  );
}

function ThreadVmControlPanel({
  environmentId,
  threadId,
  status,
  placement,
  deletionNote,
  candidates,
  readError,
  accountId,
  providerAuth,
  providerAuthError,
  providerAuthPending,
  authTransitionKey,
  workerAuth,
  children,
  queuePaused,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  status: RelayThreadVmStatus | null;
  placement: RelayPortableThreadPlacement | null | undefined;
  deletionNote: string | null;
  candidates: ReadonlyArray<RelayThreadVmReplacementCandidate>;
  readError: string | null;
  accountId: string;
  providerAuth: RelayThreadVmProviderAuth | null;
  providerAuthError: string | null;
  providerAuthPending: boolean;
  authTransitionKey: string | null;
  workerAuth: ThreadMoveWaitingForAuth | null | undefined;
  children: ReactNode;
  queuePaused: boolean;
}) {
  const registry = useContext(RegistryContext);
  const navigate = useNavigate();
  const claudeGateway = useVmClaudeGateway(environmentId, threadId, !!status?.allocation);
  const dispatch = useAtomCommand(threadVmControls.action, { reportFailure: false });
  const removeThread = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const preview = useAtomCommand(threadVmControls.openPreview, { reportFailure: false });
  const checkBackup = useAtomCommand(threadVmControls.checkBackupRecovery, {
    reportFailure: false,
  });
  const [backup, setBackup] = useState<RelayThreadVmBackupRecoveryCandidate | null>(null);
  const [previewPort, setPreviewPort] = useState("3000");
  const openLink = useOpenLink({ environmentId, threadId });

  const [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const isAccountDialog = confirm === "sign_in" || confirm === "change_account";
  const dialogRevision = useRef(0);
  const openedRevision = dialogRevision.current;
  const hasStatus = status !== null;
  const dialogOpen = hasStatus && confirm !== null;
  useLayoutEffect(() => {
    if (!hasStatus && confirm !== null) {
      dialogRevision.current++;
      setConfirm(null);
    }
  }, [hasStatus, confirm]);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const openConfirmation = (kind: string) => {
    dialogRevision.current++;
    setError(null);
    setConfirm(kind);
  };
  const closeConfirmation = () => {
    dialogRevision.current++;
    setConfirm(null);
  };
  const session = useAtomValue(managedRelaySessionAtom);
  const submit = useCallback(
    async (input: Parameters<typeof dispatch>[0]) => {
      const result = await dispatch(input);
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      return result.value;
    },
    [dispatch],
  );
  const lifecycle = useThreadVmActionJournal(
    threadVmActionJournal,
    session,
    threadMoveRelayUrl(),
    submit,
  );
  const pending = lifecycle.entries.find((entry) => entry.threadId === threadId);
  const settledRequest = useRef<string | null>(null);
  const finishedRequest =
    pending && savedVmRequestSettled(pending, status)
      ? `${pending.action.payload.operationId}:${status?.generation}`
      : null;
  const { ready: lifecycleReady, busy: lifecycleBusy, run: runLifecycle } = lifecycle;
  useEffect(() => {
    if (!pending || !finishedRequest || !lifecycleReady || lifecycleBusy) return;
    if (settledRequest.current === finishedRequest) return;
    settledRequest.current = finishedRequest;
    void runLifecycle(pending, "retry");
  }, [pending, finishedRequest, lifecycleReady, lifecycleBusy, runLifecycle]);
  const run = async (action: ThreadVmControlAction) => {
    if (busy) return;
    setError(null);
    if (await lifecycle.run({ environmentId, threadId, action })) setConfirm(null);
  };
  const capabilities = useAtomValue(threadVmControls.capabilitiesAtom);
  const presentation = threadVmPresentation({
    status,
    error: readError,
    pendingRequest: !!pending,
    queuePaused,
    providerAuth,
    providerAuthError,
    workerAuth,
    capabilities: capabilities.error || capabilities.isPending ? null : capabilities.data,
  });
  const { held } = presentation;
  const selectedBackup = currentThreadVmBackup(status, backup);
  const panelAction = (action: ThreadVmPanelAction) =>
    runThreadVmPanelAction(action, {
      status,
      selectedBackup,
      busy,
      currentDialogRevision: () => dialogRevision.current,
      openConfirmation,
      setError,
      setBusy,
      setBackup,
      readPreview: () => preview({ environmentId, threadId, port: Number(previewPort) }),
      openLink: (url) => openLink(url, { recordHistory: false }),
      readBackup: (expectedGeneration, sourceAllocationId) =>
        checkBackup({ environmentId, threadId, accountId, expectedGeneration, sourceAllocationId }),
      randomUUID,
      run,
      deleteThread: () => removeThread({ environmentId, input: { threadId } }),
      closeConfirmation,
      refresh: () => threadVmControls.refresh(registry, environmentId, threadId),
    });
  const primary = () => {
    const action = status ? presentation.primary?.type : "check";
    if (action) void panelAction(action);
  };
  const disabled = busy || lifecycle.busy || !lifecycle.ready;
  const requestFeedback = (
    <>
      {error || lifecycle.error ? (
        <Panel>
          {error ? (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          ) : null}
          {lifecycle.error ? (
            <p role="alert" className="text-destructive">
              {lifecycle.error}
            </p>
          ) : null}
        </Panel>
      ) : null}
      {pending ? (
        <Panel>
          <Note>{threadVmText.requestUnconfirmed}</Note>
          <ActionButton
            label="Send again"
            disabled={disabled}
            onPress={() => {
              void lifecycle.run(pending, "retry").then((accepted) => {
                if (accepted) setConfirm(null);
              });
            }}
          />
          {pending.action.type === "restore_backup" ? (
            <ActionButton
              label="Cancel recovery request"
              disabled={disabled}
              onPress={() => {
                if (pending.action.type === "restore_backup")
                  void run({ type: "cancel_backup_recovery", payload: pending.action.payload });
              }}
            />
          ) : null}
        </Panel>
      ) : null}
    </>
  );
  const perform = (close: () => void, action: () => void) => () => {
    close();
    action();
  };
  const refresh = (
    <Button
      variant="ghost-muted"
      size="icon-xs"
      aria-label="Refresh status"
      title="Refresh status"
      disabled={busy || lifecycle.busy}
      onClick={() => threadVmControls.refresh(registry, environmentId, threadId)}
    >
      <RefreshCwIcon aria-hidden />
    </Button>
  );
  const actions = (close: () => void, standalone = false) => (
    <div className="grid gap-0.5 border-t border-border pt-2 empty:hidden" aria-label="VM actions">
      {status?.allocation && !status.pendingProviderAuth && !claudeGateway.claude ? (
        <VmCodexAccountSummary environmentId={environmentId} threadId={threadId} />
      ) : null}
      {presentation.canManageProviderAuth && presentation.primary?.type !== "sign_in" ? (
        <MenuAction
          label={
            providerAuth?.requirement === "authenticated"
              ? "Change Codex account…"
              : "Codex account…"
          }
          icon={UserRoundCogIcon}
          disabled={disabled}
          onPress={perform(close, () =>
            openConfirmation(
              providerAuth?.requirement === "authenticated" ? "change_account" : "sign_in",
            ),
          )}
        />
      ) : null}
      {presentation.primary && !deletionNote && !standalone ? (
        <MenuAction
          label={presentation.primary.label}
          icon={primaryActionIcons[presentation.primary.type]}
          disabled={
            disabled ||
            (presentation.primary.type !== "replace" && presentation.disabledReason !== null)
          }
          onPress={perform(close, primary)}
        />
      ) : null}
      {presentation.canPreview ? (
        <MenuAction
          label="Open preview…"
          icon={AppWindowIcon}
          disabled={disabled}
          onPress={perform(close, () => openConfirmation("preview"))}
        />
      ) : null}
      {presentation.canRecoverBackup ? (
        <MenuAction
          label="Recover from backup…"
          icon={HistoryIcon}
          disabled={disabled}
          onPress={perform(close, () => void panelAction("check_backup"))}
        />
      ) : null}
      {presentation.canCancelRestore &&
      status?.restore &&
      presentation.primary?.type !== "cancel_restore" ? (
        <MenuAction
          label="Cancel restore"
          icon={CircleXIcon}
          disabled={disabled}
          onPress={perform(
            close,
            () => void run({ type: "cancel_restore", operationId: status?.restore!.operationId }),
          )}
        />
      ) : null}
      {presentation.canCancelReset &&
      status?.reset &&
      presentation.primary?.type !== "cancel_reset" ? (
        <MenuAction
          label="Cancel reset"
          icon={CircleXIcon}
          disabled={disabled}
          onPress={perform(
            close,
            () => void run({ type: "cancel_reset", operationId: status?.reset!.operationId }),
          )}
        />
      ) : null}
      {presentation.canCancelSetup && presentation.primary?.type !== "cancel_setup" ? (
        <MenuAction
          label="Cancel VM setup"
          icon={CircleXIcon}
          disabled={disabled}
          onPress={perform(close, () => void run({ type: "cancel_setup" }))}
        />
      ) : null}
      {status?.replacement ? (
        <MenuAction
          label="Cancel VM request"
          icon={CircleXIcon}
          disabled={disabled}
          onPress={perform(
            close,
            () =>
              void run({ type: "cancel_replacement", requestId: status?.replacement!.requestId }),
          )}
        />
      ) : null}
      {presentation.canDelete ? (
        <div className="not-first:mt-1.5 not-first:border-t not-first:border-border not-first:pt-1.5">
          <MenuAction
            label="Permanently delete thread"
            icon={Trash2Icon}
            danger
            disabled={disabled}
            onPress={perform(close, () => openConfirmation("delete"))}
          />
        </div>
      ) : null}
    </div>
  );
  const gatewayNotice = claudeGateway.block ? (
    <div
      className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-background px-3 py-2 text-xs"
      aria-label="Claude for VMs needs attention"
    >
      <p className="min-w-0 flex-1" role="status">
        {claudeGateway.block.message}
      </p>
      {claudeGateway.block.openSettings ? (
        <ActionButton
          label="Organization settings"
          disabled={false}
          onPress={() => void navigate({ to: "/settings/organization" })}
        />
      ) : null}
    </div>
  ) : null;
  const vmNotice =
    (status || readError || pending || deletionNote) &&
    (!presentation.ready || error || lifecycle.error || pending) ? (
      <div
        className="mb-2 rounded-lg border border-border bg-background px-3 py-2 text-xs"
        aria-label="VM needs attention"
      >
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-0 flex-1" role="status">
            {deletionNote ?? presentation.label}
          </p>
          {presentation.primary && !deletionNote ? (
            <ActionButton
              label={presentation.primary.label}
              disabled={
                disabled ||
                (presentation.primary.type !== "replace" && presentation.disabledReason !== null)
              }
              onPress={primary}
            />
          ) : null}
        </div>
        {presentation.disabledReason || presentation.detail ? (
          <Note>{presentation.disabledReason ?? presentation.detail}</Note>
        ) : null}
        {!dialogOpen ? requestFeedback : null}
      </div>
    ) : null;
  const notice =
    vmNotice && gatewayNotice ? (
      <>
        {vmNotice}
        {gatewayNotice}
      </>
    ) : (
      (vmNotice ?? gatewayNotice)
    );
  const ui = useMemo(
    () =>
      status || readError || pending || deletionNote
        ? {
            label: deletionNote ?? presentation.label,
            caption: presentation.ready
              ? "Ready"
              : presentation.label.replace(/^VM /, "").replace(/ VM$/, ""),
            tone: presentation.tone,
            notice,
            refresh,
            moveAction:
              presentation.primary && !deletionNote
                ? {
                    label: presentation.primary.label,
                    disabled:
                      disabled ||
                      (presentation.primary.type !== "replace" &&
                        presentation.disabledReason !== null),
                    onPress: primary,
                  }
                : null,
            moveFeedback: requestFeedback,
            ownsMoveNotice: (queue: ThreadPromptQueue | null | undefined) => {
              if (queue === undefined && !placement?.activeMove) return false;
              return threadMoveQueueOwnership({
                entries: queue?.entries,
                placement,
                status,
              }).ownsNotice;
            },
            actions,
            trigger,
          }
        : null,
    [
      status,
      placement,
      readError,
      pending,
      deletionNote,
      presentation.primary,
      presentation.disabledReason,
      primary,
      disabled,
      requestFeedback,
      presentation.label,
      presentation.ready,
      presentation.tone,
      notice,
      refresh,
      actions,
      trigger,
    ],
  );
  return (
    <ThreadVmUiContext value={ui}>
      {children}
      <AlertDialog
        open={dialogOpen}
        onOpenChange={(open) => {
          if (!open) closeConfirmation();
        }}
      >
        <AlertDialogPopup variant="scrollable" finalFocus={trigger}>
          <div className="relative">
            <AlertDialogHeader>
              <AlertDialogTitle>
                {confirm === "preview"
                  ? "Open private preview"
                  : isAccountDialog
                    ? "Codex account"
                    : confirm === "replacement"
                      ? "Choose a VM to replace"
                      : confirm === "delete"
                        ? "Permanently delete thread?"
                        : confirm === "reset"
                          ? "Reset VM?"
                          : confirm === "backup"
                            ? "Recover from backup?"
                            : "Replace this VM?"}
              </AlertDialogTitle>
              {!isAccountDialog ? (
                <AlertDialogDescription>
                  {threadVmConfirmationDetail(confirm)}
                </AlertDialogDescription>
              ) : null}
            </AlertDialogHeader>
            {isAccountDialog ? (
              <div className="absolute right-4 top-4">
                <Button
                  variant="ghost-muted"
                  size="icon-sm"
                  aria-label="Close Codex account"
                  onClick={closeConfirmation}
                >
                  <XIcon aria-hidden />
                </Button>
              </div>
            ) : null}
          </div>
          <div className="min-h-0 overflow-y-auto overscroll-contain">
            <Panel>
              {confirm === "preview" ? (
                <>
                  <Field
                    label="App port"
                    value={previewPort}
                    disabled={disabled}
                    onChange={setPreviewPort}
                  />
                  <ActionButton
                    label="Open private preview"
                    disabled={disabled || !presentation.canPreview}
                    onPress={() => void panelAction("open_preview")}
                  />
                </>
              ) : isAccountDialog ? (
                <VmCodexAccountDialog
                  environmentId={environmentId}
                  threadId={threadId}
                  accountId={accountId}
                  value={providerAuth}
                  readError={providerAuthError}
                  loading={providerAuthPending}
                  authTransitionKey={authTransitionKey}
                  forceChoice={confirm === "change_account"}
                  onChoiceSaved={() => {
                    if (dialogRevision.current === openedRevision) setConfirm("sign_in");
                  }}
                  onCheckStatus={() => threadVmControls.refresh(registry, environmentId, threadId)}
                  onOpenOrganizationSettings={() => {
                    closeConfirmation();
                    void navigate({
                      to: "/settings/organization",
                      hash: "organization-codex-vms",
                      hashScrollIntoView: false,
                    });
                  }}
                />
              ) : confirm === "replacement" && status?.replacement?.phase !== "awaiting_choice" ? (
                <Note>This VM request changed. Close this dialog to check its current status.</Note>
              ) : confirm === "replacement" ? (
                <>
                  {candidates.map((candidate, index) => (
                    <div
                      key={candidate.allocationId}
                      className="flex w-full items-center justify-between gap-3 rounded-lg border border-border p-3"
                    >
                      <div className="min-w-0">
                        <p className="truncate font-medium">
                          {candidate.title ?? "Untitled thread"}
                        </p>
                        <p className="text-muted-foreground">
                          {candidate.state}
                          {index === 0 ? " · Least recently active" : ""}
                        </p>
                        <p className="text-muted-foreground">
                          {candidate.lastWorkAt
                            ? `Last work: ${new Date(candidate.lastWorkAt).toLocaleString()}`
                            : "Last work unknown"}
                        </p>
                      </div>
                      <ActionButton
                        label="Replace…"
                        disabled={disabled || presentation.disabledReason !== null}
                        onPress={() => openConfirmation(candidate.allocationId)}
                      />
                    </div>
                  ))}
                  {!candidates.length ? (
                    <Note>
                      All VMs are busy or no saved workspace can be verified. Cancel this request or
                      wait until a VM is available.
                    </Note>
                  ) : null}
                  {status?.replacement ? (
                    <ActionButton
                      label="Cancel VM request"
                      disabled={disabled}
                      onPress={() =>
                        void run({
                          type: "cancel_replacement",
                          requestId: status?.replacement!.requestId,
                        })
                      }
                    />
                  ) : null}
                </>
              ) : confirm === "backup" && !held && status ? (
                busy ? (
                  <Note>Checking the saved backup…</Note>
                ) : selectedBackup ? (
                  <>
                    <Note>
                      Verified workspace from {new Date(selectedBackup.capturedAt).toLocaleString()}
                      .
                    </Note>
                    <ActionButton
                      label="Restore this backup"
                      disabled={disabled || capabilities.data?.restore !== true}
                      onPress={() => void panelAction("restore_backup")}
                    />
                  </>
                ) : (
                  <>
                    <Note>{threadVmBackupRecoveryUnavailable(backup?.blockedReason)}</Note>
                    <ActionButton
                      label="Retry backup check"
                      disabled={disabled}
                      onPress={() => void panelAction("check_backup")}
                    />
                  </>
                )
              ) : confirm === "reset" && !held && status ? (
                <>
                  {status?.repository ? (
                    <Note>
                      {status?.repository.branch} · {status?.repository.revision.slice(0, 12)}
                    </Note>
                  ) : null}
                  <ActionButton
                    label="Reset VM"
                    disabled={disabled || capabilities.data?.reset !== true}
                    onPress={() => void panelAction("confirm_reset")}
                  />
                </>
              ) : confirm === "delete" && !held && status ? (
                <ActionButton
                  label="Permanently delete thread"
                  danger
                  disabled={disabled || capabilities.data?.permanentDelete !== true}
                  onPress={() => void panelAction("delete")}
                />
              ) : confirm &&
                status?.replacement?.phase === "awaiting_choice" &&
                candidates.some((candidate) => candidate.allocationId === confirm) ? (
                <>
                  <Note>
                    {candidates.find((candidate) => candidate.allocationId === confirm)?.title ??
                      "Selected VM"}
                  </Note>
                  <ActionButton
                    label="Save and replace VM"
                    disabled={disabled || capabilities.data?.replacement !== true}
                    onPress={() =>
                      void run({
                        type: "select_replacement",
                        requestId: status?.replacement!.requestId,
                        victimAllocationId: confirm,
                      })
                    }
                  />
                </>
              ) : null}
            </Panel>
            {requestFeedback}
          </div>
          <AlertDialogFooter variant={isAccountDialog ? "bare" : "default"}>
            <Button variant="outline" onClick={closeConfirmation}>
              Close
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </ThreadVmUiContext>
  );
}
