import {
  EnvironmentId,
  ThreadId,
  type OrchestrationShellSnapshot,
  type ThreadRelayRouting,
  type ProviderAuthState,
  type OrchestrationThread,
  type ThreadPromptQueue,
} from "@t3tools/contracts";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts";
import {
  CodexVmConnectionError,
  RelayAuthInvalidError,
  RelayTenancyConflictError,
  RelayTenancyForbiddenError,
  RelayTenancyInvalidError,
  RelayTenancyNotFoundError,
  RelayThreadVmCodexAuthSource,
  RelayCodexVmConnection,
  RelayThreadVmPreviewPort,
} from "@t3tools/contracts/relay";
import type {
  RelayThreadVmStatus,
  RelayThreadVmResetRequest,
  RelayThreadVmRestoreRequest,
  RelayThreadVmBackupRecoveryRequest,
  RelayThreadDeletionRequest,
  RelayThreadVmProviderAuthBinding,
  RelayThreadVmProviderAuth,
  RelayPortableThreadPlacement,
  ThreadVmCapabilities,
  RelayThreadVmCodexAuthSelection,
  ThreadMoveWaitingForAuth,
} from "@t3tools/contracts/relay";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Option from "effect/Option";
import { HttpClientError } from "effect/unstable/http";
import { AsyncResult, Atom, AtomRegistry } from "effect/unstable/reactivity";
import {
  createRuntimeCommand,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommand,
} from "../state/runtime.ts";
import { ManagedRelayTenancyClient } from "./managedRelayTenancy.ts";
import {
  matchesVmRequest,
  matchesVmRequestStatus,
  type ThreadVmActionSubmission,
} from "./threadVmActionSubmission.ts";
import type { ThreadVmSubmissionGate } from "./threadVmActionController.ts";
import { createThreadVmCodexPreferenceAtoms } from "./threadVmCodexPreference.ts";
import {
  deriveThreadVmProviderAuthDialog,
  type ThreadVmProviderAuthDialogEvidence,
  type ThreadVmProviderAuthDialogView,
} from "./threadVmAccountDialog.ts";
export {
  deriveThreadVmProviderAuthDialog,
  type ThreadVmProviderAuthDialogInput,
  type ThreadVmProviderAuthDialogEvidence,
  type ThreadVmProviderAuthDialogView,
} from "./threadVmAccountDialog.ts";
import { ManagedRelayRequestFailedError, type ManagedRelayClientError } from "./managedRelay.ts";
import {
  managedRelaySessionAtom,
  readManagedRelaySnapshotState,
  type ManagedRelaySession,
} from "./managedRelayState.ts";

import {
  invalidateMissingThreadDownloads,
  invalidateThreadDownloads,
  portableThreadClientRouteAtom,
  resolvePortableThreadClientRoute,
  verifyPortableThreadClientRoute,
} from "./portableThreadLibrary.ts";

import {
  beginPortableThreadPlacementRead,
  forgetPortableThreadPlacement,
  isPortableThreadPlacementReadCurrent,
  rememberPortableThreadPlacement,
  portableThreadPlacementsAtom,
} from "./portableThreadPresentation.ts";

const controlKey = Schema.fromJsonString(Schema.Tuple([EnvironmentId, ThreadId]));
const encodeKey = Schema.encodeSync(controlKey);
const decodeKey = Schema.decodeSync(controlKey);
const decodePreviewPort = Schema.decodeUnknownEffect(RelayThreadVmPreviewPort);
const inFlightMove = (
  queue: ThreadPromptQueue | undefined,
  placement?: RelayPortableThreadPlacement | null,
) =>
  queue?.entries.some(
    (entry) =>
      entry.kind === "move" &&
      entry.state !== "pending" &&
      entry.operationId !== undefined &&
      !(
        placement?.activeMove?.phase === "aborted" &&
        placement.activeMove.operationId === entry.operationId
      ),
  ) === true;
const placementOperationPending = (placement: RelayPortableThreadPlacement | null | undefined) =>
  placement?.operationId != null || placement?.activeMove?.phase === "reopening";
const isRelayRequestFailure = Schema.is(ManagedRelayRequestFailedError);
const isPlacementAccessDenied = Schema.is(
  Schema.Union([RelayAuthInvalidError, RelayTenancyForbiddenError, RelayTenancyNotFoundError]),
);
const moveFailureDetail = (
  placement: RelayPortableThreadPlacement | null,
  queue?: ThreadPromptQueue,
) =>
  placement?.operationId != null &&
  !queue?.entries.some(
    (entry) =>
      entry.kind === "move" &&
      entry.operationId !== undefined &&
      entry.operationId !== placement.operationId,
  )
    ? (placement.moveFailureDetail ?? null)
    : null;

export const THREAD_DELETE_WARNING =
  "This permanently deletes conversation history and attachments. Any dedicated VM and saved workspaces are also deleted. Work stored only in the VM is lost. Archive the thread to keep it.";

function threadVmHostUnavailableReason(state: {
  readonly data: boolean | null;
  readonly isPending: boolean;
  readonly error: string | null;
}) {
  if (state.isPending) return "Checking VM host…";
  if (state.error) return "Could not check VM host. Reopen Run on to retry.";
  return state.data === true ? null : "VM host not configured";
}

export function threadVmBackupRecoveryUnavailable(reason: string | null | undefined) {
  switch (reason) {
    case "operation_in_progress":
      return "Another VM operation is still in progress. Wait for it to finish before checking again.";
    case "capture_time_unknown":
      return "This older backup has no confirmed capture time, so it cannot be selected for recovery.";
    case "conversation_unavailable":
      return "The conversation or its attachments are not completely saved. Recovery is unavailable; the existing data is kept.";
    default:
      return "No complete recovery backup is available. The existing VM data is kept.";
  }
}

export function threadVmAuthSourcePresentation(
  source: RelayThreadVmCodexAuthSource,
  currentConnection?: RelayCodexVmConnection | null,
) {
  const current =
    currentConnection === undefined && source.mode === "organization"
      ? source.connection
      : currentConnection;
  const usingPlan =
    source.mode === "organization" &&
    current?.connectionId === source.connectionId &&
    current.status === "connected";
  return source.mode === "personal"
    ? {
        label: "Personal Codex sign-in",
        detail: "Signed in separately inside this VM.",
        usingPlan: false,
      }
    : {
        label: `Organization Codex${source.connection.label ? ` · ${source.connection.label}` : ""}`,
        usingPlan,
        detail: usingPlan
          ? "Using organization ChatGPT plan."
          : current === null
            ? "Could not verify the current organization account. Check sign-in status before continuing."
            : current?.connectionId && current.connectionId !== source.connectionId
              ? "The organization account changed. Choose the replacement account or personal sign-in to continue."
              : "Ask an administrator to reconnect Codex for VMs in Organization settings.",
      };
}

/** A replacement organization connection is a new choice, even if the mode is unchanged. */
export function threadVmAuthSourceChoice(
  source: RelayThreadVmCodexAuthSelection | null | undefined,
  connection: RelayCodexVmConnection | null | undefined,
) {
  return {
    selectedValue:
      source?.mode === "organization"
        ? `organization:${source.connectionId}`
        : (source?.mode ?? null),
    organizationValue: connection?.connectionId
      ? `organization:${connection.connectionId}`
      : source?.mode === "organization"
        ? `organization:${source.connectionId}`
        : "organization:unavailable",
  };
}

const unsupportedAuthSource = (error: ManagedRelayClientError) =>
  error._tag === "ManagedRelayRequestFailedError" &&
  HttpClientError.isHttpClientError(error.cause) &&
  error.cause.response?.status === 404;

const isCodexVmConnectionError = Schema.is(CodexVmConnectionError);
const isRejectedAccountSelection = Schema.is(
  Schema.Union([
    CodexVmConnectionError,
    RelayAuthInvalidError,
    RelayTenancyConflictError,
    RelayTenancyForbiddenError,
    RelayTenancyInvalidError,
    RelayTenancyNotFoundError,
  ]),
);
const sameAccountMetadata = Schema.toEquivalence(
  Schema.Struct({
    source: Schema.NullOr(RelayThreadVmCodexAuthSource),
    connection: Schema.NullOr(RelayCodexVmConnection),
    sourceReadError: Schema.NullOr(Schema.String),
  }),
);
const requiresVmAccountSelection = (error: ManagedRelayClientError) =>
  error._tag === "ManagedRelayRequestFailedError" &&
  isCodexVmConnectionError(error.cause) &&
  error.cause.reason === "source_unavailable";

/** Managed VMs never expose a device-code prompt or a local account logout. */
export function threadVmProviderAuthPresentation(
  value: {
    readonly requirement: "sign_in_required" | "authenticated" | "provider_unavailable";
    readonly auth: ProviderAuthState;
    readonly authSource?: RelayThreadVmCodexAuthSource;
    readonly organizationConnection?: RelayCodexVmConnection | null;
  },
  now?: number,
) {
  const { auth, requirement } = value;
  if (value.authSource?.mode === "organization") {
    const source = threadVmAuthSourcePresentation(value.authSource, value.organizationConnection);
    return {
      title: source.label,
      message: !source.usingPlan
        ? source.detail
        : requirement === "provider_unavailable"
          ? (auth.message ?? source.detail)
          : requirement === "authenticated"
            ? `${source.detail} VM preparation continues automatically.`
            : "Checking the organization's Codex account in this VM…",
      expired: false,
      url: null,
      userCode: null,
      canStart: false,
      canCancel: false,
      startLabel: "Sign in to Codex",
    };
  }
  const expiresAt = auth.expiresAt === null ? null : Date.parse(auth.expiresAt);
  const expired =
    expiresAt !== null && (now === undefined || !Number.isFinite(expiresAt) || expiresAt <= now);
  const active = !expired && ["starting", "waiting", "verifying"].includes(auth.phase);
  const finished = requirement === "authenticated" || auth.phase === "succeeded";
  const interaction = auth.interaction;
  const candidate =
    interaction?.type === "deviceCode" || interaction?.type === "browser"
      ? interaction.url
      : auth.authorizationUrl;
  let url: string | null = null;
  if (candidate && active && !finished && requirement === "sign_in_required") {
    try {
      const parsed = new URL(candidate);
      if (
        parsed.protocol === "https:" &&
        !parsed.username &&
        !parsed.password &&
        ["chatgpt.com", "openai.com"].some(
          (host) => parsed.hostname === host || parsed.hostname.endsWith(`.${host}`),
        )
      )
        url = parsed.toString();
    } catch {
      /* A malformed provider link cannot be opened. */
    }
  }
  const message =
    requirement === "provider_unavailable"
      ? (auth.message ??
        "This VM needs an installed and configured Codex provider before preparation can continue.")
      : finished
        ? "Signed in to Codex. The VM is finishing preparation."
        : expired
          ? "This Codex sign-in code expired. Start sign-in again to get a new code."
          : auth.phase === "failed"
            ? (auth.message ?? "Codex sign-in failed. Try again to continue preparing this VM.")
            : auth.phase === "cancelled"
              ? "Sign-in was cancelled. The VM is still waiting; sign in again to continue."
              : auth.phase === "starting"
                ? "Starting Codex sign-in…"
                : auth.phase === "verifying"
                  ? "Checking your Codex sign-in…"
                  : auth.phase === "waiting"
                    ? "Finish signing in on Codex’s sign-in page. The VM will continue automatically."
                    : "Sign in to Codex for this VM. Preparation continues when sign-in finishes.";
  return {
    title:
      requirement === "provider_unavailable"
        ? "Codex needs attention"
        : finished
          ? "Codex signed in"
          : expired
            ? "Codex sign-in expired"
            : auth.phase === "cancelled"
              ? "Codex sign-in cancelled"
              : "Codex sign-in needed",
    message,
    expired,
    url,
    userCode:
      url && active && !finished && interaction?.type === "deviceCode"
        ? interaction.userCode
        : null,
    canStart: requirement === "sign_in_required" && !active && !finished,
    canCancel: active && !finished && auth.flowId !== null,
    startLabel:
      expired || auth.phase === "failed" || auth.phase === "cancelled"
        ? "Retry Codex sign-in"
        : "Sign in to Codex",
  };
}

export function withPortableThreadDeletion<
  W extends {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly threadId: ThreadId };
  },
  A,
  E,
  D,
  DE,
>(
  local: AtomCommand<W, A, E>,
  action: AtomCommand<
    { environmentId: EnvironmentId; threadId: ThreadId; action: ThreadVmControlAction },
    D,
    DE
  >,
  routeAtom: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Atom.Atom<ThreadRelayRouting | null>,
  operationId: () => string,
): AtomCommand<W, A | D, E> {
  return {
    label: local.label,
    run: async (registry: AtomRegistry.AtomRegistry, input: W) => {
      const threadId = input.input.threadId,
        route = registry.get(routeAtom(input.environmentId, threadId));
      if (!route) return local.run(registry, input);
      return settlePromise(async () => {
        if (!registry.get(managedRelaySessionAtom))
          throw new Error("Sign in to Launchpad Connect before deleting this thread.");
        const deleted = await action.run(registry, {
          environmentId: input.environmentId,
          threadId,
          action: {
            type: "delete",
            payload: { operationId: operationId(), confirmWorkspaceLoss: true },
          },
        });
        if (deleted._tag === "Failure") throw squashAtomCommandFailure(deleted);
        if (route.phase === "retired") {
          const purged = await local.run(registry, input);
          if (purged._tag === "Failure") throw squashAtomCommandFailure(purged);
        }
        return deleted.value;
      });
    },
  };
}

export type ThreadVmControlAction =
  | { readonly type: "resume" | "cancel_setup" }
  | { readonly type: "restore"; readonly payload: RelayThreadVmRestoreRequest }
  | { readonly type: "restore_backup"; readonly payload: RelayThreadVmBackupRecoveryRequest }
  | {
      readonly type: "cancel_backup_recovery";
      readonly payload: RelayThreadVmBackupRecoveryRequest;
    }
  | { readonly type: "reset"; readonly payload: RelayThreadVmResetRequest }
  | { readonly type: "cancel_restore" | "cancel_reset"; readonly operationId: string }
  | {
      readonly type: "select_replacement";
      readonly requestId: string;
      readonly victimAllocationId: string;
    }
  | { readonly type: "cancel_replacement"; readonly requestId: string }
  | { readonly type: "delete"; readonly payload: RelayThreadDeletionRequest };

/** Presentation depends on confirmed relay state, never a speculative local power state. */
export function threadVmStatusLabel(status: RelayThreadVmStatus) {
  if (status.restore?.errorCode) return "VM restore needs attention";
  if (status.reset?.errorCode) return "VM reset needs attention";
  if (status.finalSave?.errorCode) return "Saving VM needs attention";
  if (status.setupPhase === "failed" && !status.pendingProviderAuth)
    return "VM setup needs attention";
  if (status.pendingProviderAuth)
    return status.pendingProviderAuth.generation === status.generation + 1
      ? "Preparing VM"
      : "Sign in to Codex";
  if (status.replacement?.phase === "awaiting_choice") return "VM limit reached";
  if (status.replacement?.phase === "waiting") return "Saving the selected VM before replacement";
  if (status.finalSave)
    return status.finalSave.phase === "deleting"
      ? "Stopping VM after saving"
      : "Saving VM workspace";
  if (status.reset) return "Resetting VM — queue will remain paused";
  if (status.restore) {
    switch (status.restore.recoveryStage) {
      case "saving_history":
        return "Saving conversation for recovery";
      case "retaining_source":
        return "Preserving the previous VM";
      case "stopping_source":
        return "Stopping the previous VM";
    }
    switch (status.restore.phase) {
      case "pending":
        return "Waiting to restore VM";
      case "preparing":
      case "prepared":
        return "Checking saved workspace";
      case "boot_preparing":
      case "boot_prepared":
        return "Preparing replacement VM";
      case "committed":
      case "creating":
      case "booted":
        return "Starting replacement VM";
      case "bootstrapping":
        return "Preparing restored VM";
      case "importing":
        return "Restoring conversation — queue stays paused";
      case "aborting":
        return "Cancelling VM restore";
      default:
        return "Restoring saved VM";
    }
  }
  if (status.sourceMissing) return "VM no longer available";
  if (status.resumePhase && status.resumePhase !== "completed") return "Resume requested";
  if (status.pausePhase === "pending" || status.pausePhase === "sealed") return "Pausing VM";
  if (status.allocation?.state === "running" && status.sourceActivationPending)
    return "Waiting for VM";
  if (status.savedDisk?.phase === "expired") return "Saved workspace expired";
  if (status.savedDisk?.phase === "expiring") return "Saved workspace is expiring";
  if (status.savedDisk) return "VM stopped — workspace saved";
  if (status.setupPhase === "failed") return "VM setup needs attention";
  if (status.capacityState === "waiting") return "Waiting for VM capacity";
  if (
    status.allocation?.state === "creating" ||
    status.setupPhase === "pending" ||
    status.setupPhase === "running"
  )
    return "Preparing VM";
  if (status.allocation?.state === "paused") return "VM paused";
  if (status.allocation?.state === "deleting") return "Stopping VM";
  if (status.allocation?.state === "running" && status.setupPhase === "ready")
    return status.activity === "busy" ? "VM working" : "VM ready";
  return "VM status unavailable";
}

export type ThreadVmPrimaryAction =
  | "resume"
  | "restore"
  | "reset"
  | "sign_in"
  | "replace"
  | "cancel_setup"
  | "cancel_restore"
  | "cancel_reset"
  | "check";

/** Numeric policy values do not enable relay workers. */
export function threadVmCapabilityLabel(
  capabilities: ThreadVmCapabilities | null,
  capability: keyof ThreadVmCapabilities,
) {
  return capabilities === null
    ? "Status unknown"
    : capabilities[capability]
      ? "Enabled"
      : "Inactive";
}

/** Sentences the web and mobile VM controls show in the same situations. */
export const threadVmText = {
  chooseAccount: "Choose personal sign-in or a connected organization account to continue.",
  checkingSignIn: "Checking Codex sign-in",
  signInCheckFailed: "Could not check Codex sign-in",
  requestChanged: "Close this dialog to check its current status.",
  choiceUnconfirmed: "Check whether your account choice went through before choosing another.",
  requestUnconfirmed: "This VM request isn’t confirmed yet.",
} as const;

/** Body of the VM confirmation dialog the controls opened, keyed by its `confirm` state. */
export function threadVmConfirmationDetail(confirm: string | null) {
  switch (confirm) {
    case "preview":
      return "Enter the port your application is listening on inside this VM.";
    case "replacement":
      return "Your VM allowance is full. Choose a VM to save and stop. The least recently active choice is listed first.";
    case "delete":
      return "This removes the conversation, attachments, VM and all saved workspaces. This cannot be undone.";
    case "reset":
      return "Keeps the conversation and rebuilds the workspace from the Git commit this VM started from. Everything else in the VM is lost, including uncommitted changes and .env files. Queued prompts stay paused until you resume them.";
    case "backup":
      return "The conversation is kept. Workspace changes after the selected backup may be lost. Queued prompts stay paused until you resume them.";
    default:
      return "Save and stop the selected VM before using its slot. Replacement waits until its backup is verified and stopping is confirmed.";
  }
}

const authWaitPresentation = {
  account_selection: {
    label: "Choose a Codex account",
    detail: threadVmText.chooseAccount,
  },
  personal_sign_in: {
    label: "Waiting for Codex sign-in",
    detail: "Finish Codex sign-in to continue preparing this VM.",
  },
  organization_connection: {
    label: "Connect organization Codex",
    detail: "Connect or reconnect Codex for VMs in Organization settings.",
  },
  verification: {
    label: "Checking Codex sign-in",
    detail: "Checking whether Codex is ready. Preparation continues automatically.",
  },
} satisfies Record<ThreadMoveWaitingForAuth, { label: string; detail: string }>;

/** Enrollment identifies the target; a move worker must confirm that its guest can inspect auth. */
function threadVmProviderAuthReady(
  status: RelayThreadVmStatus | null | undefined,
  workerAuth: ThreadMoveWaitingForAuth | null | undefined,
) {
  const binding = status?.pendingProviderAuth;
  return !!(
    status &&
    binding &&
    (binding.generation === status.generation ||
      (binding.generation === status.generation + 1 && typeof workerAuth === "string"))
  );
}

/** A single presentation model is shared by the chat, VM overview and mobile client. */
export function threadVmPresentation(input: {
  readonly status: RelayThreadVmStatus | null;
  readonly error?: string | null;
  readonly pendingRequest?: boolean;
  readonly queuePaused?: boolean;
  readonly capabilities?: ThreadVmCapabilities | null;
  readonly providerAuth?: RelayThreadVmProviderAuth | null;
  readonly providerAuthError?: string | null;
  readonly workerAuth?: ThreadMoveWaitingForAuth | null | undefined;
}) {
  const { status } = input;
  const workerAuth = status?.pendingProviderAuth ? input.workerAuth : undefined;
  const workerWait = workerAuth !== undefined && workerAuth !== null;
  const authReady = threadVmProviderAuthReady(status, workerAuth);
  const verificationError =
    authReady && workerAuth === "verification" ? input.providerAuthError : null;
  const canManageProviderAuth = !input.error && authReady && workerAuth !== "verification";
  const providerAuth = authReady ? input.providerAuth : null;
  const authWait =
    typeof workerAuth === "string" && providerAuth?.requirement !== "authenticated"
      ? authWaitPresentation[workerAuth]
      : null;
  const awaitingSourceActivation =
    status?.allocation?.state === "running" && status.sourceActivationPending;
  const held = !!(
    input.pendingRequest ||
    awaitingSourceActivation ||
    status?.pendingProviderAuth ||
    status?.pausePhase === "pending" ||
    status?.pausePhase === "sealed" ||
    status?.finalSave ||
    status?.restore ||
    status?.reset ||
    status?.replacement ||
    (status?.resumePhase && status.resumePhase !== "completed")
  );
  const activePause = status?.pausePhase === "pending" || status?.pausePhase === "sealed";
  const missingSource = status?.sourceMissing && !status.restore;
  const ready =
    !input.error &&
    status?.allocation?.state === "running" &&
    status.setupPhase === "ready" &&
    !held &&
    !activePause;
  const failed = !!(
    input.error ||
    missingSource ||
    verificationError ||
    (status?.pendingProviderAuth &&
      !workerWait &&
      providerAuth?.requirement === "provider_unavailable") ||
    status?.restore?.errorCode ||
    status?.reset?.errorCode ||
    status?.finalSave?.errorCode ||
    (status?.setupPhase === "failed" && !status.pendingProviderAuth)
  );
  const label = input.error
    ? "VM status unavailable"
    : verificationError
      ? "Could not check Codex sign-in"
      : status?.pendingProviderAuth && !authReady
        ? "Preparing VM"
        : authWait
          ? authWait.label
          : status?.pendingProviderAuth && providerAuth?.requirement === "provider_unavailable"
            ? "Codex needs attention"
            : status?.pendingProviderAuth && providerAuth?.requirement === "authenticated"
              ? "Preparing VM"
              : status
                ? threadVmStatusLabel(status)
                : "VM status unavailable";
  let primary: { type: ThreadVmPrimaryAction; label: string } | null = null;
  if (input.error || verificationError || !status)
    primary = { type: "check", label: "Check status" };
  else if (status.pendingProviderAuth)
    primary =
      !canManageProviderAuth || providerAuth?.requirement === "authenticated"
        ? null
        : !workerWait && providerAuth?.requirement === "provider_unavailable"
          ? { type: "check", label: "Check status" }
          : {
              type: "sign_in",
              label:
                workerAuth === "account_selection"
                  ? "Choose account"
                  : workerAuth === "organization_connection"
                    ? "Connect Codex"
                    : ["waiting", "verifying"].includes(providerAuth?.auth.phase ?? "")
                      ? "Finish Codex sign-in"
                      : "Sign in to Codex",
            };
  else if (status.replacement?.phase === "awaiting_choice")
    primary = { type: "replace", label: "Choose a VM to replace" };
  else if (status.restore && status.restore.canCancel === true)
    primary = { type: "cancel_restore", label: "Cancel restore" };
  else if (status.reset && ["pending", "creating"].includes(status.reset.phase))
    primary = { type: "cancel_reset", label: "Cancel reset" };
  else if (!held && status.setupPhase === "failed")
    primary = { type: "cancel_setup", label: "Cancel VM setup" };
  else if (!held && !activePause && !missingSource && status.allocation?.state === "paused")
    primary = { type: "resume", label: "Resume VM" };
  else if (!held && status.savedDisk?.phase === "available" && status.savedDisk.operationId)
    primary = { type: "restore", label: "Restore VM" };
  else if (!held && status.savedDisk?.phase === "expired" && status.repository)
    primary = { type: "reset", label: "Reset VM…" };
  else if (label === "VM status unavailable") primary = { type: "check", label: "Check status" };
  const missingSourceDetail = missingSource
    ? status.lastVerifiedBackupAt
      ? "The VM is gone. Recover from a verified backup to continue working. Your conversation is kept."
      : "The VM is gone and there’s no verified backup. You can still read this conversation or delete it."
    : null;
  const detail =
    input.error ??
    verificationError ??
    missingSourceDetail ??
    (status?.pendingProviderAuth
      ? !authReady
        ? "VM preparation continues automatically."
        : authWait
          ? authWait.detail
          : providerAuth?.requirement === "provider_unavailable"
            ? (providerAuth.auth.message ??
              "Codex is unavailable in this VM. Its runner needs attention before preparation can continue.")
            : providerAuth?.requirement === "authenticated"
              ? "Codex is signed in. VM preparation continues automatically."
              : "Sign in to Codex inside this VM. Your Launchpad Connect account is already connected."
      : status?.setupPhase === "failed" && !status.pendingProviderAuth
        ? "Preparation stopped. Cancel this setup before trying another move. Your conversation is kept."
        : status?.restore?.errorCode || status?.reset?.errorCode || status?.finalSave?.errorCode
          ? `Couldn’t confirm the last step. Your data is kept. Check status${status?.restore?.canCancel === true || ["pending", "creating"].includes(status?.reset?.phase ?? "") ? ", or cancel the step" : ""}.`
          : status?.allocation?.state === "paused" && !status.restore
            ? "The conversation is available. Resume the VM when you need to continue working."
            : awaitingSourceActivation
              ? "The VM is running. Waiting for this conversation to reopen."
              : status?.savedDisk?.phase === "available"
                ? "The VM is stopped. Restore its saved workspace to continue."
                : status?.savedDisk?.phase === "expired"
                  ? "The saved workspace expired. Reset the VM to rebuild it from the Git commit it started from; the conversation is kept."
                  : ready && input.queuePaused
                    ? "The VM is ready. Queued messages stay paused until you resume the queue."
                    : status?.resumePhase && status.resumePhase !== "completed"
                      ? "Request accepted. Waiting for the VM to be ready."
                      : null);
  const capability =
    primary?.type === "restore"
      ? "restore"
      : primary?.type === "reset"
        ? "reset"
        : primary?.type === "replace"
          ? "replacement"
          : primary?.type === "resume"
            ? "configured"
            : null;
  const disabledReason =
    capability && input.capabilities !== undefined
      ? input.capabilities === null
        ? "The available VM actions aren’t known yet. Check status before continuing."
        : !input.capabilities[capability]
          ? "This VM action isn’t available right now."
          : null
      : null;
  return {
    disabledReason,
    label: ready && input.queuePaused ? "VM ready · queue paused" : label,
    tone: failed
      ? ("danger" as const)
      : ready
        ? ("success" as const)
        : primary && !workerWait
          ? ("attention" as const)
          : ("neutral" as const),
    detail,
    primary,
    held,
    ready,
    canManageProviderAuth,
    canPreview:
      ready &&
      !failed &&
      (input.capabilities === undefined || input.capabilities?.privatePreview === true),
    canRecoverBackup:
      !input.error &&
      (input.capabilities === undefined || input.capabilities?.restore === true) &&
      !held &&
      !!status?.lastVerifiedBackupAt &&
      !["creating", "captured", "verifying", "cleanup"].includes(status.backupPhase ?? "") &&
      (status.allocation?.state === "running" || status.allocation?.state === "paused"),
    canDelete:
      !!status &&
      !input.error &&
      !held &&
      (input.capabilities === undefined || input.capabilities?.permanentDelete === true),
    canCancelSetup: !held && ["pending", "running", "failed"].includes(status?.setupPhase ?? ""),
    canCancelRestore: !!status?.restore && status.restore.canCancel === true,
    canCancelReset: !!status?.reset && ["pending", "creating"].includes(status.reset.phase),
  };
}

function threadVmWorkerAuthProgress(
  placement: RelayPortableThreadPlacement | null | undefined,
  status: RelayThreadVmStatus | null | undefined,
) {
  const binding = status?.pendingProviderAuth;
  if (
    !placement?.operationId ||
    status?.threadId !== placement.threadId ||
    status.generation !== placement.generation ||
    binding?.operationId !== placement.operationId ||
    ![placement.generation, placement.generation + 1].includes(binding.generation)
  )
    return undefined;
  return placement.moveProgress
    ?.filter(
      (progress) =>
        progress.threadId === placement.threadId &&
        progress.operationId === binding.operationId &&
        progress.environmentId === binding.environmentId &&
        progress.generation === binding.generation &&
        progress.participant === "destination",
    )
    .sort((a, b) => b.attempt - a.attempt || b.revision - a.revision)[0];
}

/** Only the pending destination's accepted receipt can change its auth overlay. */
export function threadVmWorkerAuthState(
  placement: RelayPortableThreadPlacement | null | undefined,
  status: RelayThreadVmStatus | null | undefined,
): ThreadMoveWaitingForAuth | null | undefined {
  return threadVmWorkerAuthProgress(placement, status)?.waitingForAuth;
}

/** Byte counts come from verified transfer receipts, with no guessed overall percentage. */
export function threadMoveProgressPresentation(
  placement: RelayPortableThreadPlacement | null | undefined,
) {
  if (!placement?.operationId || placement.moveFailureDetail) return null;
  const snapshots =
    placement.moveProgress?.filter(
      (progress) =>
        progress.operationId === placement.operationId &&
        progress.threadId === placement.threadId &&
        progress.generation ===
          placement.generation +
            (progress.environmentId === placement.environmentId
              ? 0
              : progress.participant === "destination"
                ? 1
                : -1),
    ) ?? [];
  const destination = snapshots.filter((progress) => progress.participant === "destination");
  const progress = [...(destination.length ? destination : snapshots)].sort(
    (a, b) =>
      b.attempt - a.attempt || b.revision - a.revision || b.updatedAt.localeCompare(a.updatedAt),
  )[0];
  if (!progress) return null;
  const authWait =
    progress.participant === "destination" && progress.waitingForAuth
      ? authWaitPresentation[progress.waitingForAuth]
      : null;
  const labels = {
    capturing: "Saving conversation",
    packing: "Preparing files",
    uploading: "Uploading files",
    downloading: "Downloading files",
    installing: "Restoring files and conversation",
    setup: "Preparing project",
    activating: "Opening the new location",
  };
  const bytes = (value: number) =>
    value >= 1_048_576
      ? `${(value / 1_048_576).toFixed(1)} MB`
      : value >= 1024
        ? `${Math.round(value / 1024)} KB`
        : `${value} B`;
  return {
    label: authWait?.label ?? labels[progress.stage],
    detail:
      authWait?.detail ??
      (progress.totalBytes === null
        ? null
        : `${bytes(progress.completedBytes)} of ${bytes(progress.totalBytes)}`),
    stage: progress.stage,
  };
}

/** A refreshed status must still permit the command selected by the user. */
export function threadVmActionUnavailableReason(
  action: ThreadVmControlAction,
  status: RelayThreadVmStatus,
) {
  if (
    "payload" in action &&
    "expectedGeneration" in action.payload &&
    action.payload.expectedGeneration !== status.generation &&
    !(action.type === "restore" && status.restore?.operationId === action.payload.operationId) &&
    !(action.type === "reset" && status.reset?.operationId === action.payload.operationId)
  )
    return "This thread’s VM changed. Check its current status before trying again.";
  const presentation = threadVmPresentation({ status });
  if (action.type === "resume" && status.sourceMissing)
    return "This VM is no longer available. Check recovery options.";
  if (action.type === "resume" && status.allocation?.state !== "paused" && !status.resumePhase)
    return "This VM is no longer paused. Check its current status.";
  if (
    action.type === "reset" &&
    status.reset?.operationId !== action.payload.operationId &&
    (presentation.primary?.type !== "reset" ||
      status.repository?.canonicalKey !== action.payload.canonicalKey ||
      status.repository.branch !== action.payload.branch ||
      status.repository.revision !== action.payload.revision)
  )
    return "Reset is available only after the saved workspace expires.";
  if (
    action.type === "restore" &&
    status.restore?.operationId !== action.payload.operationId &&
    status.replacement?.requestId !== action.payload.operationId &&
    (presentation.primary?.type !== "restore" ||
      status.savedDisk?.operationId !== action.payload.savedDiskOperationId)
  )
    return "This saved workspace is no longer available to restore.";
  if (
    action.type === "restore_backup" &&
    (!presentation.canRecoverBackup ||
      status.allocation?.allocationId !== action.payload.backup.sourceAllocationId)
  )
    return "This VM changed. Check its backup again.";
  if (action.type === "cancel_restore" && status.restore?.operationId !== action.operationId)
    return "This restore request changed. Check its current status.";
  if (action.type === "cancel_restore" && !presentation.canCancelRestore)
    return "This restore can no longer be cancelled. Check its current status.";
  if (action.type === "cancel_reset" && status.reset?.operationId !== action.operationId)
    return "This reset request changed. Check its current status.";
  return null;
}

const isMissingVmRequest = Schema.is(RelayTenancyNotFoundError);
const unconfirmedVmRequest = () =>
  new OrchestrationDispatchCommandError({
    message: "Could not confirm the original VM request. Check its status before trying again.",
  });
const reconcileVmAction = Effect.fnUntraced(function* (
  relay: ManagedRelayTenancyClient["Service"],
  auth: { clerkToken: string; threadId: ThreadId },
  action: ThreadVmActionSubmission["action"],
  retry: boolean,
) {
  const request = { ...auth, operationId: action.payload.operationId };
  const reply =
    action.type === "reset"
      ? yield* relay.getThreadVmReset(request).pipe(
          Effect.map((reset) => ({ status: "accepted" as const, reset })),
          Effect.result,
        )
      : yield* relay.getThreadVmRestore(request).pipe(
          Effect.map((restore) => ({ status: "accepted" as const, restore })),
          Effect.result,
        );
  if (reply._tag === "Failure") {
    const error = reply.failure;
    if (
      !retry ||
      error._tag !== "ManagedRelayRequestFailedError" ||
      !isMissingVmRequest(error.cause) ||
      error.cause.reason !== "thread_not_found"
    )
      return yield* error;
    const status = yield* relay.getThreadVmRequestStatus({
      ...request,
      type: action.type,
      allocationId: action.payload.allocationId,
      expectedGeneration: action.payload.expectedGeneration,
    });
    if (!matchesVmRequestStatus(auth.threadId, action, status))
      return yield* unconfirmedVmRequest();
    return status.status === "absent" ? null : status;
  }
  const receipt = "reset" in reply.success ? reply.success.reset : reply.success.restore;
  if (
    !matchesVmRequest(auth.threadId, action.payload, receipt) ||
    (!(retry && (receipt.phase === "aborted" || receipt.phase === "cancelled")) &&
      (receipt.phase !== "completed" || receipt.errorCode !== null))
  )
    return yield* unconfirmedVmRequest();
  return reply.success;
});

/** Only mounted thread views refresh. All reads are relay-only and never wake compute. */
export function createThreadVmControlAtoms<R, E, AE = never>(
  runtime: Atom.AtomRuntime<ManagedRelayTenancyClient | R, E>,
  snapshotAtom: (environmentId: EnvironmentId) => Atom.Atom<OrchestrationShellSnapshot | null>,
  savedRouteAtom?: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Atom.Atom<ThreadRelayRouting | null>,
  cachedArchivedSnapshotAtom?: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationShellSnapshot, AE>>,
  threadDetailAtom?: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Atom.Atom<Pick<OrchestrationThread, "promptQueue"> | null>,
) {
  const capabilitiesQueryAtom = runtime
    .atom(
      Effect.gen(function* () {
        const relay = yield* ManagedRelayTenancyClient;
        if (!normalizeSecureRelayUrl(relay.relayUrl)) return null;
        return (yield* relay.getHealth()).threadVmCapabilities ?? null;
      }),
    )
    .pipe(Atom.setIdleTTL(0));
  const capabilitiesAtom = Atom.make((get) =>
    readManagedRelaySnapshotState(get(capabilitiesQueryAtom)),
  ).pipe(Atom.setIdleTTL(0));
  const draftLaunchConfigurationAtom = Atom.make((get) => {
    const state = get(capabilitiesAtom);
    const unavailableReason =
      !state.isPending && state.error === null && state.data?.startFromDraft !== true
        ? "Update Launchpad Connect to start new threads in private VMs."
        : threadVmHostUnavailableReason({ ...state, data: state.data?.configured ?? null });
    return {
      unavailableReason,
      isPending: state.isPending,
      moveEnvironmentFiles: state.data?.moveEnvironmentFiles === true,
      startFromBranch: state.data?.startFromBranch === true,
    };
  }).pipe(Atom.setIdleTTL(0));
  const hostConfigurationQueryAtom = runtime
    .atom(
      Effect.gen(function* () {
        const relay = yield* ManagedRelayTenancyClient;
        if (!normalizeSecureRelayUrl(relay.relayUrl)) return false;
        return (yield* relay.getHealth()).threadVmConfigured === true;
      }),
    )
    .pipe(Atom.setIdleTTL(0));
  const hostConfigurationAtom = Atom.make((get) => {
    const state = readManagedRelaySnapshotState(get(hostConfigurationQueryAtom));
    return { ...state, unavailableReason: threadVmHostUnavailableReason(state) };
  }).pipe(Atom.setIdleTTL(0));
  const keyFor = (environmentId: EnvironmentId, threadId: ThreadId) =>
    encodeKey([environmentId, threadId]);
  const deletionAtom = Atom.family((_key: string) =>
    Atom.make<{ accountId: string; operationId: string } | null>(null).pipe(Atom.keepAlive),
  );
  const routeAtom = Atom.family((key: string) =>
    Atom.make((get) => {
      const [environmentId, threadId] = decodeKey(key);
      return resolvePortableThreadClientRoute(
        get(snapshotAtom(environmentId))?.threads.find((thread) => thread.id === threadId)
          ?.relayRouting ??
          (savedRouteAtom ? get(savedRouteAtom(environmentId, threadId)) : null) ??
          (cachedArchivedSnapshotAtom
            ? Option.getOrNull(
                AsyncResult.value(get(cachedArchivedSnapshotAtom(environmentId))),
              )?.threads.find((thread) => thread.id === threadId)?.relayRouting
            : null) ??
          null,
        get(portableThreadClientRouteAtom(environmentId, threadId)),
      );
    }).pipe(
      Atom.withEquality<ThreadRelayRouting | null>(
        (a, b) =>
          a?.relayUrl === b?.relayUrl && a?.generation === b?.generation && a?.phase === b?.phase,
      ),
    ),
  );
  const authorize = Effect.fnUntraced(function* (
    registry: AtomRegistry.AtomRegistry,
    key: string,
    expectedAccount?: string,
    recoveryRelay?: string,
  ) {
    const session = registry.get(managedRelaySessionAtom),
      route = registry.get(routeAtom(key)) ?? (recoveryRelay ? { relayUrl: recoveryRelay } : null),
      relay = yield* ManagedRelayTenancyClient;
    if (!session || (expectedAccount !== undefined && session.accountId !== expectedAccount))
      return yield* new OrchestrationDispatchCommandError({
        message: "Connect to this thread’s Launchpad Connect account first.",
      });
    if (
      !route ||
      !normalizeSecureRelayUrl(relay.relayUrl) ||
      (recoveryRelay !== undefined &&
        normalizeSecureRelayUrl(recoveryRelay) !== normalizeSecureRelayUrl(relay.relayUrl)) ||
      normalizeSecureRelayUrl(route.relayUrl) !== normalizeSecureRelayUrl(relay.relayUrl)
    )
      return yield* new OrchestrationDispatchCommandError({
        message: "This thread isn’t connected through this app’s Launchpad Connect.",
      });
    const clerkToken = yield* session.readClerkToken();
    if (!clerkToken || registry.get(managedRelaySessionAtom) !== session)
      return yield* new OrchestrationDispatchCommandError({
        message: "Sign in again before changing this VM.",
      });
    return { relay, clerkToken, session };
  });
  const configuredRelayAtom = runtime.atom(
    Effect.map(ManagedRelayTenancyClient, (relay) => normalizeSecureRelayUrl(relay.relayUrl)),
  );
  const knownActiveMovePlacementAtom = Atom.family((threadId: ThreadId) =>
    Atom.make((get) => {
      const proofs = get(portableThreadPlacementsAtom),
        session = get(managedRelaySessionAtom),
        configured = readManagedRelaySnapshotState(get(configuredRelayAtom));
      if (
        !proofs ||
        proofs.session !== session ||
        configured.isPending ||
        configured.error ||
        proofs.relayUrl !== configured.data
      )
        return null;
      const placement = proofs.placements.get(threadId);
      return placement?.activeMove && placementOperationPending(placement) ? placement : null;
    }).pipe(Atom.setIdleTTL(0)),
  );
  type LocationState = {
    session: ManagedRelaySession;
    relayUrl: string;
    request: number;
    generation: number;
    recoveryRequested: boolean;
    /** Confirm the final placement even after a claimed move leaves the queue. */
    trackingMove: boolean;
    placement: RelayPortableThreadPlacement | null;
    error: string | null;
    isPending: boolean;
  };
  const locationStateAtom = Atom.family((_threadId: ThreadId) =>
    Atom.make<LocationState | null>(null).pipe(Atom.keepAlive),
  );
  const scopedLocationAtom = Atom.family((key: string) =>
    Atom.make((get) => {
      const [, threadId] = decodeKey(key),
        state = get(locationStateAtom(threadId)),
        configured = readManagedRelaySnapshotState(get(configuredRelayAtom));
      if (
        state?.session !== get(managedRelaySessionAtom) ||
        configured.isPending ||
        configured.error ||
        state?.relayUrl !== configured.data
      )
        return null;
      const proofs = get(portableThreadPlacementsAtom);
      const placement =
        proofs?.session === state.session &&
        proofs.relayUrl === state.relayUrl &&
        (proofs.reads.get(threadId) ?? 0) >= state.request
          ? proofs.placements.get(threadId)
          : null;
      return placement
        ? {
            ...state,
            placement,
            generation: placement.generation,
            trackingMove: placementOperationPending(placement),
            error: null,
            isPending: false,
          }
        : state;
    }),
  );
  const confirmedLocationAtom = Atom.family((key: string) =>
    Atom.make((get) => {
      const state = get(scopedLocationAtom(key)),
        route = get(routeAtom(key));
      return state &&
        !state.error &&
        !state.isPending &&
        (state.placement?.generation ?? 0) >= (route?.generation ?? 0)
        ? state.placement
        : null;
    }),
  );
  const readLocation = Effect.fnUntraced(function* (
    registry: AtomRegistry.AtomRegistry,
    key: string,
    expectedAccount?: string,
    recoveryRelay?: string,
    explicit = false,
  ) {
    const session = registry.get(managedRelaySessionAtom),
      relay = yield* ManagedRelayTenancyClient;
    if (!session || (expectedAccount !== undefined && session.accountId !== expectedAccount))
      return yield* new OrchestrationDispatchCommandError({
        message: "Connect to this thread’s Launchpad Connect account first.",
      });
    const relayUrl = normalizeSecureRelayUrl(relay.relayUrl),
      configuredRelay = yield* AtomRegistry.getResult(registry, configuredRelayAtom, {
        suspendOnWaiting: true,
      });
    if (
      !relayUrl ||
      configuredRelay !== relayUrl ||
      registry.get(managedRelaySessionAtom) !== session ||
      (recoveryRelay && normalizeSecureRelayUrl(recoveryRelay) !== relayUrl)
    )
      return yield* new OrchestrationDispatchCommandError({
        message:
          "Your Launchpad Connect connection changed. Reopen this thread before checking it.",
      });
    const [environmentId, threadId] = decodeKey(key),
      route = registry.get(routeAtom(key)),
      atom = locationStateAtom(threadId),
      previous = registry.get(atom),
      sameScope = previous?.session === session && previous.relayUrl === relayUrl,
      request = beginPortableThreadPlacementRead(registry, session, relay.relayUrl);
    const queuedMove = (placement?: RelayPortableThreadPlacement | null) =>
      threadDetailAtom
        ? inFlightMove(
            registry.get(threadDetailAtom(environmentId, threadId))?.promptQueue,
            placement,
          )
        : false;
    const started = {
      session,
      relayUrl,
      request,
      generation: Math.max(sameScope ? previous.generation : 0, route?.generation ?? 0),
      recoveryRequested: explicit || (sameScope && previous.recoveryRequested),
      trackingMove:
        queuedMove(sameScope ? previous.placement : null) || (sameScope && previous.trackingMove),
      placement: sameScope ? previous.placement : null,
      error: null,
      isPending: true,
    };
    if (explicit) registry.set(atom, started);
    const isCurrent = () => {
      const currentRoute = registry.get(routeAtom(key));
      const configured = readManagedRelaySnapshotState(registry.get(configuredRelayAtom));
      return (
        registry.get(managedRelaySessionAtom) === session &&
        !configured.isPending &&
        configured.data === relayUrl &&
        currentRoute?.generation === route?.generation &&
        normalizeSecureRelayUrl(currentRoute?.relayUrl ?? relayUrl) ===
          normalizeSecureRelayUrl(route?.relayUrl ?? relayUrl) &&
        (registry.get(atom)?.request ?? 0) <= request &&
        isPortableThreadPlacementReadCurrent(registry, session, relayUrl, threadId, request)
      );
    };
    const placement = yield* Effect.gen(function* () {
      const { clerkToken } = yield* authorize(registry, key, expectedAccount, recoveryRelay);
      return yield* relay
        .getPortableThreadPlacement({ clerkToken, threadId })
        .pipe(invalidateMissingThreadDownloads(registry, session, threadId));
    }).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          if (!isCurrent()) return;
          if (
            isRelayRequestFailure(error) &&
            (isPlacementAccessDenied(error.cause) ||
              (HttpClientError.isHttpClientError(error.cause) &&
                [401, 403, 404].includes(error.cause.response?.status ?? 0)))
          )
            forgetPortableThreadPlacement(registry, session, relayUrl, threadId, request);
          registry.update(atom, (current) => ({
            ...started,
            generation: sameScope
              ? (current?.generation ?? started.generation)
              : started.generation,
            placement: null,
            trackingMove: false,
            error: readManagedRelaySnapshotState(AsyncResult.fail(error)).error,
            isPending: false,
          }));
        }),
      ),
    );
    if (!isCurrent()) {
      if (
        registry.get(atom)?.request === request &&
        registry.get(managedRelaySessionAtom) === session
      )
        registry.update(
          atom,
          (current) =>
            current && {
              ...current,
              placement: null,
              error: "This thread’s location changed while checking it. Check again.",
              isPending: false,
            },
        );
      return yield* new OrchestrationDispatchCommandError({
        message: "Your account or this thread’s location changed while checking it. Check again.",
      });
    }
    const latest = registry.get(atom);
    if (
      placement.threadId !== threadId ||
      placement.generation < Math.max(started.generation, sameScope ? (latest?.generation ?? 0) : 0)
    ) {
      if (explicit) registry.set(atom, { ...started, isPending: false });
      return yield* new OrchestrationDispatchCommandError({
        message: "This thread’s location changed while checking it. Check again.",
      });
    }
    if (
      !rememberPortableThreadPlacement(registry, session, relayUrl, placement, undefined, request)
    )
      return yield* new OrchestrationDispatchCommandError({
        message: "This thread’s location changed while checking it. Check again.",
      });
    registry.set(atom, {
      ...started,
      placement,
      generation: placement.generation,
      trackingMove:
        started.trackingMove && (queuedMove(placement) || placementOperationPending(placement)),
      isPending: false,
    });
    return placement;
  });
  const checkLocation = createRuntimeCommand(runtime, {
    label: "check thread location",
    execute: Effect.fnUntraced(function* (
      input: {
        environmentId: EnvironmentId;
        threadId: ThreadId;
        accountId: string;
        relayUrl: string;
      },
      registry,
    ) {
      return yield* readLocation(
        registry,
        keyFor(input.environmentId, input.threadId),
        input.accountId,
        input.relayUrl,
        true,
      );
    }),
  });
  const bootstrapKey = Schema.fromJsonString(
    Schema.Tuple([EnvironmentId, ThreadId, Schema.Number]),
  );
  const encodeBootstrapKey = Schema.encodeSync(bootstrapKey),
    decodeBootstrapKey = Schema.decodeSync(bootstrapKey);
  // Keep failures for this identity too: normal status polling must not retry account discovery.
  const bootstrapAtom = Atom.family((key: string) => {
    const [environmentId, threadId, generation] = decodeBootstrapKey(key);
    return runtime
      .atom((get) =>
        Effect.gen(function* () {
          const session = get(managedRelaySessionAtom);
          if (!session) return;
          const registry = yield* AtomRegistry.AtomRegistry;
          yield* verifyPortableThreadClientRoute(registry, {
            environmentId,
            threadId,
            generation,
            session,
          });
        }),
      )
      .pipe(Atom.keepAlive);
  });
  const queryAtom = Atom.family((key: string) =>
    runtime
      .atom((get) =>
        Effect.gen(function* () {
          const session = get(managedRelaySessionAtom),
            route = get(routeAtom(key)),
            deletion = get(deletionAtom(key));
          if (!session || !route) return null;
          const registry = yield* AtomRegistry.AtomRegistry;
          const [environmentId, threadId] = decodeKey(key);
          const configuredRelay = yield* ManagedRelayTenancyClient;
          const verified = get(portableThreadClientRouteAtom(environmentId, threadId));
          if (
            (verified?.generation !== route.generation ||
              normalizeSecureRelayUrl(verified.relayUrl) !==
                normalizeSecureRelayUrl(configuredRelay.relayUrl)) &&
            normalizeSecureRelayUrl(route.relayUrl) !==
              normalizeSecureRelayUrl(configuredRelay.relayUrl)
          )
            yield* get.result(
              bootstrapAtom(encodeBootstrapKey([environmentId, threadId, route.generation])),
              { suspendOnWaiting: true },
            );
          const { relay, clerkToken } = yield* authorize(registry, key);
          if (deletion?.accountId === session.accountId) {
            const receipt = yield* relay.getThreadDeletion({ clerkToken, threadId });
            if (registry.get(managedRelaySessionAtom) !== session) return null;
            if (receipt.threadId === threadId)
              invalidateThreadDownloads(registry, session, threadId);
            return { status: null, candidates: [], deletion: receipt };
          }
          const status = yield* relay
            .getThreadVmStatus({ clerkToken, threadId })
            .pipe(invalidateMissingThreadDownloads(registry, session, threadId));
          const candidates =
            status.replacement?.phase === "awaiting_choice"
              ? yield* relay.getThreadVmReplacementCandidates({
                  clerkToken,
                  requestId: status.replacement.requestId,
                })
              : [];
          if (registry.get(managedRelaySessionAtom) !== session) return null;
          return { status, candidates, deletion: null };
        }),
      )
      .pipe(Atom.withRefresh(15_000), Atom.setIdleTTL(0)),
  );
  const pendingAuthBinding = (registry: AtomRegistry.AtomRegistry, key: string) =>
    readManagedRelaySnapshotState(registry.get(queryAtom(key))).data?.status?.pendingProviderAuth ??
    null;
  const sameAuthBinding = (
    a: RelayThreadVmProviderAuthBinding,
    b: RelayThreadVmProviderAuthBinding,
  ) =>
    a.operationId === b.operationId &&
    a.allocationId === b.allocationId &&
    a.environmentId === b.environmentId &&
    a.generation === b.generation &&
    a.instanceId === b.instanceId;
  const providerAuthBindingAtom = Atom.family((key: string) =>
    Atom.make(
      (get) =>
        readManagedRelaySnapshotState(get(queryAtom(key))).data?.status?.pendingProviderAuth ??
        null,
    ).pipe(
      Atom.withEquality<RelayThreadVmProviderAuthBinding | null>(
        (a, b) => a === b || (a !== null && b !== null && sameAuthBinding(a, b)),
      ),
      Atom.setIdleTTL(0),
    ),
  );
  type AccountSelection = {
    phase: "idle" | "saving" | "confirmed" | "unknown" | "rejected";
    requested: RelayThreadVmCodexAuthSelection | null;
    error: string | null;
  };
  type AccountSelectionState = AccountSelection & {
    session: ManagedRelaySession;
    relayUrl: string;
    binding: RelayThreadVmProviderAuthBinding;
    revision: number;
    source: RelayThreadVmCodexAuthSource | null;
    connection: RelayCodexVmConnection | null;
    sourceReadError: string | null;
  };
  const idleSelection: AccountSelection = { phase: "idle", requested: null, error: null };
  const selectionStateAtom = Atom.family((_key: string) =>
    Atom.make<AccountSelectionState | null>(null).pipe(Atom.keepAlive),
  );
  const selectionAtom = Atom.family((key: string) =>
    Atom.make((get) => {
      const state = get(selectionStateAtom(key)),
        binding = get(providerAuthBindingAtom(key)),
        configured = readManagedRelaySnapshotState(get(configuredRelayAtom));
      return state &&
        state.session === get(managedRelaySessionAtom) &&
        !configured.isPending &&
        !configured.error &&
        state.relayUrl === configured.data &&
        state.relayUrl === normalizeSecureRelayUrl(get(routeAtom(key))?.relayUrl ?? "") &&
        binding &&
        sameAuthBinding(state.binding, binding)
        ? state
        : null;
    }),
  );
  const sameSource = (
    source: RelayThreadVmCodexAuthSource | null | undefined,
    requested: RelayThreadVmCodexAuthSelection | null | undefined,
  ) =>
    source != null &&
    requested != null &&
    source.mode === requested.mode &&
    (source.mode === "personal" ||
      (requested.mode === "organization" && source.connectionId === requested.connectionId));
  const confirmSelection = (
    registry: AtomRegistry.AtomRegistry,
    key: string,
    state: AccountSelectionState,
    source: RelayThreadVmCodexAuthSource,
  ) => {
    if (registry.get(selectionAtom(key)) !== state) return;
    // A second barrier also rejects reads that began while the PUT was in flight.
    registry.set(selectionStateAtom(key), {
      ...state,
      phase: "confirmed",
      requested:
        source.mode === "personal"
          ? { mode: "personal" }
          : { mode: "organization", connectionId: source.connectionId },
      source,
      connection: source.mode === "organization" ? source.connection : state.connection,
      revision: state.revision + 1,
      error: null,
      sourceReadError: null,
    });
  };
  type AuthTransition = {
    session: ManagedRelaySession | null;
    route: ThreadRelayRouting | null;
    binding: RelayThreadVmProviderAuthBinding | null;
    receipt: ReturnType<typeof threadVmWorkerAuthProgress>;
    authReady: boolean;
    canManageProviderAuth: boolean;
    key: string;
    valid: boolean;
  };
  const providerAuthTransitionAtom = Atom.family((key: string) =>
    Atom.make((get): AuthTransition => {
      const session = get(managedRelaySessionAtom),
        route = get(routeAtom(key)),
        binding = get(providerAuthBindingAtom(key)),
        proofs = get(portableThreadPlacementsAtom),
        [, threadId] = decodeKey(key);
      const placement =
        proofs?.session === session &&
        proofs.relayUrl === normalizeSecureRelayUrl(route?.relayUrl ?? "")
          ? proofs.placements.get(threadId)
          : undefined;
      const status = readManagedRelaySnapshotState(get.once(queryAtom(key))).data?.status;
      const previous = Option.getOrUndefined(get.self<AuthTransition>());
      const same =
        previous?.session === session &&
        previous.route === route &&
        (previous.binding === binding ||
          (!!previous.binding && !!binding && sameAuthBinding(previous.binding, binding)));
      // Library rows omit detailed receipts. They must not undo a newer exact placement read.
      const receipt =
        placement?.moveProgress !== undefined
          ? threadVmWorkerAuthProgress(placement, status)
          : placement && placement.operationId === binding?.operationId && same
            ? threadVmWorkerAuthProgress(
                { ...placement, moveProgress: previous.receipt ? [previous.receipt] : [] },
                status,
              )
            : undefined;
      // Restore/reset status can advance while a disconnected source keeps its old placement cached.
      const valid =
        !placement ||
        !binding ||
        placement.operationId === binding.operationId ||
        (placement.operationId === null &&
          placement.generation < binding.generation &&
          binding.generation === status?.generation &&
          (status.reset?.operationId === binding.operationId ||
            status.restore?.operationId === binding.operationId));
      const authReady = valid && threadVmProviderAuthReady(status, receipt?.waitingForAuth);
      const canManageProviderAuth = authReady && receipt?.waitingForAuth !== "verification";
      return {
        session,
        route,
        binding,
        receipt,
        authReady,
        canManageProviderAuth,
        valid,
        key:
          JSON.stringify(binding) +
          JSON.stringify([
            valid,
            authReady,
            receipt?.waitingForAuth === undefined
              ? null
              : [receipt.attempt, receipt.waitingForAuth],
          ]),
      };
    }).pipe(
      Atom.withEquality<AuthTransition>(
        (a, b) => a.session === b.session && a.route === b.route && a.key === b.key,
      ),
      Atom.setIdleTTL(0),
    ),
  );
  class AuthReadError extends Data.TaggedError("ThreadVmAuthReadError")<{
    message: string;
    cause: unknown;
    transition: AuthTransition;
    selectionRevision: number;
  }> {}
  const currentAuthReadError = (
    result: AsyncResult.AsyncResult<unknown, unknown>,
    transition: AuthTransition,
    selectionRevision: number,
  ) => {
    if (result._tag !== "Failure") return null;
    const error = Cause.squash(result.cause);
    return error instanceof AuthReadError &&
      error.transition.session === transition.session &&
      error.transition.route === transition.route &&
      error.transition.key === transition.key &&
      error.selectionRevision === selectionRevision
      ? error.message
      : null;
  };
  const validateAuthBinding = (
    binding: RelayThreadVmProviderAuthBinding,
    reply: RelayThreadVmProviderAuth | null,
  ) => {
    if (reply && (!sameAuthBinding(binding, reply) || reply.auth.instanceId !== binding.instanceId))
      return Effect.fail(
        new OrchestrationDispatchCommandError({
          message: "The VM sign-in belongs to a different preparation. Refresh this thread.",
        }),
      );
    return Effect.succeed(reply);
  };
  const providerAuthQueryAtom = Atom.family((key: string) =>
    runtime
      .atom((get) => {
        const transition = get(providerAuthTransitionAtom(key)),
          selection = get(selectionAtom(key)),
          selectionRevision = selection?.revision ?? 0;
        return Effect.gen(function* () {
          const { session, route, binding } = transition;
          if (
            !session ||
            !route ||
            !binding ||
            !transition.authReady ||
            selection?.phase === "saving" ||
            selection?.phase === "unknown"
          )
            return null;
          const registry = yield* AtomRegistry.AtomRegistry;
          const { relay, clerkToken } = yield* authorize(registry, key);
          if (registry.get(providerAuthTransitionAtom(key)).key !== transition.key) return null;
          const [, threadId] = decodeKey(key);
          const reply = yield* relay
            .getThreadVmProviderAuth({ clerkToken, threadId })
            .pipe(Effect.catchIf(requiresVmAccountSelection, () => Effect.succeed(null)));
          const current = pendingAuthBinding(registry, key);
          if (
            registry.get(managedRelaySessionAtom) !== session ||
            registry.get(providerAuthTransitionAtom(key)).key !== transition.key ||
            (registry.get(selectionAtom(key))?.revision ?? 0) !== selectionRevision ||
            !current ||
            !sameAuthBinding(binding, current)
          )
            return null;
          yield* validateAuthBinding(binding, reply);
          // AsyncResult retains the previous value during refresh; never show its code to a new account.
          return reply
            ? {
                ...reply,
                accountId: session.accountId,
                route,
                transition: transition.key,
                selectionRevision,
              }
            : null;
        }).pipe(
          Effect.mapError(
            (cause): Error =>
              new AuthReadError({ message: cause.message, cause, transition, selectionRevision }),
          ),
        );
      })
      .pipe(Atom.setIdleTTL(0)),
  );
  const providerAuthRefreshingAtom = Atom.family((key: string) =>
    providerAuthQueryAtom(key).pipe(Atom.withRefresh(2_000), Atom.setIdleTTL(0)),
  );
  const providerAuthPollAtom = Atom.family((key: string) =>
    Atom.make((get) => {
      const query = providerAuthQueryAtom(key),
        result = get(query);
      const value = readManagedRelaySnapshotState(result).data;
      if (
        !result.waiting &&
        value &&
        value.requirement === "sign_in_required" &&
        ["starting", "waiting", "verifying"].includes(value.auth.phase)
      ) {
        return get(providerAuthRefreshingAtom(key));
      }
      return result;
    }).pipe(Atom.setIdleTTL(0)),
  );
  // Mounted only by account controls. Older relays must not break ordinary VM reads.
  const providerAuthSourceQueryAtom = Atom.family((key: string) =>
    runtime
      .atom((get) => {
        const transition = get(providerAuthTransitionAtom(key)),
          selection = get(selectionAtom(key)),
          selectionRevision = selection?.revision ?? 0;
        return Effect.gen(function* () {
          const { session, route, binding } = transition;
          if (!session || !route || !transition.valid || (binding && !transition.authReady))
            return null;
          const registry = yield* AtomRegistry.AtomRegistry;
          const { relay, clerkToken } = yield* authorize(registry, key);
          if (registry.get(providerAuthTransitionAtom(key)).key !== transition.key) return null;
          const [, threadId] = decodeKey(key);
          const source = yield* relay
            .getThreadVmProviderAuthSource({ clerkToken, threadId })
            .pipe(Effect.result);
          const connection = binding
            ? yield* relay.getCodexVmConnection({ clerkToken }).pipe(Effect.result)
            : null;
          const current = pendingAuthBinding(registry, key);
          if (
            registry.get(managedRelaySessionAtom) !== session ||
            registry.get(providerAuthTransitionAtom(key)).key !== transition.key ||
            (registry.get(selectionAtom(key))?.revision ?? 0) !== selectionRevision ||
            (binding === null
              ? current !== null
              : current === null || !sameAuthBinding(binding, current))
          )
            return null;
          if (selection?.phase === "unknown") {
            if (source._tag === "Success" && sameSource(source.success, selection.requested))
              confirmSelection(registry, key, selection, source.success!);
          } else if (selection?.phase === "confirmed" || selection?.phase === "rejected") {
            if (source._tag === "Success" && source.success) {
              const sourceChanged = !sameSource(source.success, selection.source);
              if (sourceChanged && selection.phase === "confirmed")
                confirmSelection(registry, key, selection, source.success);
              else {
                const nextConnection = connection?._tag === "Success" ? connection.success : null;
                const sourceReadError =
                  connection?._tag === "Failure" ? connection.failure.message : null;
                if (
                  !sameAccountMetadata(selection, {
                    source: source.success,
                    connection: nextConnection,
                    sourceReadError,
                  })
                )
                  registry.set(selectionStateAtom(key), {
                    ...selection,
                    source: source.success,
                    connection: nextConnection,
                    sourceReadError,
                    revision: selection.revision + (sourceChanged ? 1 : 0),
                  });
              }
            } else if (
              (source._tag === "Success" && source.success === null) ||
              (source._tag === "Failure" && requiresVmAccountSelection(source.failure))
            ) {
              if (
                selection.phase === "confirmed" ||
                !sameAccountMetadata(selection, {
                  source: null,
                  connection: null,
                  sourceReadError: null,
                })
              )
                registry.set(selectionStateAtom(key), {
                  ...selection,
                  ...(selection.phase === "confirmed" ? idleSelection : {}),
                  source: null,
                  connection: null,
                  sourceReadError: null,
                  revision:
                    selection.revision +
                    (selection.phase === "confirmed" || selection.source !== null ? 1 : 0),
                });
            } else if (
              source._tag === "Failure" &&
              selection.sourceReadError !== source.failure.message
            ) {
              registry.set(selectionStateAtom(key), {
                ...selection,
                connection: null,
                sourceReadError: source.failure.message,
              });
            }
          }
          const accountSelectionRequired =
            binding !== null &&
            source._tag === "Failure" &&
            requiresVmAccountSelection(source.failure);
          return {
            session,
            route,
            binding,
            transition: transition.key,
            selectionRevision,
            source:
              source._tag === "Success"
                ? source.success
                : (selection?.phase === "confirmed" || selection?.phase === "rejected") &&
                    !accountSelectionRequired &&
                    !unsupportedAuthSource(source.failure)
                  ? selection.source
                  : null,
            connection: connection?._tag === "Success" ? connection.success : null,
            accountSelectionRequired,
            unsupported: source._tag === "Failure" && unsupportedAuthSource(source.failure),
            error:
              source._tag === "Failure" && !accountSelectionRequired
                ? unsupportedAuthSource(source.failure)
                  ? "This Launchpad Connect version does not support VM account selection. Update it to use organization Codex; personal sign-in remains available."
                  : source.failure.message
                : connection?._tag === "Failure"
                  ? connection.failure.message
                  : null,
          };
        }).pipe(
          Effect.mapError(
            (cause): Error =>
              new AuthReadError({ message: cause.message, cause, transition, selectionRevision }),
          ),
        );
      })
      .pipe(Atom.setIdleTTL(0)),
  );
  const providerAuthSourceViewAtom = Atom.family((key: string) =>
    Atom.make((get) => {
      const result = get(providerAuthSourceQueryAtom(key)),
        state = readManagedRelaySnapshotState(result),
        value = state.data,
        binding = get(providerAuthBindingAtom(key)),
        transition = get(providerAuthTransitionAtom(key)),
        selection = get(selectionAtom(key)),
        selectionRevision = selection?.revision ?? 0;
      const current =
        value?.session === get(managedRelaySessionAtom) &&
        value.transition === transition.key &&
        value.selectionRevision === selectionRevision &&
        value.route === get(routeAtom(key)) &&
        (value.binding === null
          ? binding === null
          : binding !== null && sameAuthBinding(value.binding, binding))
          ? value
          : null;
      const retained =
        selection && selection.phase !== "idle"
          ? {
              session: selection.session,
              route: get(routeAtom(key)),
              binding: selection.binding,
              transition: transition.key,
              selectionRevision,
              source: selection.source,
              connection: selection.connection,
              accountSelectionRequired: selection.source === null,
              unsupported: false,
              error: selection.sourceReadError,
            }
          : null;
      return {
        ...state,
        selection: selection
          ? {
              phase: selection.phase,
              requested: selection.requested,
              error: selection.error,
            }
          : idleSelection,
        error: currentAuthReadError(result, transition, selectionRevision),
        data:
          selection?.phase === "saving" || selection?.phase === "unknown"
            ? retained
            : (current ?? retained),
      };
    }).pipe(Atom.setIdleTTL(0)),
  );
  const locationQueryAtom = Atom.family((key: string) =>
    runtime
      .atom((get) =>
        Effect.gen(function* () {
          const session = get(managedRelaySessionAtom),
            route = get(routeAtom(key));
          if (!session || !route) return null;
          const [environmentId, threadId] = decodeKey(key);
          const queue = threadDetailAtom
            ? get(threadDetailAtom(environmentId, threadId))?.promptQueue
            : undefined;
          const registry = yield* AtomRegistry.AtomRegistry;
          // Read without subscribing: this query publishes the same recovery state.
          const recovery = registry.get(scopedLocationAtom(key));
          if (
            route.phase === "active" &&
            !inFlightMove(queue, recovery?.placement) &&
            !recovery?.trackingMove &&
            !registry.get(knownActiveMovePlacementAtom(threadId))
          )
            return null;
          const placement = yield* readLocation(registry, key);
          return { session, placement };
        }),
      )
      .pipe(Atom.setIdleTTL(0)),
  );
  const movingLocationQueryAtom = Atom.family((key: string) =>
    locationQueryAtom(key).pipe(Atom.withRefresh(2_000), Atom.setIdleTTL(0)),
  );
  // A fresh pairing may have no snapshot of the retired source. Only unavailable
  // routes opt into this single read; the configured relay authorizes the thread.
  const unavailableLocationQueryAtom = Atom.family((key: string) =>
    runtime
      .atom((get) =>
        Effect.gen(function* () {
          const session = get(managedRelaySessionAtom);
          if (!session) return null;
          const registry = yield* AtomRegistry.AtomRegistry;
          const configuredRelay = yield* ManagedRelayTenancyClient;
          const placement = yield* readLocation(
            registry,
            key,
            session.accountId,
            configuredRelay.relayUrl,
          );
          return { session, placement };
        }),
      )
      .pipe(Atom.setIdleTTL(0)),
  );
  const unavailableMovingLocationQueryAtom = Atom.family((key: string) =>
    unavailableLocationQueryAtom(key).pipe(Atom.withRefresh(2_000), Atom.setIdleTTL(0)),
  );
  const unavailableLocationViewAtom = Atom.family((key: string) =>
    Atom.make((get) => {
      const session = get(managedRelaySessionAtom);
      if (!session) return null;
      const [environmentId, threadId] = decodeKey(key);
      const queue = threadDetailAtom
        ? get(threadDetailAtom(environmentId, threadId))?.promptQueue
        : undefined;
      const knownMove = get(knownActiveMovePlacementAtom(threadId));
      const initial = readManagedRelaySnapshotState(get(unavailableLocationQueryAtom(key))),
        query = knownMove
          ? readManagedRelaySnapshotState(get(unavailableMovingLocationQueryAtom(key)))
          : initial,
        recovery = get(scopedLocationAtom(key)),
        state = recovery ?? query,
        value = recovery
          ? recovery.placement
          : query.data?.session === session
            ? query.data.placement
            : null;
      return {
        accountId: session.accountId,
        placement: !state.error && !state.isPending ? value : null,
        recoveryRequested: recovery?.recoveryRequested ?? false,
        error: state.error,
        moveFailureDetail:
          !state.error && !state.isPending ? moveFailureDetail(value, queue) : null,
        isPending: state.isPending,
        movePending: placementOperationPending(value ?? knownMove),
        destination:
          !state.error &&
          !state.isPending &&
          value?.threadId === threadId &&
          !placementOperationPending(value)
            ? {
                environmentId: EnvironmentId.make(value.environmentId),
                threadId,
                generation: value.generation,
              }
            : null,
      };
    }).pipe(Atom.setIdleTTL(0)),
  );
  // The retired source can disconnect before publishing its final snapshot.
  // Follow relay ownership instead of waiting for another source socket event.
  const locationViewAtom = Atom.family((key: string) =>
    Atom.make((get) => {
      const session = get(managedRelaySessionAtom),
        route = get(routeAtom(key));
      if (!session) return null;
      const [environmentId, threadId] = decodeKey(key);
      const queue = threadDetailAtom
        ? get(threadDetailAtom(environmentId, threadId))?.promptQueue
        : undefined;
      const recovery = get(scopedLocationAtom(key));
      const knownMove = get(knownActiveMovePlacementAtom(threadId));
      // Keep the base query mounted even when a newer check supplies the placement;
      // publishing completion must not dispose its in-progress read.
      const initial = route ? readManagedRelaySnapshotState(get(locationQueryAtom(key))) : null;
      // A superseded query may fail while a newer check still confirms a live move.
      const current = recovery
        ? recovery.placement
        : initial?.data?.session === session
          ? initial.data.placement
          : knownMove;
      const queuedMove = inFlightMove(queue, current);
      const autoLookup =
        knownMove !== null ||
        (!!route && (route.phase !== "active" || queuedMove || recovery?.trackingMove === true));
      const query =
        knownMove ||
        (autoLookup &&
          current &&
          !(recovery ? recovery.error : initial?.error) &&
          (placementOperationPending(current) ||
            (queuedMove &&
              current.environmentId === environmentId &&
              current.generation === route?.generation)))
          ? readManagedRelaySnapshotState(
              get(route ? movingLocationQueryAtom(key) : unavailableMovingLocationQueryAtom(key)),
            )
          : initial;
      if (!autoLookup && !recovery?.recoveryRequested && !recovery?.error) return null;
      const state = recovery ?? query,
        value = recovery
          ? recovery.placement
          : query?.data?.session === session
            ? query.data.placement
            : null,
        error = state?.error ?? null,
        isPending = state?.isPending ?? false;
      if (
        !isPending &&
        !error &&
        value?.environmentId === environmentId &&
        value.generation === route?.generation &&
        !placementOperationPending(value) &&
        route?.phase === "active" &&
        !inFlightMove(queue, value)
      )
        return null;
      return {
        accountId: session.accountId,
        placement: !error && !isPending ? value : null,
        recoveryRequested: recovery?.recoveryRequested ?? false,
        error,
        moveFailureDetail: !error && !isPending ? moveFailureDetail(value, queue) : null,
        isPending,
        movePending: placementOperationPending(value ?? knownMove),
        destination:
          !error &&
          !isPending &&
          value?.threadId === threadId &&
          !placementOperationPending(value) &&
          value.generation > (route?.generation ?? 0) &&
          value.environmentId !== environmentId
            ? {
                environmentId: EnvironmentId.make(value.environmentId),
                threadId,
                generation: value.generation,
              }
            : null,
      };
    }).pipe(Atom.setIdleTTL(0)),
  );
  const viewAtom = Atom.family((key: string) =>
    Atom.make((get) => {
      const session = get(managedRelaySessionAtom),
        route = get(routeAtom(key));
      if (!session || !route) return null;
      const [environmentId, threadId] = decodeKey(key);
      const state = readManagedRelaySnapshotState(get(queryAtom(key)));
      const authResult = state.data?.status?.pendingProviderAuth
        ? get(providerAuthPollAtom(key))
        : null;
      const providerAuth = authResult ? readManagedRelaySnapshotState(authResult) : null;
      const authValue = providerAuth?.data;
      const binding = state.data?.status?.pendingProviderAuth;
      const transition = get(providerAuthTransitionAtom(key)),
        selection = get(selectionAtom(key)),
        selectionRevision = selection?.revision ?? 0;
      return {
        ...state,
        workerAuth: transition.receipt?.waitingForAuth,
        authTransitionKey: binding && transition.valid ? transition.key : null,
        providerAuth:
          transition.authReady &&
          authValue &&
          binding &&
          authValue.accountId === session.accountId &&
          authValue.route === route &&
          authValue.transition === transition.key &&
          authValue.selectionRevision === selectionRevision &&
          selection?.phase !== "saving" &&
          selection?.phase !== "unknown" &&
          sameAuthBinding(binding, authValue)
            ? authValue
            : null,
        providerAuthError: authResult
          ? currentAuthReadError(authResult, transition, selectionRevision)
          : null,
        providerAuthPending: providerAuth?.isPending ?? false,
        accountId: session.accountId,
        queuePaused: threadDetailAtom
          ? get(threadDetailAtom(environmentId, threadId))?.promptQueue?.enabled === false
          : false,
      };
    }).pipe(Atom.setIdleTTL(0)),
  );
  type DialogState = {
    session: ManagedRelaySession | null;
    relayUrl: string | null;
    evidence: ThreadVmProviderAuthDialogEvidence | null;
    view: ThreadVmProviderAuthDialogView;
  };
  // Only the open dialog mounts this read. Retain safe identity across the worker's
  // verification handoff without retaining a device code or loosening auth fences.
  const providerAuthDialogStateAtom = Atom.family((key: string) =>
    Atom.make((get): DialogState => {
      const session = get(managedRelaySessionAtom),
        route = get(routeAtom(key)),
        configured = readManagedRelaySnapshotState(get(configuredRelayAtom)),
        relayUrl = normalizeSecureRelayUrl(route?.relayUrl ?? ""),
        transition = get(providerAuthTransitionAtom(key)),
        state = get(viewAtom(key)),
        selection = get(selectionAtom(key)),
        sourceView = get(providerAuthSourceViewAtom(key)),
        sourceResult = get(providerAuthSourceQueryAtom(key)),
        sourceData = readManagedRelaySnapshotState(sourceResult).data,
        status = readManagedRelaySnapshotState(get(queryAtom(key))).data?.status,
        previous = Option.getOrUndefined(get.self<DialogState>());
      const scoped =
        session !== null &&
        relayUrl !== null &&
        !configured.isPending &&
        !configured.error &&
        configured.data === relayUrl;
      const retained =
        scoped && previous?.session === session && previous.relayUrl === relayUrl
          ? previous.evidence
          : null;
      const binding = scoped ? (status?.pendingProviderAuth ?? null) : null;
      const revision =
        selection?.revision ?? (binding === null ? retained?.selectionRevision : 0) ?? 0;
      const currentSource =
        sourceData?.session === session &&
        sourceData.route === route &&
        sourceData.transition === transition.key &&
        sourceData.selectionRevision === (selection?.revision ?? 0) &&
        (sourceData.binding === null
          ? binding === null
          : binding !== null && sameAuthBinding(sourceData.binding, binding))
          ? sourceData
          : null;
      const [, threadId] = decodeKey(key),
        proofs = get(portableThreadPlacementsAtom),
        placement =
          proofs?.session === session && proofs.relayUrl === relayUrl
            ? proofs.placements.get(threadId)
            : undefined;
      const completed =
        scoped &&
        retained !== null &&
        binding === null &&
        !status?.pendingProviderAuth &&
        placement?.operationId === null &&
        placement.environmentId === retained.binding.environmentId &&
        placement.generation === retained.binding.generation &&
        status?.generation === retained.binding.generation &&
        status.allocation?.allocationId === retained.binding.allocationId &&
        status.allocation.state === "running" &&
        status.setupPhase === "ready";
      const auth =
        binding &&
        state?.providerAuth &&
        state.authTransitionKey === transition.key &&
        sameAuthBinding(binding, state.providerAuth)
          ? state.providerAuth
          : null;
      const result = deriveThreadVmProviderAuthDialog(
        {
          binding,
          bindingCurrent: transition.valid || completed,
          source: currentSource ? currentSource.source : (selection?.source ?? null),
          sourceKnown: currentSource !== null || selection?.source != null,
          connection:
            currentSource?.binding === null && currentSource.source?.mode === "organization"
              ? currentSource.source.connection
              : currentSource
                ? currentSource.connection
                : (selection?.connection ?? null),
          connectionKnown: currentSource !== null,
          auth: auth
            ? {
                requirement: auth.requirement,
                source: auth.authSource ?? null,
                message: auth.auth.message,
              }
            : null,
          selectionPhase: selection?.phase ?? "idle",
          selectionRevision: revision,
          accountSelectionRequired: currentSource?.accountSelectionRequired ?? false,
          attempt: transition.receipt?.attempt ?? null,
          canManage: scoped && binding !== null && transition.canManageProviderAuth,
          error:
            state?.error ??
            state?.providerAuthError ??
            sourceView.error ??
            currentSource?.error ??
            selection?.error ??
            null,
          completed,
        },
        retained,
      );
      return { session, relayUrl, ...result };
    }).pipe(Atom.setIdleTTL(0)),
  );
  const providerAuthDialogViewAtom = Atom.family((key: string) =>
    Atom.make((get) => get(providerAuthDialogStateAtom(key)).view).pipe(Atom.setIdleTTL(0)),
  );
  const action = createRuntimeCommand(runtime, {
    label: "thread VM action",
    concurrency: {
      mode: "serial",
      key: (input: {
        environmentId: EnvironmentId;
        threadId: ThreadId;
        action: ThreadVmControlAction;
        accountId?: string;
        relayUrl?: string;
        submission?: ThreadVmSubmissionGate;
      }) => keyFor(input.environmentId, input.threadId),
    },
    execute: Effect.fnUntraced(function* (input, registry) {
      const key = keyFor(input.environmentId, input.threadId),
        { relay, clerkToken, session } = yield* authorize(
          registry,
          key,
          input.accountId,
          input.accountId ? input.relayUrl : undefined,
        );
      const auth = { clerkToken, threadId: input.threadId };
      const value = input.action;
      const previouslyRead =
        value.type === "delete"
          ? null
          : readManagedRelaySnapshotState(registry.get(queryAtom(key))).data?.status;
      const fresh =
        value.type === "delete"
          ? null
          : yield* relay
              .getThreadVmStatus(auth)
              .pipe(invalidateMissingThreadDownloads(registry, session, input.threadId));
      if (fresh && fresh.threadId !== input.threadId) return yield* unconfirmedVmRequest();
      if (
        fresh &&
        previouslyRead &&
        fresh.generation !== previouslyRead.generation &&
        (value.type === "resume" || value.type === "cancel_setup")
      )
        return yield* new OrchestrationDispatchCommandError({
          message: "This thread’s VM changed. Check its current status before trying again.",
        });
      if (registry.get(managedRelaySessionAtom) !== session)
        return yield* new OrchestrationDispatchCommandError({
          message: "Your account changed. Check this thread again.",
        });
      const result = yield* Effect.gen(function* () {
        if (
          fresh &&
          (value.type === "restore" || value.type === "restore_backup" || value.type === "reset")
        ) {
          if (
            input.submission?.retry ||
            (!input.submission && fresh.generation > value.payload.expectedGeneration)
          ) {
            const resolved = yield* reconcileVmAction(
              relay,
              auth,
              value,
              !!input.submission?.retry,
            );
            if (resolved) return resolved;
          }
          if (fresh.generation !== value.payload.expectedGeneration)
            return yield* new OrchestrationDispatchCommandError({
              message: "This thread’s VM changed. Check its current status before trying again.",
            });
        }
        const unavailable = fresh ? threadVmActionUnavailableReason(value, fresh) : null;
        if (unavailable)
          return yield* new OrchestrationDispatchCommandError({ message: unavailable });
        if (input.submission) {
          if (registry.get(managedRelaySessionAtom) !== session)
            return yield* new OrchestrationDispatchCommandError({
              message: "Your account changed. Check this thread again.",
            });
          const begin = yield* Effect.tryPromise({
            try: input.submission.prepare,
            catch: () =>
              new OrchestrationDispatchCommandError({
                message:
                  "Could not save this VM request. Check this device’s storage and try again.",
              }),
          });
          if (registry.get(managedRelaySessionAtom) !== session || !begin())
            return yield* new OrchestrationDispatchCommandError({
              message: "Your account changed. Check this thread again.",
            });
        }
        switch (value.type) {
          case "resume":
            return yield* relay.resumeThreadVm(auth);
          case "cancel_setup":
            return yield* relay.cancelThreadVmSetup(auth);
          case "restore":
            return yield* relay.restoreThreadVm({ ...auth, payload: value.payload });
          case "restore_backup":
            return yield* relay.restoreThreadVmBackup({ ...auth, payload: value.payload });
          case "cancel_backup_recovery":
            return yield* relay.cancelThreadVmBackupRecovery({ ...auth, payload: value.payload });
          case "reset":
            return yield* relay.resetThreadVm({ ...auth, payload: value.payload });
          case "cancel_restore":
            return yield* relay.cancelThreadVmRestore({ ...auth, operationId: value.operationId });
          case "cancel_reset":
            return yield* relay.cancelThreadVmReset({ ...auth, operationId: value.operationId });
          case "select_replacement":
            return yield* relay.selectThreadVmReplacement({
              clerkToken,
              requestId: value.requestId,
              victimAllocationId: value.victimAllocationId,
            });
          case "cancel_replacement":
            return yield* relay.cancelThreadVmReplacement({
              clerkToken,
              requestId: value.requestId,
            });
          case "delete": {
            const receipt = yield* relay.permanentlyDeleteThread({
              ...auth,
              payload: value.payload,
            });
            if (receipt.threadId === input.threadId)
              invalidateThreadDownloads(registry, session, input.threadId);
            if (registry.get(managedRelaySessionAtom) === session)
              registry.set(deletionAtom(key), {
                accountId: session.accountId,
                operationId: receipt.operationId,
              });
            return receipt;
          }
        }
      });
      if (registry.get(managedRelaySessionAtom) === session) registry.refresh(queryAtom(key));
      if (registry.get(managedRelaySessionAtom) !== session)
        return yield* new OrchestrationDispatchCommandError({
          message:
            "Your account changed. Check whether the request went through before trying again.",
        });
      return result;
    }),
  });
  const checkBackupRecovery = createRuntimeCommand(runtime, {
    label: "check VM backup recovery",
    execute: Effect.fnUntraced(function* (
      input: {
        environmentId: EnvironmentId;
        threadId: ThreadId;
        accountId: string;
        expectedGeneration: number;
        sourceAllocationId: string;
      },
      registry,
    ) {
      const key = keyFor(input.environmentId, input.threadId),
        { relay, clerkToken, session } = yield* authorize(registry, key, input.accountId);
      const candidate = yield* relay.getThreadVmBackupRecovery({
        clerkToken,
        threadId: input.threadId,
      });
      if (
        registry.get(managedRelaySessionAtom) !== session ||
        registry.get(routeAtom(key))?.generation !== input.expectedGeneration ||
        (candidate &&
          (candidate.threadId !== input.threadId ||
            candidate.generation !== input.expectedGeneration ||
            candidate.sourceAllocationId !== input.sourceAllocationId))
      )
        return yield* new OrchestrationDispatchCommandError({
          message: "Your account or VM changed. Check the backup again.",
        });
      return candidate;
    }),
  });
  const openPreview = createRuntimeCommand(runtime, {
    label: "open private VM preview",
    execute: Effect.fnUntraced(function* (
      input: { environmentId: EnvironmentId; threadId: ThreadId; port: number },
      registry,
    ) {
      const port = yield* decodePreviewPort(input.port),
        { relay, clerkToken, session } = yield* authorize(
          registry,
          keyFor(input.environmentId, input.threadId),
        );
      const link = yield* relay.openThreadVmPreview({ clerkToken, threadId: input.threadId, port });
      if (registry.get(managedRelaySessionAtom) !== session)
        return yield* new OrchestrationDispatchCommandError({
          message: "The signed-in account changed before the preview opened.",
        });
      return link;
    }),
  });
  const authSessions = new WeakMap<ManagedRelaySession, number>();
  let authSessionSequence = 0;
  const providerAuthScopeKey = (
    registry: AtomRegistry.AtomRegistry,
    input: {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      accountId: string;
      binding: RelayThreadVmProviderAuthBinding;
    },
  ) => {
    const key = keyFor(input.environmentId, input.threadId),
      session = registry.get(managedRelaySessionAtom),
      route = registry.get(routeAtom(key)),
      configured = readManagedRelaySnapshotState(registry.get(configuredRelayAtom));
    if (session && !authSessions.has(session)) authSessions.set(session, ++authSessionSequence);
    return JSON.stringify([
      key,
      session ? authSessions.get(session) : null,
      input.accountId,
      configured.data ?? normalizeSecureRelayUrl(route?.relayUrl ?? ""),
      normalizeSecureRelayUrl(route?.relayUrl ?? ""),
      input.binding.operationId,
      input.binding.allocationId,
      input.binding.environmentId,
      input.binding.generation,
      input.binding.instanceId,
    ]);
  };
  const providerAuthCommand = createRuntimeCommand(runtime, {
    label: "VM Codex sign-in",
    concurrency: {
      mode: "serial",
      key: (input: {
        scopeKey: string;
        environmentId: EnvironmentId;
        threadId: ThreadId;
        accountId: string;
        binding: RelayThreadVmProviderAuthBinding;
        action:
          | { type: "start" | "refresh" }
          | { type: "cancel"; flowId: string }
          | { type: "select_source"; source: RelayThreadVmCodexAuthSelection }
          | { type: "check_selection" | "retry_selection" };
      }) => input.scopeKey,
    },
    execute: Effect.fnUntraced(function* (input, registry) {
      const key = keyFor(input.environmentId, input.threadId),
        current = pendingAuthBinding(registry, key),
        transition = registry.get(providerAuthTransitionAtom(key));
      if (
        !current ||
        !sameAuthBinding(current, input.binding) ||
        input.scopeKey !== providerAuthScopeKey(registry, input)
      )
        return yield* new OrchestrationDispatchCommandError({
          message: "VM preparation changed. Refresh before signing in.",
        });
      const selectionAction =
        input.action.type === "select_source" ||
        input.action.type === "retry_selection" ||
        input.action.type === "check_selection";
      const previousSelection = registry.get(selectionAtom(key));
      if (selectionAction) {
        const session = registry.get(managedRelaySessionAtom),
          relayUrl = normalizeSecureRelayUrl(registry.get(routeAtom(key))?.relayUrl ?? ""),
          retry = input.action.type === "retry_selection",
          checking = input.action.type === "check_selection",
          requested =
            input.action.type === "select_source"
              ? input.action.source
              : (previousSelection?.requested ?? null);
        if (!session || session.accountId !== input.accountId || !relayUrl)
          return yield* new OrchestrationDispatchCommandError({
            message: "Your account changed. Check this thread again.",
          });
        if (
          !checking &&
          ((retry && previousSelection?.phase !== "unknown") ||
            (!retry && previousSelection?.phase === "unknown"))
        )
          return yield* new OrchestrationDispatchCommandError({
            message: "Check the unconfirmed account choice or retry that same choice first.",
          });
        if (checking && previousSelection?.phase !== "unknown") {
          registry.refresh(providerAuthSourceQueryAtom(key));
          yield* AtomRegistry.getResult(registry, providerAuthSourceQueryAtom(key), {
            suspendOnWaiting: true,
          }).pipe(Effect.result);
          return null;
        }
        const source = registry.get(providerAuthSourceViewAtom(key)).data;
        let selection: AccountSelectionState = {
          session,
          relayUrl,
          binding: current,
          revision: (registry.get(selectionStateAtom(key))?.revision ?? 0) + 1,
          phase: checking ? (previousSelection?.phase ?? "unknown") : "saving",
          requested,
          source: source ? source.source : (previousSelection?.source ?? null),
          connection: source ? source.connection : (previousSelection?.connection ?? null),
          sourceReadError: null,
          error: null,
        };
        registry.set(selectionStateAtom(key), selection);
        const isCurrent = () => registry.get(selectionAtom(key)) === selection;
        const feedback = (phase: "unknown" | "rejected", error: string) => {
          if (!isCurrent()) return;
          selection = { ...selection, phase, error, revision: selection.revision + 1 };
          registry.set(selectionStateAtom(key), selection);
        };
        const refresh = () => {
          registry.refresh(providerAuthQueryAtom(key));
          registry.refresh(queryAtom(key));
          registry.refresh(providerAuthSourceQueryAtom(key));
        };
        if (!checking && !transition.canManageProviderAuth) {
          const error = new OrchestrationDispatchCommandError({
            message: "VM preparation changed. Refresh before choosing an account.",
          });
          feedback(retry ? "unknown" : "rejected", error.message);
          return yield* error;
        }
        const authorized = yield* authorize(registry, key, input.accountId).pipe(Effect.result);
        if (authorized._tag === "Failure") {
          feedback(retry || checking ? "unknown" : "rejected", authorized.failure.message);
          return yield* authorized.failure;
        }
        if (!isCurrent() || registry.get(providerAuthTransitionAtom(key)).key !== transition.key) {
          const error = new OrchestrationDispatchCommandError({
            message: "VM preparation changed. Refresh before choosing an account.",
          });
          feedback(retry || checking ? "unknown" : "rejected", error.message);
          return yield* error;
        }
        const { relay, clerkToken } = authorized.success,
          auth = { clerkToken, threadId: input.threadId };
        if (checking || retry) {
          const read = yield* relay.getThreadVmProviderAuthSource(auth).pipe(Effect.result);
          if (!isCurrent()) return null;
          if (read._tag === "Success" && sameSource(read.success, requested)) {
            confirmSelection(registry, key, selection, read.success!);
            refresh();
            return null;
          }
          if (checking || read._tag === "Failure") {
            feedback("unknown", "Could not confirm the account choice. Check selection again.");
            refresh();
            return null;
          }
          if (
            registry.get(providerAuthTransitionAtom(key)).key !== transition.key ||
            !sameAuthBinding(pendingAuthBinding(registry, key) ?? input.binding, current)
          ) {
            feedback("unknown", "VM preparation changed. Check the account choice again.");
            refresh();
            return null;
          }
        }
        if (!requested) {
          feedback("rejected", "Choose a Codex account before saving.");
          return null;
        }
        const reply = yield* relay
          .selectThreadVmProviderAuthSource({
            ...auth,
            payload: {
              operationId: current.operationId,
              allocationId: current.allocationId,
              generation: current.generation,
              source: requested,
            },
          })
          .pipe(Effect.result);
        if (!isCurrent()) {
          // A successful write may be the last step before the worker removes its binding.
          if (reply._tag === "Success" && registry.get(managedRelaySessionAtom) === session)
            return null;
          return yield* new OrchestrationDispatchCommandError({
            message: "Your account or VM preparation changed. Refresh the thread.",
          });
        }
        if (reply._tag === "Success" && sameSource(reply.success, requested)) {
          confirmSelection(registry, key, selection, reply.success);
          refresh();
          return null;
        }
        if (reply._tag === "Failure") {
          const rejected =
            !retry &&
            reply.failure._tag === "ManagedRelayRequestFailedError" &&
            isRejectedAccountSelection(reply.failure.cause);
          feedback(
            rejected ? "rejected" : "unknown",
            rejected
              ? reply.failure.message
              : "Could not confirm the account choice. Check selection before retrying.",
          );
          refresh();
          return yield* reply.failure;
        }
        feedback("unknown", "A different account choice was recorded. Check selection.");
        refresh();
        return null;
      }
      if (
        !transition.canManageProviderAuth ||
        previousSelection?.phase === "saving" ||
        previousSelection?.phase === "unknown"
      )
        return yield* new OrchestrationDispatchCommandError({
          message: "Confirm the account choice before continuing Codex sign-in.",
        });
      const { relay, clerkToken, session } = yield* authorize(registry, key, input.accountId);
      if (registry.get(providerAuthTransitionAtom(key)).key !== transition.key)
        return yield* new OrchestrationDispatchCommandError({
          message: "VM preparation changed. Refresh before signing in.",
        });
      const rejectedSelection = registry.get(selectionAtom(key));
      if (rejectedSelection?.phase === "rejected")
        registry.set(selectionStateAtom(key), { ...rejectedSelection, ...idleSelection });
      const auth = { clerkToken, threadId: input.threadId },
        payload = {
          operationId: current.operationId,
          allocationId: current.allocationId,
          generation: current.generation,
        };
      const request =
        input.action.type === "start"
          ? relay.startThreadVmProviderAuth({ ...auth, payload })
          : input.action.type === "cancel"
            ? relay.cancelThreadVmProviderAuth({
                ...auth,
                payload: { ...payload, flowId: input.action.flowId },
              })
            : relay.getThreadVmProviderAuth(auth);
      const reply = yield* request.pipe(
        Effect.result,
        Effect.ensuring(
          Effect.sync(() => {
            registry.refresh(providerAuthQueryAtom(key));
            registry.refresh(queryAtom(key));
            registry.refresh(providerAuthSourceQueryAtom(key));
          }),
        ),
      );
      const latest = pendingAuthBinding(registry, key);
      if (
        registry.get(managedRelaySessionAtom) !== session ||
        (latest && !sameAuthBinding(latest, current))
      )
        return yield* new OrchestrationDispatchCommandError({
          message: "Your account or VM preparation changed. Refresh the thread.",
        });
      if (latest && reply._tag === "Success") {
        yield* validateAuthBinding(current, reply.success);
        return reply.success;
      }
      // The worker may finish between account selection and its status reply.
      // Resolve that race through reads; never repeat the sign-in/account write.
      const refreshed = yield* AtomRegistry.getResult(registry, queryAtom(key), {
        suspendOnWaiting: true,
      }).pipe(Effect.result);
      if (
        refreshed._tag === "Success" &&
        !refreshed.success?.status?.pendingProviderAuth &&
        registry.get(managedRelaySessionAtom) === session
      ) {
        const proofs = registry.get(portableThreadPlacementsAtom);
        const cached =
          proofs?.session === session && proofs.relayUrl === normalizeSecureRelayUrl(relay.relayUrl)
            ? proofs.placements.get(input.threadId)
            : undefined;
        // An enrolled environment stays bound to one allocation/operation after revocation.
        // Abort leaves the source generation; only that operation can commit this destination pair.
        const completed = (placement: RelayPortableThreadPlacement | null | undefined) =>
          placement?.threadId === input.threadId &&
          placement.operationId === null &&
          placement.environmentId === current.environmentId &&
          placement.generation === current.generation;
        const placement = completed(cached)
          ? cached
          : yield* readLocation(registry, key).pipe(Effect.catch(() => Effect.succeed(null)));
        if (
          completed(placement) &&
          registry.get(managedRelaySessionAtom) === session &&
          !pendingAuthBinding(registry, key) &&
          normalizeSecureRelayUrl(registry.get(routeAtom(key))?.relayUrl ?? "") ===
            normalizeSecureRelayUrl(relay.relayUrl)
        )
          return null;
      }
      if (reply._tag === "Failure") return yield* Effect.fail(reply.failure);
      return yield* new OrchestrationDispatchCommandError({
        message: "Your account or VM preparation changed. Refresh the thread.",
      });
    }),
  });
  const pendingSelections = new WeakMap<
    AtomRegistry.AtomRegistry,
    Map<
      string,
      {
        session: ManagedRelaySession | null;
        scope: string;
        fingerprint: string;
        promise: ReturnType<typeof providerAuthCommand.run>;
      }
    >
  >();
  const providerAuthAction = {
    label: providerAuthCommand.label,
    run(
      registry: AtomRegistry.AtomRegistry,
      input: Omit<Parameters<typeof providerAuthCommand.run>[1], "scopeKey">,
    ) {
      const key = keyFor(input.environmentId, input.threadId),
        session = registry.get(managedRelaySessionAtom),
        scope = providerAuthScopeKey(registry, input),
        scopedInput = { ...input, scopeKey: scope };
      if (
        input.action.type !== "select_source" &&
        input.action.type !== "retry_selection" &&
        input.action.type !== "check_selection"
      )
        return providerAuthCommand.run(registry, scopedInput);
      const fingerprint = JSON.stringify([
        input.action.type,
        input.action.type === "select_source" ? input.action.source.mode : null,
        input.action.type === "select_source" && input.action.source.mode === "organization"
          ? input.action.source.connectionId
          : null,
      ]);
      let pending = pendingSelections.get(registry);
      if (!pending) {
        pending = new Map();
        pendingSelections.set(registry, pending);
      }
      const current = pending.get(key);
      if (current?.session === session && current.scope === scope) {
        if (current.fingerprint === fingerprint) return current.promise;
        return Promise.resolve(
          AsyncResult.fail(
            new OrchestrationDispatchCommandError({
              message: "Wait for the current account choice before choosing another.",
            }),
          ),
        );
      }
      const entry = {
        session,
        scope,
        fingerprint,
        promise: providerAuthCommand.run(registry, scopedInput),
      };
      entry.promise = entry.promise.finally(() => {
        if (pending.get(key) === entry) pending.delete(key);
      });
      pending.set(key, entry);
      return entry.promise;
    },
  };
  const refreshStatus = createRuntimeCommand(runtime, {
    label: "refresh saved VM status",
    concurrency: {
      mode: "singleFlight",
      key: (input: { environmentId: EnvironmentId; threadId: ThreadId }) =>
        keyFor(input.environmentId, input.threadId),
    },
    execute: Effect.fnUntraced(function* (input, registry) {
      const key = keyFor(input.environmentId, input.threadId);
      // These queries read relay state only. Reading history must never wake compute.
      registry.refresh(queryAtom(key));
      registry.refresh(capabilitiesQueryAtom);
      yield* AtomRegistry.getResult(registry, queryAtom(key), { suspendOnWaiting: true });
      registry.refresh(providerAuthQueryAtom(key));
      registry.refresh(providerAuthSourceQueryAtom(key));
      yield* AtomRegistry.getResult(registry, providerAuthQueryAtom(key), {
        suspendOnWaiting: true,
      });
      yield* AtomRegistry.getResult(registry, capabilitiesQueryAtom, { suspendOnWaiting: true });
    }),
  });
  return {
    ...createThreadVmCodexPreferenceAtoms(runtime, (environmentId, threadId) =>
      routeAtom(keyFor(environmentId, threadId)),
    ),
    refreshStatus,
    capabilitiesQueryAtom,
    capabilitiesAtom,
    draftLaunchConfigurationAtom,
    hostConfigurationQueryAtom,
    hostConfigurationAtom,
    refresh(registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId, threadId: ThreadId) {
      const key = keyFor(environmentId, threadId),
        route = registry.get(routeAtom(key));
      if (route)
        registry.refresh(
          bootstrapAtom(encodeBootstrapKey([environmentId, threadId, route.generation])),
        );
      registry.refresh(queryAtom(key));
      registry.refresh(capabilitiesQueryAtom);
      registry.refresh(providerAuthQueryAtom(key));
      registry.refresh(providerAuthSourceQueryAtom(key));
      registry.refresh(locationQueryAtom(key));
      registry.refresh(unavailableLocationQueryAtom(key));
    },
    action,
    checkLocation,
    confirmedLocationAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
      confirmedLocationAtom(keyFor(environmentId, threadId)),
    checkBackupRecovery,
    openPreview,
    providerAuthAction,
    providerAuthDialogViewAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
      providerAuthDialogViewAtom(keyFor(environmentId, threadId)),
    providerAuthSourceViewAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
      providerAuthSourceViewAtom(keyFor(environmentId, threadId)),
    providerAuthSourceQueryAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
      providerAuthSourceQueryAtom(keyFor(environmentId, threadId)),
    providerAuthQueryAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
      providerAuthQueryAtom(keyFor(environmentId, threadId)),
    locationQueryAtom: (
      environmentId: EnvironmentId,
      threadId: ThreadId,
      recoverUnavailable = false,
    ) =>
      (recoverUnavailable ? unavailableLocationQueryAtom : locationQueryAtom)(
        keyFor(environmentId, threadId),
      ),
    locationViewAtom: (
      environmentId: EnvironmentId,
      threadId: ThreadId,
      recoverUnavailable = false,
    ) =>
      (recoverUnavailable ? unavailableLocationViewAtom : locationViewAtom)(
        keyFor(environmentId, threadId),
      ),
    routeAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
      routeAtom(keyFor(environmentId, threadId)),
    queryAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
      queryAtom(keyFor(environmentId, threadId)),
    viewAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
      viewAtom(keyFor(environmentId, threadId)),
  };
}
