import { workflowResultOrigin } from "@t3tools/client-runtime/relay/workflow-result";
import { portableThreadPlacementsAtom } from "@t3tools/client-runtime/relay/portableThreadPresentation";
import { MovedThreadDraftRecovery } from "./MovedThreadDraftRecovery";
import { ThreadMoveNotice } from "./ThreadMoveNotice";
import { threadMoveProgressPresentation } from "@t3tools/client-runtime/relay/threadVmControls";
import { handoffMovedThreadDraft, type MovedThreadDraftConflict } from "../../composerDraftStore";
import { recoverMovedDraftFile } from "../../lib/movedThreadDraft";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate, useLocation } from "@tanstack/react-router";
import {
  claudeVmGatewayBlock,
  managedRelaySessionAtom,
  threadMoveNotice,
  threadVmRepositoryBlocker,
} from "@t3tools/client-runtime/relay";
import {
  threadMoveProjectTargets,
  threadMoveProjectTargetAvailability,
  threadMoveOriginalLocationBlocker,
  threadMoveRepositoryCanonicalKey,
  threadMoveProviderSupported,
  threadWorkflowMoveBlocker,
  type ThreadMoveSubmission,
  type ThreadMoveSubmissionScope,
} from "@t3tools/client-runtime/relay/threadMoveSubmission";
import {
  privateVmOptionDetail,
  threadLocationNotice,
  threadRunOnStatus,
  threadRunOnText,
} from "@t3tools/client-runtime/relay/threadRunOn";
import { isPortableThreadVmNotReady } from "@t3tools/client-runtime/relay/portableThreadLibrary";
import { activeThreadMove } from "@t3tools/client-runtime/relay/threadMoveQueuePresentation";
import {
  recoverThreadMove,
  threadMoveObservation,
  threadMoveSnapshotReached,
} from "@t3tools/client-runtime/relay/threadMoveRecovery";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  MessageId,
  resolveEnvironmentMachineKind,
  type EnvironmentId,
  type ThreadId,
  type ThreadMoveDestination,
} from "@t3tools/contracts";
import {
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import * as Option from "effect/Option";
import {
  threadMoveSubmissions,
  threadMoveRelayUrl,
  vmFileChoiceRequests,
} from "../../state/thread-move-submissions";
import {
  openPortableThreadChat,
  threadEnvironment,
  threadVmControls,
  environmentThreadDetails,
} from "../../state/threads";
import { environmentProjects } from "../../state/projects";
import { environmentShell } from "../../state/shell";
import { useThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { randomUUID } from "../../lib/utils";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { MiddleTruncate } from "../ui/middle-truncate";
import { useCloudLinkController } from "../../cloud/useCloudLinkController";
import {
  threadVmRepositoryEligibilityAtom,
  useClaudeVmGatewayStatus,
} from "../../cloud/managedRelayState";
import { hasCloudPublicConfig } from "../../cloud/publicConfig";
import { T3ConnectSignInButton } from "../clerk/T3ConnectSignInButton";
import { environmentCatalog } from "../../connection/catalog";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { ComposerControl } from "./ComposerControl";
import { ThreadVmMenuActions, ThreadVmRefreshButton, useThreadVmUi } from "./ThreadVmControls";
import { ThreadVmAccountPreference } from "./ThreadVmAccountPreference";
import { PrivateVmEnvironmentFiles } from "./PrivateVmEnvironmentFiles";
import { useComposerMenuProps } from "./composerEventScope";

import { ThreadMoveQueueItem, useThreadMovePlacement } from "./ThreadMoveQueueItem";

function FollowThreadLocation({
  environmentId,
  threadId,
  recoverUnavailable = false,
  observeOnly = false,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  recoverUnavailable?: boolean;
  observeOnly?: boolean;
}) {
  const state = useAtomValue(
    threadVmControls.locationViewAtom(environmentId, threadId, recoverUnavailable),
  );
  const placement = useThreadMovePlacement(environmentId, threadId, recoverUnavailable);
  const session = useAtomValue(managedRelaySessionAtom);
  const relayUrl = threadMoveRelayUrl();
  const checkLocation = useAtomCommand(threadVmControls.checkLocation, { reportFailure: false });
  const open = useAtomCommand(openPortableThreadChat, { reportFailure: false });
  const navigate = useNavigate();
  const location = useLocation();
  const [attempt, setAttempt] = useState(0),
    [busy, setBusy] = useState(false),
    [checking, setChecking] = useState(false),
    [vmNotReady, setVmNotReady] = useState(false),
    [error, setError] = useState<string | null>(null);
  const [draftConflict, setDraftConflict] = useState<MovedThreadDraftConflict | null>(null);
  const draftChoice = useRef<
    { use: "source" | "destination"; conflict: MovedThreadDraftConflict } | undefined
  >(undefined);
  const destinationId = state?.destination?.environmentId,
    generation = state?.destination?.generation;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    if (observeOnly || !destinationId || generation === undefined || !session || checking) {
      void Promise.resolve().then(() => {
        if (!cancelled) {
          setBusy(false);
          setVmNotReady(false);
        }
      });
      return () => {
        cancelled = true;
      };
    }
    void Promise.resolve()
      .then(() => {
        if (cancelled || appAtomRegistry.get(managedRelaySessionAtom) !== session) return null;
        setBusy(true);
        setError(null);
        return open({
          threadId,
          title: "Moved thread",
          expectedPlacement: { environmentId: destinationId, generation },
        });
      })
      .then(async (result) => {
        if (!result || cancelled || appAtomRegistry.get(managedRelaySessionAtom) !== session)
          return;
        const failure = result._tag === "Failure" ? squashAtomCommandFailure(result) : null;
        setVmNotReady(isPortableThreadVmNotReady(failure));
        if (isPortableThreadVmNotReady(failure)) {
          // The VM finishes on its own, so keep trying at the move status pace.
          retry = setTimeout(() => setAttempt((value) => value + 1), 2_000);
        } else if (result._tag === "Failure") {
          setError(
            failure instanceof Error
              ? failure.message
              : "Could not connect to the current location.",
          );
        } else {
          const stillCurrent = () => {
            const proofs = appAtomRegistry.get(portableThreadPlacementsAtom);
            const placement = proofs?.placements.get(threadId);
            return (
              !cancelled &&
              appAtomRegistry.get(managedRelaySessionAtom) === session &&
              proofs?.session === session &&
              threadMoveRelayUrl() === relayUrl &&
              proofs.relayUrl === relayUrl &&
              placement?.operationId === null &&
              placement.environmentId === destinationId &&
              placement.generation === generation
            );
          };
          const handoff = await handoffMovedThreadDraft({
            source: { environmentId, threadId },
            destination: result.value,
            recoverFile: recoverMovedDraftFile,
            stillCurrent,
            ...(draftChoice.current ? { choice: draftChoice.current } : {}),
          });
          if (!stillCurrent()) return;
          if (handoff.conflict) {
            setDraftConflict(handoff.conflict);
            return;
          }
          setDraftConflict(null);
          draftChoice.current = undefined;
          await navigate({
            to: "/$environmentId/$threadId",
            params: result.value,
            replace: true,
            state: (previous) => ({
              ...previous,
              ...(destinationId !== environmentId && relayUrl
                ? {
                    threadMoveHandoff: {
                      environmentId: destinationId,
                      threadId,
                      accountId: session.accountId,
                      relayUrl,
                      generation,
                    },
                  }
                : {}),
              workflowOrigin:
                workflowResultOrigin(location.state, session.accountId, threadId) ?? undefined,
            }),
          });
        }
      })
      .catch((cause) => {
        if (!cancelled) {
          draftChoice.current = undefined;
          setDraftConflict(null);
          setVmNotReady(false);
          setError(
            cause instanceof Error
              ? cause.message
              : "Could not open the current location. Try again.",
          );
        }
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });
    return () => {
      cancelled = true;
      clearTimeout(retry);
    };
  }, [
    location.state,
    destinationId,
    generation,
    session,
    relayUrl,
    environmentId,
    threadId,
    attempt,
    checking,
    observeOnly,
    open,
    navigate,
  ]);
  if (observeOnly) return null;
  if (recoverUnavailable && activeThreadMove(placement))
    return (
      <div className="mx-3">
        <ThreadMoveQueueItem
          environmentId={environmentId}
          threadId={threadId}
          placement={placement}
        />
      </div>
    );
  if (
    !state ||
    (!recoverUnavailable && !state.recoveryRequested && !state.destination && !state.error)
  )
    return null;
  const pending = checking || state.isPending;
  const diagnostic = error ?? state.error;
  if (!recoverUnavailable && state.movePending && !diagnostic && !draftConflict && !busy)
    return null;
  const notice = threadLocationNotice({
    opening: busy,
    checking: pending,
    vmNotReady,
    moving: state.movePending,
    destination: !state.destination
      ? null
      : state.destination.environmentId === environmentId
        ? "here"
        : "elsewhere",
    failed: !!diagnostic,
  });
  return (
    <section
      role="status"
      className="mx-3 my-2 grid grid-cols-[1rem_minmax(0,1fr)] items-start gap-x-3 gap-y-3 rounded-xl border border-border bg-card p-4 text-sm sm:grid-cols-[1rem_minmax(0,1fr)_auto]"
    >
      <span className="flex h-5 items-center" aria-hidden="true">
        {notice.warning ? (
          <TriangleAlertIcon className="size-4 text-warning" />
        ) : (
          <RefreshCwIcon className="size-4 text-muted-foreground" />
        )}
      </span>
      <div className="min-w-0 space-y-1">
        <p className="font-medium">{notice.title}</p>
        <p className="text-xs text-muted-foreground">{notice.detail}</p>
        {diagnostic ? (
          <details key={diagnostic} className="group pt-1 text-xs text-muted-foreground">
            <summary className="flex min-h-6 w-fit cursor-pointer list-none items-center gap-1 rounded-sm focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden">
              Details
              <ChevronDownIcon aria-hidden="true" className="size-3 group-open:rotate-180" />
            </summary>
            <p className="mt-2 break-words border-l border-border pl-3">{diagnostic}</p>
          </details>
        ) : null}
      </div>
      {draftConflict ? (
        <div className="col-span-full space-y-2 py-2 sm:row-start-2">
          <p className="font-medium">Both locations have an unsent draft</p>
          <p>Choose which draft to open. The other stays saved at the previous location.</p>
          <div className="grid gap-2 sm:grid-cols-2">
            {(["source", "destination"] as const).map((use) => (
              <div key={use} className="rounded-md border border-border p-2">
                <p className="line-clamp-3 whitespace-pre-wrap">
                  {draftConflict[use].prompt || "Attachments and context"}
                </p>
                <Button
                  size="xs"
                  variant="secondary"
                  onClick={() => {
                    draftChoice.current = { use, conflict: draftConflict };
                    setDraftConflict(null);
                    setAttempt((value) => value + 1);
                  }}
                >
                  {use === "source" ? "Use incoming draft" : "Keep destination draft"}
                </Button>
              </div>
            ))}
          </div>
        </div>
      ) : null}
      {notice.action === null ? null : (
        <div className="col-start-2 sm:col-start-3 sm:row-start-1">
          <Button
            size="compact"
            variant="outline"
            aria-busy={busy || pending}
            disabled={
              busy || checking || state.isPending || !!draftConflict || !session || !relayUrl
            }
            onClick={async () => {
              if (!session || !relayUrl) return;
              setChecking(true);
              setError(null);
              try {
                const result = await checkLocation({
                  environmentId,
                  threadId,
                  accountId: session.accountId,
                  relayUrl,
                });
                if (
                  !mounted.current ||
                  appAtomRegistry.get(managedRelaySessionAtom) !== session ||
                  threadMoveRelayUrl() !== relayUrl
                )
                  return;
                if (result._tag === "Failure") throw squashAtomCommandFailure(result);
                setAttempt((value) => value + 1);
              } catch (cause) {
                if (
                  mounted.current &&
                  appAtomRegistry.get(managedRelaySessionAtom) === session &&
                  threadMoveRelayUrl() === relayUrl
                )
                  setError(
                    cause instanceof Error
                      ? cause.message
                      : "Could not check the current location.",
                  );
              } finally {
                if (mounted.current) setChecking(false);
              }
            }}
          >
            <RefreshCwIcon aria-hidden="true" />
            {notice.action}
          </Button>
        </div>
      )}
    </section>
  );
}

export function CurrentThreadLocation(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  recoverUnavailable?: boolean;
  observeOnly?: boolean;
}) {
  const session = useAtomValue(managedRelaySessionAtom);
  return (
    <>
      {props.observeOnly ? null : (
        <MovedThreadDraftRecovery environmentId={props.environmentId} threadId={props.threadId} />
      )}
      <FollowThreadLocation
        key={`${session?.accountId ?? "signed-out"}:${threadMoveRelayUrl()}:${props.environmentId}:${props.threadId}:${props.recoverUnavailable === true}`}
        {...props}
      />
    </>
  );
}

function ConnectForMoves({ environmentId }: { environmentId: EnvironmentId }) {
  const controller = useCloudLinkController();
  const reconnect = useAtomCommand(environmentCatalog.retryNow);
  const [busy, setBusy] = useState(false);
  if (controller.linkState.target?.environmentId !== environmentId)
    return <p>Open Launchpad on this thread’s machine to connect it.</p>;
  const update = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (
        await controller.reconcileCloudState({
          managedTunnel: false,
          publish: false,
          keepLinked: true,
        })
      )
        await reconnect(environmentId);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2">
      <p>Agent activity publishing stays off.</p>
      <Button
        size="xs"
        variant="secondary"
        disabled={busy || controller.linkState.isPending}
        onClick={() => void update()}
      >
        {busy ? "Connecting…" : "Connect for thread moves"}
      </Button>
      {controller.operationError ? (
        <p role="alert" className="text-destructive">
          {controller.operationError}
        </p>
      ) : null}
    </div>
  );
}

/** A destination is an action; checked state always describes the current host. */
function DestinationRow({
  label,
  detail,
  workspaceRoot,
  machine,
  current = false,
  disabled = false,
  onClick,
}: {
  label: string;
  detail: string;
  workspaceRoot?: string | undefined;
  machine: Parameters<typeof EnvironmentMachineIcon>[0]["kind"];
  current?: boolean;
  disabled?: boolean;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-current={current ? "location" : undefined}
      onClick={onClick}
      className="flex w-full cursor-pointer items-center gap-3 rounded-md px-3 py-2.5 text-left text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
    >
      <EnvironmentMachineIcon
        kind={machine}
        className="size-4 shrink-0 text-muted-foreground"
        aria-hidden="true"
      />
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium">{label}</span>
        <span className="mt-0.5 flex text-xs text-muted-foreground">
          <MiddleTruncate value={detail} showTitle={false} />
        </span>
        {workspaceRoot ? (
          <span className="mt-0.5 flex text-xs text-muted-foreground">
            <MiddleTruncate value={workspaceRoot} />
          </span>
        ) : null}
      </span>
      {current ? <CheckIcon className="size-4 shrink-0" aria-hidden="true" /> : null}
    </button>
  );
}

function MachineDestinationRow({
  target,
  environment,
  disabled,
  onMove,
  onCheck,
}: {
  target: ReturnType<typeof threadMoveProjectTargets>[number];
  environment: EnvironmentPresentation | undefined;
  disabled: boolean;
  onMove: () => void;
  onCheck: () => void;
}) {
  const connection = useEnvironmentQuery(
    environmentCatalog.stateAtom(target.destination.environmentId),
  );
  const shell = useAtomValue(environmentShell.stateValueAtom(target.destination.environmentId));
  const availability = threadMoveProjectTargetAvailability(target, {
    phase: environment?.connection.phase,
    failureReason: connection.data?.lastFailure?.reason,
    registered: environment !== undefined,
    enabled: environment?.entry.enabled === true,
    projectsReady: shell.status === "live" && Option.isSome(shell.snapshot),
  });
  return (
    <DestinationRow
      label={
        environment?.serverConfig?.environment.label ??
        environment?.label ??
        (target.original ? "Original machine" : "Selected machine")
      }
      detail={availability.detail ?? target.project?.title ?? "Original project"}
      workspaceRoot={availability.detail === null ? target.project?.workspaceRoot : undefined}
      machine={resolveEnvironmentMachineKind(environment?.serverConfig ?? null)}
      disabled={disabled || availability.action === null}
      onClick={availability.action === "check" ? onCheck : onMove}
    />
  );
}

function RunOnPicker({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) {
  const session = useAtomValue(managedRelaySessionAtom);
  const relayUrl = threadMoveRelayUrl();
  const thread = useThreadShell({ environmentId, threadId });
  const detailAtom = environmentThreadDetails.stateAtom({ environmentId, threadId });
  const queue = useAtomValue(detailAtom, (state) => Option.getOrNull(state.data)?.promptQueue);
  const detailReady = useAtomValue(
    detailAtom,
    (state) => state.status === "live" && Option.isSome(state.data),
  );
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const vm = useAtomValue(threadVmControls.viewAtom(environmentId, threadId));
  const location = useAtomValue(threadVmControls.locationViewAtom(environmentId, threadId));
  const movePlacement = useThreadMovePlacement(environmentId, threadId);
  const routeAtom = threadVmControls.routeAtom(environmentId, threadId);
  const route = useAtomValue(routeAtom);
  const vmAccountPending = useAtomValue(
    threadVmControls.codexPreferencePendingAtom(environmentId, threadId),
  );
  const confirmedLocationAtom = threadVmControls.confirmedLocationAtom(environmentId, threadId);
  const placement = useAtomValue(confirmedLocationAtom);
  const host = useAtomValue(threadVmControls.hostConfigurationAtom);
  const { environments } = useEnvironments();
  const navigate = useNavigate();
  const composerFloatingLayerProps = useComposerMenuProps();
  const enqueue = useAtomCommand(threadEnvironment.enqueueMove, { reportFailure: false });
  const receipt = useAtomCommand(threadEnvironment.getCommandReceipt, { reportFailure: false });
  const localReceipt = useAtomCommand(threadEnvironment.getLocalCommandReceipt, {
    reportFailure: false,
  });
  const reconnect = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  const checkLocation = useAtomCommand(threadVmControls.checkLocation, { reportFailure: false });
  const [open, setOpen] = useState(false),
    [vmFilePicker, setVmFilePicker] = useState<{ key: string; reselect: boolean } | null>(null),
    [pendingMove, setPendingMove] = useState<{
      readonly destination: ThreadMoveDestination;
      readonly notice: string;
    } | null>(null),
    [accountEditorGeneration, setAccountEditorGeneration] = useState<number | null>(null),
    [busy, setBusy] = useState(false),
    [saved, setSaved] = useState<ThreadMoveSubmission | null>(null),
    [ready, setReady] = useState(!session || !relayUrl),
    [error, setError] = useState<string | null>(null);
  const runOnTrigger = useRef<HTMLButtonElement | null>(null);
  const vmFilePickerHeading = useRef<HTMLHeadingElement | null>(null);
  const vmUi = useThreadVmUi();
  const submitting = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const snapshotReached = useAtomValue(detailAtom, (state) =>
    threadMoveSnapshotReached(environmentId, state, saved, route),
  );
  const savedCommandId = saved?.command.commandId;
  const savedRejection = saved?.rejection;
  const accountId = session?.accountId ?? null;
  const recoverSaved = useCallback(
    (scope: ThreadMoveSubmissionScope, pending: ThreadMoveSubmission, isCurrent: () => boolean) =>
      recoverThreadMove(threadMoveSubmissions, scope, pending, {
        isCurrent,
        checkLocation: async () => {
          const result = await checkLocation(scope);
          if (result._tag === "Failure") throw squashAtomCommandFailure(result);
          return result.value;
        },
        readReceipt: async () => {
          const result = await localReceipt({
            environmentId,
            input: { threadId, commandId: pending.command.commandId },
          });
          if (result._tag === "Failure") throw squashAtomCommandFailure(result);
          return result.value;
        },
        readObservation: () =>
          threadMoveObservation(
            environmentId,
            appAtomRegistry.get(detailAtom),
            appAtomRegistry.get(confirmedLocationAtom),
            appAtomRegistry.get(routeAtom),
          ),
      }),
    [
      environmentId,
      threadId,
      checkLocation,
      localReceipt,
      detailAtom,
      routeAtom,
      confirmedLocationAtom,
    ],
  );
  useEffect(() => {
    let cancelled = false;
    if (!accountId || !relayUrl) return;
    void threadMoveSubmissions.read({ accountId, relayUrl, environmentId, threadId }).then(
      (value) => {
        if (!cancelled) {
          setSaved(value);
          setReady(true);
        }
      },
      () => {
        if (!cancelled) setError(threadRunOnText.storageUnreadable);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [accountId, relayUrl, environmentId, threadId]);
  useEffect(() => {
    if (!saved || !session || !relayUrl) return;
    let cancelled = false;
    const detailState = appAtomRegistry.get(detailAtom);
    const observedQueue = Option.getOrNull(detailState.data)?.promptQueue;
    if (
      observedQueue !== queue ||
      (detailState.status === "live" && Option.isSome(detailState.data)) !== detailReady ||
      appAtomRegistry.get(confirmedLocationAtom) !== placement ||
      appAtomRegistry.get(routeAtom) !== route ||
      threadMoveSnapshotReached(environmentId, detailState, saved, route) !== snapshotReached
    )
      return;
    void threadMoveSubmissions
      .observe(
        { accountId: session.accountId, relayUrl, environmentId, threadId },
        saved,
        threadMoveObservation(environmentId, detailState, placement, route),
      )
      .then(
        (value) => {
          if (
            !cancelled &&
            appAtomRegistry.get(managedRelaySessionAtom) === session &&
            threadMoveRelayUrl() === relayUrl
          )
            setSaved(value);
        },
        (cause) => {
          if (
            !cancelled &&
            appAtomRegistry.get(managedRelaySessionAtom) === session &&
            threadMoveRelayUrl() === relayUrl
          )
            setError(cause instanceof Error ? cause.message : threadRunOnText.checkFailed);
        },
      );
    return () => {
      cancelled = true;
    };
  }, [
    saved,
    session,
    relayUrl,
    environmentId,
    threadId,
    queue,
    detailAtom,
    detailReady,
    placement,
    confirmedLocationAtom,
    route,
    routeAtom,
    snapshotReached,
  ]);
  useEffect(() => {
    if (
      !savedCommandId ||
      savedRejection ||
      !session ||
      !relayUrl ||
      !detailReady ||
      route?.phase !== "active"
    )
      return;
    let cancelled = false;
    const isCurrent = () =>
      !cancelled &&
      appAtomRegistry.get(managedRelaySessionAtom) === session &&
      threadMoveRelayUrl() === relayUrl &&
      appAtomRegistry.get(routeAtom)?.generation === route.generation &&
      appAtomRegistry.get(routeAtom)?.phase === "active";
    const scope = { accountId: session.accountId, relayUrl, environmentId, threadId };
    void threadMoveSubmissions
      .read(scope)
      .then((pending) => {
        if (!isCurrent() || !pending || pending.command.commandId !== savedCommandId)
          return pending;
        return recoverSaved(scope, pending, isCurrent);
      })
      .then(
        (value) => {
          if (isCurrent()) setSaved(value);
        },
        (cause) => {
          if (isCurrent())
            setError(cause instanceof Error ? cause.message : threadRunOnText.checkFailed);
        },
      );
    return () => {
      cancelled = true;
    };
  }, [
    session,
    relayUrl,
    environmentId,
    threadId,
    savedCommandId,
    savedRejection,
    detailReady,
    route?.generation,
    route?.phase,
    routeAtom,
    recoverSaved,
  ]);
  const environment = environments.find((item) => item.environmentId === environmentId);
  const currentEnvironmentId = location?.destination?.environmentId ?? environmentId;
  const currentEnvironment = environments.find(
    (item) => item.environmentId === currentEnvironmentId,
  );
  const currentConfig =
    currentEnvironmentId === environmentId ? config : currentEnvironment?.serverConfig;
  const movedAway = currentEnvironmentId !== environmentId;
  const source = projects.find(
    (item) => item.environmentId === environmentId && item.id === thread?.projectId,
  );
  const isVm = config?.environment.threadVm?.threadId === threadId;
  const label =
    currentConfig?.environment.threadVm?.threadId === threadId
      ? "Private VM"
      : (currentConfig?.environment.label ?? currentEnvironment?.label ?? "Current machine");
  const machine = resolveEnvironmentMachineKind(currentConfig ?? null);
  const canonicalKey =
    source && thread
      ? threadMoveRepositoryCanonicalKey(source, thread, config?.environment, vm?.data?.status)
      : undefined;
  const targets = source
    ? threadMoveProjectTargets(
        source,
        projects,
        environments,
        canonicalKey,
        placement?.originalLocation,
      )
    : [];
  const provider = config?.providers.find(
    (item) => item.instanceId === thread?.modelSelection.instanceId,
  );
  const moveSupported = threadMoveProviderSupported(provider, "environment");
  const vmSupported = threadMoveProviderSupported(provider, "vm");
  const gateway = useClaudeVmGatewayStatus(open && provider?.driver === "claudeAgent");
  const vmGatewayBlock = claudeVmGatewayBlock(gateway.data, {
    driver: provider?.driver,
    inVm: false,
    canOpenSettings: true,
  });
  const status = threadRunOnStatus({
    queue,
    saved,
    placement: movePlacement,
    queueEnvironmentId: environmentId,
    queueGeneration: thread?.relayRouting?.generation,
  });
  const detailedProgress =
    status?.source === "relay" ? null : threadMoveProgressPresentation(location?.placement);
  const movePending = location?.movePending === true;
  const visibleError =
    status?.source === "relay" ? null : (error ?? location?.moveFailureDetail ?? null);
  const destinationMachine = (destination: ThreadMoveDestination) => {
    if (destination.kind === "vm") return "Private VM";
    const destinationEnvironment = environments.find(
      (item) => item.environmentId === destination.environmentId,
    );
    return (
      destinationEnvironment?.serverConfig?.environment.label ??
      destinationEnvironment?.label ??
      "Selected machine"
    );
  };
  const destinationLabel = (destination: ThreadMoveDestination) => {
    if (destination.kind === "vm") return "Private VM";
    const targetLabel = destinationMachine(destination);
    const project = projects.find(
      (item) =>
        item.environmentId === destination.environmentId && item.id === destination.projectId,
    );
    return project
      ? `${targetLabel} / ${project.title} (${project.workspaceRoot})`
      : `${targetLabel} / Unavailable project`;
  };
  const unavailable = environment?.connection.phase !== "connected";
  const originalLocationBlocker = threadMoveOriginalLocationBlocker(
    isVm,
    placement,
    error ?? location?.error,
  );
  const workflowBlocker = threadWorkflowMoveBlocker(thread);
  const blocker =
    !relayUrl || !hasCloudPublicConfig()
      ? threadRunOnText.noRelayInBuild
      : !session
        ? threadRunOnText.signIn
        : !thread || !config || !source
          ? threadRunOnText.checkingMachine
          : workflowBlocker
            ? workflowBlocker
            : thread.archivedAt
              ? threadRunOnText.archived
              : unavailable
                ? threadRunOnText.reconnect
                : !moveSupported
                  ? threadRunOnText.providerUnsupported
                  : config.environment.capabilities.threadMoves === false
                    ? "Connect this machine to move its threads."
                    : config.environment.capabilities.threadMoves !== true
                      ? threadRunOnText.updateMachine
                      : !detailReady
                        ? threadRunOnText.syncingQueue
                        : (originalLocationBlocker ??
                          (isVm && !canonicalKey ? threadRunOnText.vmRepositoryUnavailable : null));
  const disabled =
    busy || !ready || blocker !== null || status !== null || movePending || movedAway;
  const choosingVm = !blocker && !status && !movePending && !movedAway && !isVm && vmSupported;
  const vmRepositoryAtom = threadVmRepositoryEligibilityAtom(
    open && choosingVm && session && source && thread && host.unavailableReason === null
      ? {
          accountId: session.accountId,
          environmentId,
          threadId,
          projectId: source.id,
          checkoutPath: thread.worktreePath ?? source.workspaceRoot,
          binding: route,
        }
      : null,
  );
  const vmRepository = useAtomValue(vmRepositoryAtom);
  const vmRepositoryBlocker = threadVmRepositoryBlocker(vmRepository);
  const vmRepositorySetupRequired =
    vmRepository._tag === "Success" && !vmRepository.waiting && !vmRepository.value;
  const vmRowDisabled =
    disabled ||
    !vmSupported ||
    vmGatewayBlock !== null ||
    vmAccountPending ||
    host.unavailableReason !== null ||
    vmRepositoryBlocker !== null;
  const vmFileSourceGeneration = route?.generation ?? thread?.relayRouting?.generation;
  const vmFilePickerKey = JSON.stringify([
    session?.accountId,
    relayUrl,
    environmentId,
    threadId,
    source?.id,
    thread?.worktreePath ?? source?.workspaceRoot,
    vmFileSourceGeneration,
  ]);
  if (vmFilePicker !== null && vmFilePicker.key !== vmFilePickerKey) setVmFilePicker(null);
  const choosingVmFiles = open && !vmRowDisabled && vmFilePicker?.key === vmFilePickerKey;
  if (!open && pendingMove !== null) setPendingMove(null);
  const confirmingMove = !choosingVmFiles && pendingMove !== null ? pendingMove : null;
  const replacingList = choosingVmFiles || confirmingMove !== null;
  const hasTurns = thread?.latestTurn != null;
  const vmNotice = threadMoveNotice({
    driver: provider?.driver,
    hasTurns,
    destination: { kind: "vm" },
  });
  useEffect(() => {
    if (replacingList) vmFilePickerHeading.current?.focus();
  }, [replacingList]);
  const fileChoiceRequest = useSyncExternalStore(
    vmFileChoiceRequests.subscribe,
    vmFileChoiceRequests.get,
  );
  const fileChoiceOperation =
    fileChoiceRequest?.threadId === threadId ? fileChoiceRequest.operationId : null;
  // "Choose files again" opens Run on once its cancelled move is gone. The file step
  // follows when the Private VM row is usable; its repository check runs only while open.
  const fileChoiceReady =
    fileChoiceOperation !== null &&
    activeThreadMove(movePlacement)?.operationId !== fileChoiceOperation &&
    choosingVm;
  if (
    fileChoiceReady &&
    (!open || vmFilePicker?.key !== vmFilePickerKey || !vmFilePicker.reselect)
  ) {
    setVmFilePicker({ key: vmFilePickerKey, reselect: true });
    setOpen(true);
  }
  const fileChoiceSettled = fileChoiceReady || isVm || movedAway;
  useEffect(() => {
    if (fileChoiceOperation !== null && fileChoiceSettled) vmFileChoiceRequests.clear(threadId);
  }, [fileChoiceOperation, fileChoiceSettled, threadId]);
  const canChooseVmAccount =
    session !== null &&
    route?.phase === "active" &&
    vmSupported &&
    provider?.driver === "codex" &&
    !isVm &&
    !movedAway;
  const originalLocationAttempted = useRef(false);
  const canCheckOriginalLocation =
    isVm &&
    placement?.originalLocation === undefined &&
    ready &&
    !location?.isPending &&
    !status &&
    !movePending &&
    !movedAway;
  useEffect(() => {
    if (!open) {
      originalLocationAttempted.current = false;
      return;
    }
    if (!canCheckOriginalLocation || originalLocationAttempted.current || !session || !relayUrl)
      return;
    originalLocationAttempted.current = true;
    void (async () => {
      setError(null);
      try {
        const result = await checkLocation({
          environmentId,
          threadId,
          accountId: session.accountId,
          relayUrl,
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      } catch (cause) {
        if (
          mounted.current &&
          appAtomRegistry.get(managedRelaySessionAtom) === session &&
          threadMoveRelayUrl() === relayUrl
        )
          setError(
            cause instanceof Error ? cause.message : "Could not check the original project.",
          );
      }
    })();
  }, [open, canCheckOriginalLocation, session, relayUrl, environmentId, threadId, checkLocation]);
  const lookup = async (command: ThreadMoveSubmission["command"]) => {
    const result = await receipt({
      environmentId,
      input: { threadId, commandId: command.commandId },
    });
    if (appAtomRegistry.get(managedRelaySessionAtom) !== session)
      throw new Error(threadRunOnText.accountChanged);
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    return result.value;
  };
  const run = async (kind: "send" | "check" | "discard", destination?: ThreadMoveDestination) => {
    if (submitting.current || !session || !relayUrl || !ready) return;
    if (
      kind === "send" &&
      destination?.kind === "vm" &&
      (!vmSupported ||
        vmGatewayBlock !== null ||
        host.unavailableReason !== null ||
        threadVmRepositoryBlocker(appAtomRegistry.get(vmRepositoryAtom)) !== null ||
        appAtomRegistry.get(threadVmControls.codexPreferencePendingAtom(environmentId, threadId)))
    )
      return;
    if (kind === "send" && destination && disabled) return;
    const scope = {
      accountId: session.accountId,
      relayUrl,
      environmentId,
      threadId,
      ...(thread?.relayRouting?.generation === undefined
        ? {}
        : { sourceGeneration: thread.relayRouting.generation }),
    };
    const isCurrent = () =>
      mounted.current &&
      appAtomRegistry.get(managedRelaySessionAtom) === session &&
      threadMoveRelayUrl() === relayUrl;
    if (!isCurrent()) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      if (kind === "discard") await threadMoveSubmissions.discardRejected(scope);
      else if (kind === "check" && saved) {
        await threadMoveSubmissions.reconcile(scope, saved, await lookup(saved.command));
        const pending = await threadMoveSubmissions.read(scope);
        if (pending && !pending.rejection && isCurrent())
          await recoverSaved(scope, pending, isCurrent);
        const current = await threadMoveSubmissions.read(scope);
        if (!isCurrent()) return;
        if (current?.rejection) setError(current.rejection);
        else if (!current || current.accepted) setOpen(false);
      } else {
        const outcome = await threadMoveSubmissions.submit(
          scope,
          () => {
            if (!destination || status) throw new Error(threadRunOnText.resolveCurrentMove);
            return {
              type: "thread.move.enqueue",
              commandId: CommandId.make(randomUUID()),
              messageId: MessageId.make(randomUUID()),
              threadId,
              destination,
              position: "next",
              createdAt: new Date().toISOString(),
            };
          },
          async (command) => {
            const result = await enqueue({ environmentId, input: command });
            if (result._tag === "Failure") throw squashAtomCommandFailure(result);
            return result.value;
          },
          lookup,
          isCurrent,
          { allowExisting: destination === undefined },
        );
        if (!isCurrent()) return;
        if (outcome.status === "accepted") {
          setOpen(false);
        } else if (outcome.status === "rejected")
          setError(outcome.detail ?? threadRunOnText.rejected);
      }
      if (isCurrent()) setSaved(await threadMoveSubmissions.read(scope));
    } catch (cause) {
      if (!isCurrent()) return;
      setError(cause instanceof Error ? cause.message : threadRunOnText.sendUnconfirmed);
      try {
        setSaved(await threadMoveSubmissions.read(scope));
      } catch {
        /* Keep the existing saved request. */
      }
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };
  return (
    <div className="flex min-w-0 flex-initial items-center gap-1" data-composer-context-control>
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setVmFilePicker(null);
          if (next && !host.isPending)
            appAtomRegistry.refresh(threadVmControls.hostConfigurationQueryAtom);
        }}
      >
        <PopoverTrigger
          ref={vmUi?.trigger ?? runOnTrigger}
          render={<ComposerControl size="xs" />}
          className="min-w-0"
          aria-label={`Run on: ${label}${currentConfig?.environment.threadVm?.threadId === threadId && vmUi ? ` · ${vmUi.caption}` : ""}`}
          data-composer-shortcut="composer.host"
        >
          <EnvironmentMachineIcon kind={machine} className="size-3 shrink-0" aria-hidden="true" />
          <span
            data-composer-label
            className="min-w-0 max-w-[240px] group-data-[compact]/composer-context:max-w-0"
          >
            <span
              data-composer-label-motion
              className="flex w-full min-w-0 max-w-[240px] items-center overflow-hidden group-data-[compact]/composer-context:opacity-0"
            >
              <span className="min-w-0 truncate">{label}</span>
              {currentConfig?.environment.threadVm?.threadId === threadId && vmUi ? (
                <>
                  <span
                    aria-hidden="true"
                    className={`mx-1.5 size-1.5 shrink-0 rounded-full ${vmUi.tone === "success" ? "bg-success" : vmUi.tone === "danger" ? "bg-destructive" : "bg-muted-foreground"}`}
                  />
                  <span className="shrink-0">{vmUi.caption}</span>
                </>
              ) : null}
            </span>
          </span>
          <ChevronDownIcon className="size-3 shrink-0 opacity-50" aria-hidden="true" />
        </PopoverTrigger>
        <PopoverPopup
          side="top"
          align="start"
          width={replacingList ? "lg" : "md"}
          padding={replacingList ? "default" : "compact"}
          {...composerFloatingLayerProps}
        >
          <div className="flex items-center justify-between gap-2 px-1 pb-2 pt-1">
            <PopoverTitle ref={vmFilePickerHeading} tabIndex={replacingList ? -1 : undefined}>
              {choosingVmFiles
                ? "Move to private VM"
                : confirmingMove
                  ? `Move to ${destinationMachine(confirmingMove.destination)}`
                  : "Run on"}
            </PopoverTitle>
            {!replacingList && <ThreadVmRefreshButton />}
          </div>
          {choosingVmFiles ? (
            <div className="space-y-4 px-1">
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <EnvironmentMachineIcon
                  kind={machine}
                  className="size-4 shrink-0"
                  aria-hidden="true"
                />
                <span className="min-w-0 wrap-anywhere">
                  {label}
                  {source ? ` / ${source.title}` : null}
                </span>
              </p>
              {vmNotice ? <ThreadMoveNotice notice={vmNotice} /> : null}
              <PrivateVmEnvironmentFiles
                key={`${vmFilePickerKey}:${vmFilePicker?.reselect}`}
                autoConfirm={vmNotice === null}
                environmentId={environmentId}
                target={{ threadId }}
                projectId={source?.id}
                sourceLabel={label}
                actionLabel="Move to VM"
                cancelLabel="Back"
                disabled={vmRowDisabled}
                reselect={vmFilePicker?.reselect === true}
                onCancel={() => setVmFilePicker(null)}
                onConfirm={(selection) => {
                  setVmFilePicker(null);
                  void run(
                    "send",
                    selection
                      ? {
                          kind: "vm",
                          environmentFiles: selection.files,
                          environmentFileSource: {
                            environmentId,
                            checkoutKey: selection.checkoutKey,
                            ...(vmFileSourceGeneration === undefined
                              ? {}
                              : { generation: vmFileSourceGeneration }),
                          },
                        }
                      : { kind: "vm" },
                  );
                }}
              />
            </div>
          ) : confirmingMove ? (
            <div className="space-y-4 px-1">
              <ThreadMoveNotice notice={confirmingMove.notice} />
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setPendingMove(null)}
                >
                  Back
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={disabled}
                  onClick={() => {
                    setPendingMove(null);
                    void run("send", confirmingMove.destination);
                  }}
                >
                  Move
                </Button>
              </div>
            </div>
          ) : (
            <DestinationRow label={label} detail="Current location" machine={machine} current />
          )}
          {!replacingList && !isVm && currentConfig?.environment.threadVm?.threadId !== threadId ? (
            <DestinationRow
              label="Private VM"
              detail={
                (!blocker && !status && !movePending && !movedAway && vmSupported
                  ? (vmGatewayBlock?.message ??
                    (vmAccountPending ? threadRunOnText.vmAccountPending : null))
                  : null) ??
                (!blocker && !status && !movePending && !movedAway
                  ? host.unavailableReason
                  : null) ??
                (choosingVm && !vmRepositorySetupRequired ? vmRepositoryBlocker : null) ??
                (!blocker && !status && !movePending && !movedAway && !vmSupported && moveSupported
                  ? threadRunOnText.vmRequiresDefaultProvider
                  : privateVmOptionDetail(
                      currentConfig?.environment.label ?? currentEnvironment?.label,
                      provider?.driver,
                    ))
              }
              machine="cloud"
              disabled={vmRowDisabled}
              onClick={() => {
                if (!vmRowDisabled) setVmFilePicker({ key: vmFilePickerKey, reselect: false });
              }}
            />
          ) : null}
          {!replacingList &&
            targets
              .filter((target) => target.destination.environmentId !== currentEnvironmentId)
              .map((target) => {
                const targetEnvironment = environments.find(
                  (item) => item.environmentId === target.destination.environmentId,
                );
                return (
                  <MachineDestinationRow
                    key={target.key}
                    target={target}
                    environment={targetEnvironment}
                    disabled={disabled}
                    onMove={() => {
                      const notice = threadMoveNotice({
                        driver: provider?.driver,
                        hasTurns,
                        destination: {
                          kind: "environment",
                          machine: destinationMachine(target.destination),
                        },
                      });
                      if (notice) setPendingMove({ destination: target.destination, notice });
                      else void run("send", target.destination);
                    }}
                    onCheck={() => {
                      void reconnect(target.destination.environmentId).then((result) => {
                        if (result._tag === "Failure")
                          setError(
                            "Could not connect to this machine. Check its connection settings.",
                          );
                      });
                    }}
                  />
                );
              })}
          {!replacingList && canChooseVmAccount ? (
            <div className="border-t border-border pt-2">
              <Button
                variant="ghost"
                size="xs"
                disabled={disabled}
                onClick={() => {
                  setOpen(false);
                  setAccountEditorGeneration(route.generation);
                }}
              >
                Codex account…
              </Button>
            </div>
          ) : null}
          {!replacingList && <ThreadVmMenuActions onAction={() => setOpen(false)} />}
          <div
            hidden={replacingList}
            className="mt-2 space-y-2 border-t border-border px-1 pb-1 pt-3 text-xs text-muted-foreground"
          >
            {movedAway ? (
              <p role="status">
                This thread moved to {label}. Use Open thread above if it does not open
                automatically.
              </p>
            ) : status ? (
              <>
                <p className={status.warning ? "text-warning-foreground" : undefined} role="status">
                  {detailedProgress && !status.warning ? detailedProgress.label : status.title} →{" "}
                  {destinationLabel(status.destination)}
                </p>
                <p>{(status.warning ? null : detailedProgress?.detail) ?? status.detail}</p>
                {status.source === "saved" && saved ? (
                  <div className="flex flex-wrap gap-2">
                    {saved.rejection ? (
                      <Button
                        size="xs"
                        variant="secondary"
                        disabled={busy}
                        onClick={() => void run("discard")}
                      >
                        Discard rejected move
                      </Button>
                    ) : !saved.accepted ? (
                      <Button
                        size="xs"
                        variant="secondary"
                        disabled={busy}
                        onClick={() => void run("send")}
                      >
                        Send again
                      </Button>
                    ) : null}
                    <Button
                      size="xs"
                      variant="ghost-muted"
                      disabled={busy}
                      onClick={() => void run("check")}
                    >
                      Check again
                    </Button>
                  </div>
                ) : status.source === "queue" ? (
                  <p>Use the queue to cancel, reorder or resume this move.</p>
                ) : null}
              </>
            ) : movePending ? (
              <p role="status">
                {detailedProgress
                  ? `${detailedProgress.label}${detailedProgress.detail ? ` · ${detailedProgress.detail}` : ""}`
                  : "This thread is moving. Wait for the move to finish before choosing another machine."}
              </p>
            ) : blocker || vmRepositorySetupRequired ? (
              <>
                <p>{blocker ?? vmRepositoryBlocker}</p>
                {!session && hasCloudPublicConfig() && relayUrl ? (
                  <T3ConnectSignInButton size="xs" variant="secondary" />
                ) : session && thread && config && !thread.archivedAt && unavailable ? (
                  <Button
                    size="xs"
                    variant="secondary"
                    onClick={() => void reconnect(environmentId)}
                  >
                    Reconnect
                  </Button>
                ) : session &&
                  thread &&
                  config &&
                  !thread.archivedAt &&
                  !unavailable &&
                  config?.environment.capabilities.threadMoves === false &&
                  moveSupported ? (
                  <ConnectForMoves environmentId={environmentId} />
                ) : vmRepositorySetupRequired ? (
                  <Button
                    size="xs"
                    variant="secondary"
                    onClick={() => void navigate({ to: "/settings/organization" })}
                  >
                    Organization settings
                  </Button>
                ) : null}
              </>
            ) : (
              <p>{busy ? "Sending move…" : threadRunOnText.chooseMachine}</p>
            )}
            {visibleError ? (
              <p role="alert" className="text-destructive">
                {visibleError}
              </p>
            ) : null}
          </div>
        </PopoverPopup>
      </Popover>
      {canChooseVmAccount && accountEditorGeneration === route.generation ? (
        <ThreadVmAccountPreference
          environmentId={environmentId}
          threadId={threadId}
          accountId={session.accountId}
          disabled={disabled}
          onClose={() => setAccountEditorGeneration(null)}
          finalFocus={vmUi?.trigger ?? runOnTrigger}
        />
      ) : null}
      {movedAway ? (
        <span role="status" className="text-xs text-muted-foreground">
          Moved
        </span>
      ) : visibleError ? (
        <Tooltip>
          <TooltipTrigger
            render={<span role="status" />}
            className="max-w-48 truncate text-xs text-destructive"
          >
            Move needs attention
          </TooltipTrigger>
          <TooltipPopup>{visibleError}</TooltipPopup>
        </Tooltip>
      ) : status ? (
        <Tooltip>
          <TooltipTrigger
            render={<span role="status" />}
            className="inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground"
          >
            <ArrowRightIcon className="size-3 shrink-0" aria-hidden="true" />
            <span className="max-w-48 truncate">
              {status.title} → {destinationMachine(status.destination)}
            </span>
          </TooltipTrigger>
          <TooltipPopup>
            {status.title} → {destinationLabel(status.destination)}. {status.detail}
          </TooltipPopup>
        </Tooltip>
      ) : movePending ? (
        <span role="status" className="truncate text-xs text-muted-foreground">
          {detailedProgress?.label ?? "Moving thread…"}
        </span>
      ) : null}
    </div>
  );
}

export function ThreadRunOnPicker(props: { environmentId: EnvironmentId; threadId: ThreadId }) {
  const session = useAtomValue(managedRelaySessionAtom);
  return (
    <RunOnPicker
      key={`${session?.accountId ?? "signed-out"}:${threadMoveRelayUrl()}:${props.environmentId}:${props.threadId}`}
      {...props}
    />
  );
}
