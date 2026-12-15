import { useAtomValue } from "@effect/atom-react";
import { threadVmRepositoryBlocker, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { threadCommandAcceptance } from "@t3tools/client-runtime/operations";
import { portableThreadPlacementsAtom } from "@t3tools/client-runtime/relay/portableThreadPresentation";
import { isPortableThreadVmNotReady } from "@t3tools/client-runtime/relay/portableThreadLibrary";
import type { RelayPortableThreadPlacement } from "@t3tools/contracts/relay";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  type EnvironmentId as EnvironmentIdType,
  type ThreadId,
  type ThreadMoveQueueEntry,
  type ThreadPromptQueue,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { Atom } from "effect/unstable/reactivity";
import { useEffect, useRef, useState } from "react";
import { threadVmRepositoryEligibilityAtom } from "../../cloud/managedRelayState";
import {
  composerDraftHasUserContent,
  handoffMovedThreadDraft,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { recoverMovedDraftFile } from "../../lib/movedThreadDraft";
import {
  preparePrivateVmAttachments,
  PrivateVmAttachmentNeedsReattach,
} from "../../lib/newPrivateVmAttachments";
import {
  readPrivateVmLaunch,
  type PrivateVmLaunch,
  usePrivateVmLaunch,
  withPrivateVmLaunchLock,
  writePrivateVmLaunch,
} from "../../lib/privateVmLaunch";
import { randomUUID } from "../../lib/utils";
import { sanitizeThreadErrorMessage } from "../../rpc/transportError";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentCatalog } from "../../connection/catalog";
import { useEnvironment } from "../../state/environments";
import { threadMoveRelayUrl } from "../../state/thread-move-submissions";
import {
  environmentThreadDetails,
  openPortableThreadChat,
  portableThreadLibrary,
  threadEnvironment,
  threadVmControls,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  ThreadVmControlsProvider,
  ThreadVmNotice,
  useThreadMovePlacement,
} from "./ThreadVmControls";
import { ThreadMoveQueueItem } from "./ThreadMoveQueueItem";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { CloudIcon, GitBranchIcon } from "lucide-react";
import {
  matchesPrivateVmRepository,
  privateVmStartLabel,
  type PrivateVmRepository,
} from "./PrivateVmStartFrom.logic";

const PRIVATE_VM_CONNECTION_GRACE_MS = 120_000;
const PRIVATE_VM_WAIT_LIMIT_MS = 600_000;

function commandValue<A, E>(result: AtomCommandResult<A, E>): A {
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  return result.value;
}

const inactiveLaunchConfiguration = Atom.make({
  isPending: true,
  unavailableReason: null as string | null,
  moveEnvironmentFiles: false,
  startFromBranch: false,
});

function errorText(cause: unknown) {
  return (
    sanitizeThreadErrorMessage(
      cause instanceof Error ? cause.message : "Could not confirm private VM setup.",
    ) ?? "Could not confirm private VM setup."
  );
}

function changedLaunchPlacement(
  launch: PrivateVmLaunch,
  placement: RelayPortableThreadPlacement | null | undefined,
) {
  if (!placement || placement.threadId !== launch.prompt.threadId || placement.operationId !== null)
    return false;
  if (launch.destination) return placement.generation > launch.destination.generation;
  // The app may have closed before it saved the destination of the original move.
  return (
    launch.phase === "moving" &&
    (launch.moveDispatched || launch.moveAccepted) &&
    placement.previousLocations?.some(
      ({ environmentId, generation }) =>
        environmentId === launch.sourceEnvironmentId &&
        placement.environmentId !== environmentId &&
        placement.generation > generation &&
        (placement.generation > generation + 1 || !placement.lastCompletedMove),
    ) === true
  );
}

export function usePrivateVmStartup({
  environmentId,
  threadId,
  checkoutPath,
  repository,
  queue,
}: {
  environmentId: EnvironmentIdType;
  threadId: ThreadId;
  checkoutPath: string | null;
  repository: PrivateVmRepository | null;
  queue: ThreadPromptQueue | undefined;
}) {
  const launch = usePrivateVmLaunch(threadId);
  const source = launch?.sourceEnvironmentId ?? environmentId;
  const mayEnqueueMove = launch?.phase === "moving" && !launch.moveAccepted;
  const sourceCapabilities = useEnvironment(mayEnqueueMove ? source : null)?.serverConfig
    ?.environment.capabilities;
  const sourceSharesMoveIdentity = sourceCapabilities
    ? sourceCapabilities.threadMoveSourceMessageId === true
    : null;
  const sourceSupportsBranchStart = sourceCapabilities?.threadVmBranchStart === true;
  const canonicalKey = repository?.canonicalKey;
  const remoteName = repository?.remoteName;
  const relayLaunchConfiguration = useAtomValue(
    mayEnqueueMove ? threadVmControls.draftLaunchConfigurationAtom : inactiveLaunchConfiguration,
  );
  const session = useAtomValue(managedRelaySessionAtom);
  const destinationConnection = useEnvironment(
    launch?.destination?.environmentId ?? null,
  )?.connection;
  const relayUrl = threadMoveRelayUrl();
  const navigate = useNavigate();
  const create = useAtomCommand(threadEnvironment.create, { reportFailure: false });
  const enqueue = useAtomCommand(threadEnvironment.enqueueMove, { reportFailure: false });
  const cancel = useAtomCommand(threadEnvironment.cancelMove, { reportFailure: false });
  const cancelActiveMove = useAtomCommand(portableThreadLibrary.cancelActiveMove, {
    reportFailure: false,
  });
  const localReceipt = useAtomCommand(threadEnvironment.getLocalCommandReceipt, {
    reportFailure: false,
  });
  const receipt = useAtomCommand(threadEnvironment.getCommandReceipt, { reportFailure: false });
  const openVm = useAtomCommand(openPortableThreadChat, { reportFailure: false });
  const refreshPlacement = useAtomCommand(portableThreadLibrary.refreshPlacement, {
    reportFailure: false,
  });
  const readRelayReceipt = useAtomCommand(portableThreadLibrary.queueReceipt, {
    reportFailure: false,
  });
  const start = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const checkLocation = useAtomCommand(threadVmControls.checkLocation, { reportFailure: false });
  const reconnect = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  const belongsToAccount =
    launch !== null && launch.accountId === session?.accountId && launch.relayUrl === relayUrl;
  const placement = useThreadMovePlacement(
    source,
    threadId,
    belongsToAccount &&
      ((launch.phase === "moving" &&
        (launch.moveDispatched === true || launch.moveAccepted === true)) ||
        (launch.destination !== undefined && launch.error !== undefined)),
  );
  const move =
    placement?.activeMove?.sourceMessageId === launch?.move.messageId
      ? placement?.activeMove
      : null;
  const entry = queue?.entries.find(
    (item): item is ThreadMoveQueueEntry =>
      item.kind === "move" && item.messageId === launch?.move.messageId,
  );
  const sourceQueueMissingAt = useAtomValue(
    environmentThreadDetails.stateAtom({ environmentId: source, threadId }),
    (state) =>
      launch?.cancelRequested &&
      launch.phase === "moving" &&
      state.status === "live" &&
      Option.isSome(state.data) &&
      !state.data.value.promptQueue?.entries.some(
        (item) => item.messageId === launch.move.messageId,
      )
        ? state.snapshotSequence
        : undefined,
  );
  const sourceCancellingAt = useAtomValue(
    environmentThreadDetails.stateAtom({ environmentId: source, threadId }),
    (state) =>
      launch?.phase === "moving" &&
      state.status === "live" &&
      Option.isSome(state.data) &&
      state.data.value.promptQueue?.entries.some(
        (item) =>
          item.kind === "move" &&
          item.messageId === launch.move.messageId &&
          item.state === "cancelling",
      )
        ? state.snapshotSequence
        : undefined,
  );
  const cancelledAtSource =
    move?.phase === "aborted" && placement?.environmentId === source && !placement.operationId;
  const cancelSequence =
    launch?.cancelCommand?.acceptedSequence ?? launch?.sourceCancellingSequence;
  const queueCancellationFinished =
    cancelSequence !== undefined &&
    sourceQueueMissingAt !== undefined &&
    sourceQueueMissingAt >= cancelSequence &&
    (!placement || (placement.environmentId === source && placement.operationId === null));
  const completed = placement?.lastCompletedMove;
  const confirmedTarget =
    completed?.sourceMessageId === launch?.move.messageId &&
    completed?.sourceEnvironmentId === source &&
    completed?.destinationKind === "vm" &&
    placement?.operationId === null &&
    completed.destinationEnvironmentId === placement.environmentId &&
    completed.sourceGeneration + 1 === placement.generation;
  const repoEligibility = useAtomValue(
    threadVmRepositoryEligibilityAtom(
      belongsToAccount && launch.phase === "verify" && checkoutPath
        ? {
            accountId: launch.accountId,
            environmentId: source,
            threadId,
            projectId: launch.projectId,
            checkoutPath,
            binding: null,
          }
        : null,
    ),
  );
  const [wake, setWake] = useState(0);
  const [cancelledNotice, setCancelledNotice] = useState(false);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [recoveringDraft, setRecoveringDraft] = useState(false);
  const reattachFiles = useRef(new Map<string, File>());
  const pendingReattachment = useRef<string | null>(null);
  const destinationRetryingSince = useRef<number | null>(null);
  const waitingSince = useRef<{ launch: PrivateVmLaunch; since: number } | null>(null);
  const openedDestination = useRef<{
    session: typeof session;
    environmentId: EnvironmentIdType;
    generation: number;
  } | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!launch || !belongsToAccount) return;
    const recovering =
      (launch.phase === "moving" &&
        (confirmedTarget ||
          (launch.cancelRequested &&
            (cancelledAtSource || (!move && queueCancellationFinished))))) ||
      (launch.reattachId !== undefined && pendingReattachment.current === launch.reattachId);
    if (launch.error && !recovering) return;
    let disposed = false;
    let receiptTimer: ReturnType<typeof setTimeout> | undefined;
    const later = () => {
      if (disposed) return;
      if (waitingSince.current?.launch !== launch)
        waitingSince.current = { launch, since: Date.now() };
      if (Date.now() - waitingSince.current.since > PRIVATE_VM_WAIT_LIMIT_MS)
        throw new Error("The private VM is taking longer than expected. Retry to keep waiting.");
      receiptTimer = setTimeout(() => setWake((value) => value + 1), 2000);
    };
    const isCurrent = () =>
      appAtomRegistry.get(managedRelaySessionAtom)?.accountId === launch.accountId &&
      threadMoveRelayUrl() === launch.relayUrl;
    void withPrivateVmLaunchLock(threadId, async () => {
      const current = readPrivateVmLaunch(threadId);
      if (
        disposed ||
        !current ||
        !isCurrent() ||
        current.prompt.commandId !== launch.prompt.commandId ||
        current.phase !== launch.phase ||
        (current.error && !recovering)
      )
        return;
      const save = (update: Partial<PrivateVmLaunch>) => {
        const latest = readPrivateVmLaunch(threadId);
        if (latest?.prompt.commandId === current.prompt.commandId)
          writePrivateVmLaunch(threadId, { ...latest, ...update });
      };
      const cancelled = () => readPrivateVmLaunch(threadId)?.cancelRequested === true;
      const returnToDraft = () => {
        writePrivateVmLaunch(threadId, null);
        if (mounted.current) setCancelledNotice(true);
      };
      const failedMove = (detail: string) => {
        save({
          phase: "verify",
          moveAccepted: false,
          moveDispatched: undefined,
          move: {
            ...current.move,
            commandId: CommandId.make(randomUUID()),
            messageId: MessageId.make(randomUUID()),
            createdAt: new Date().toISOString(),
          },
          error: detail,
        });
      };
      try {
        switch (current.phase) {
          case "create": {
            if (cancelled()) {
              returnToDraft();
              break;
            }
            const previous = commandValue(
              await localReceipt({
                environmentId: source,
                input: {
                  threadId,
                  commandId: current.createCommandId,
                  projectId: current.projectId,
                },
              }),
            );
            if (!isCurrent()) return;
            if (previous.status === "rejected")
              throw new Error(previous.detail ?? "Could not create the thread.");
            if (previous.status === "unknown" && !cancelled()) {
              const { modelSelection, createdAt, runtimeMode, interactionMode } = current.prompt;
              if (!modelSelection) throw new Error("Choose a Codex model first.");
              commandValue(
                await create({
                  environmentId: source,
                  input: {
                    commandId: current.createCommandId,
                    threadId,
                    projectId: current.projectId,
                    title: current.title,
                    modelSelection,
                    runtimeMode,
                    interactionMode,
                    branch: current.branch,
                    worktreePath: null,
                    createdAt,
                  },
                }),
              );
            }
            if (cancelled()) returnToDraft();
            else save({ phase: "verify" });
            break;
          }
          case "verify": {
            if (cancelled()) {
              returnToDraft();
              break;
            }
            if (repoEligibility.waiting || repoEligibility._tag === "Initial") break;
            const blocker = threadVmRepositoryBlocker(repoEligibility);
            if (blocker !== null) throw new Error(blocker);
            save({ phase: "moving" });
            break;
          }
          case "moving": {
            if (confirmedTarget && placement) {
              save({
                phase: "send",
                error: undefined,
                ...(sourceCancellingAt === undefined ? {} : { cancelRequested: true }),
                destination: {
                  environmentId: EnvironmentId.make(placement.environmentId),
                  generation: placement.generation,
                },
              });
              break;
            }
            if (cancelledAtSource) {
              if (cancelled()) returnToDraft();
              else failedMove(placement?.moveFailureDetail ?? "VM setup stopped. Try again.");
              break;
            }
            if (!move && queueCancellationFinished) {
              returnToDraft();
              break;
            }
            if (
              sourceCancellingAt !== undefined &&
              current.sourceCancellingSequence === undefined
            ) {
              save({ cancelRequested: true, sourceCancellingSequence: sourceCancellingAt });
              break;
            }
            if (cancelled() && move) {
              if (move.cancellationBlocker && current.cancelledOperationId === move.operationId)
                throw new Error("Couldn’t confirm cancellation. Check the move status again.");
              if (
                ((move.phase === "aborting" || move.phase === "reopening") &&
                  !move.cancellationBlocker) ||
                move.phase === "committed" ||
                move.phase === "completed" ||
                current.cancelledOperationId === move.operationId
              )
                break;
              if (!isCurrent()) return;
              const cancelledMove = commandValue(
                await cancelActiveMove({
                  accountId: current.accountId,
                  relayUrl: current.relayUrl,
                  threadId,
                  operationId: move.operationId,
                  sourceGeneration: move.sourceGeneration,
                }),
              );
              if (cancelledMove.phase === "aborted") returnToDraft();
              else save({ cancelledOperationId: move.operationId });
              break;
            }
            if (cancelled() && entry && entry.state !== "cancelling" && !current.cancelCommand) {
              save({
                cancelCommand: {
                  commandId: CommandId.make(randomUUID()),
                  messageId: entry.messageId,
                  expectedRevision: entry.revision,
                },
              });
              break;
            }
            const cancellation = current.cancelCommand;
            if (cancellation) {
              if (cancellation.acceptedSequence !== undefined) {
                // Claimed moves acknowledge cancellation before the source reopens.
                if (queueCancellationFinished) returnToDraft();
                break;
              }
              const request = {
                environmentId: source,
                input: { threadId, commandId: cancellation.commandId },
              };
              const portable = commandValue(await receipt(request));
              if (!isCurrent()) return;
              const previous =
                "relay" in portable || portable.status !== "unknown"
                  ? portable
                  : commandValue(
                      await localReceipt({
                        ...request,
                        input: { ...request.input, projectId: current.projectId },
                      }),
                    );
              if (!isCurrent()) return;
              const result =
                "relay" in previous || previous.status !== "unknown"
                  ? previous
                  : commandValue(
                      await cancel({
                        environmentId: source,
                        input: {
                          threadId,
                          commandId: cancellation.commandId,
                          messageId: cancellation.messageId,
                          expectedRevision: cancellation.expectedRevision,
                          createdAt: current.move.createdAt,
                        },
                      }),
                    );
              if (!isCurrent()) return;
              const acknowledgement =
                "relay" in result
                  ? result.relay.commandId === cancellation.commandId
                    ? result.relay.receipt
                    : null
                  : "status" in result
                    ? result
                    : { status: "accepted" as const, sequence: result.sequence };
              if (acknowledgement?.status === "rejected") {
                if (entry && entry.revision !== cancellation.expectedRevision) {
                  save({ cancelCommand: undefined });
                  break;
                }
                throw new Error(acknowledgement.detail ?? "The cancellation request was rejected.");
              }
              if (acknowledgement?.status === "accepted" && acknowledgement.sequence !== undefined)
                save({
                  cancelCommand: { ...cancellation, acceptedSequence: acknowledgement.sequence },
                });
              else later();
              break;
            }
            if (current.moveAccepted) break;
            const previous = commandValue(
              await receipt({
                environmentId: source,
                input: { threadId, commandId: current.move.commandId },
              }),
            );
            if (!isCurrent()) return;
            const outcome = threadCommandAcceptance(previous, current.move.commandId);
            if (outcome.status === "rejected") {
              if (cancelled()) returnToDraft();
              else failedMove(outcome.detail ?? "Could not start the private VM.");
              break;
            }
            if ("relay" in previous && previous.relay.receipt === null) {
              later();
              break;
            }
            if (outcome.status === "unknown") {
              if (cancelled()) {
                if (!current.moveDispatched) {
                  returnToDraft();
                  break;
                }
                // Compete for admission under the original ID. A rejection
                // fences a late enqueue. An accepted move still needs cancellation.
                const withdrawn = await enqueue({
                  environmentId: source,
                  input: { ...current.move, withdrawUnadmitted: true },
                });
                if (!isCurrent()) return;
                const confirmed =
                  withdrawn._tag === "Success"
                    ? withdrawn.value
                    : commandValue(
                        await receipt({
                          environmentId: source,
                          input: { threadId, commandId: current.move.commandId },
                        }),
                      );
                if (!isCurrent()) return;
                if ("relay" in confirmed && confirmed.relay.commandId !== current.move.commandId)
                  throw new Error("Could not confirm the original move’s cancellation.");
                if ("relay" in confirmed && confirmed.relay.receipt === null) {
                  later();
                  break;
                }
                const status =
                  "status" in confirmed || "relay" in confirmed
                    ? threadCommandAcceptance(confirmed).status
                    : "accepted";
                if (status === "rejected") returnToDraft();
                else if (status === "accepted") save({ moveAccepted: true });
                else if (withdrawn._tag === "Failure") throw squashAtomCommandFailure(withdrawn);
                else later();
                break;
              }
              if (sourceSharesMoveIdentity === null || relayLaunchConfiguration.isPending) {
                later();
                break;
              }
              if (!sourceSharesMoveIdentity)
                throw new Error(
                  "Update the source machine’s server before starting a new private VM.",
                );
              const { destination } = current.move;
              if (destination.kind === "vm" && destination.startFrom) {
                if (disposed) break;
                if (!sourceSupportsBranchStart)
                  throw new Error(
                    "Update the source machine’s server to start from a branch, or cancel setup and use your local checkout.",
                  );
                if (
                  !canonicalKey ||
                  !remoteName ||
                  !matchesPrivateVmRepository(destination.startFrom, { canonicalKey, remoteName })
                )
                  throw new Error(
                    "The project’s Git remote changed. Cancel setup and choose a branch again.",
                  );
              }
              if (relayLaunchConfiguration.unavailableReason)
                throw new Error(relayLaunchConfiguration.unavailableReason);
              if (
                destination.kind === "vm" &&
                destination.startFrom &&
                !relayLaunchConfiguration.startFromBranch
              )
                throw new Error(
                  "Update Launchpad Connect to start from a branch, or cancel setup and use your local checkout.",
                );
              if (
                current.move.destination.kind === "vm" &&
                current.move.destination.environmentFileSource !== undefined &&
                !relayLaunchConfiguration.moveEnvironmentFiles
              )
                throw new Error(
                  "Update Launchpad Connect before moving this thread to a private VM.",
                );
              save({ moveDispatched: true });
              const accepted = commandValue(
                await enqueue({ environmentId: source, input: current.move }),
              );
              if (!isCurrent()) return;
              if ("relay" in accepted) {
                if (accepted.relay.commandId !== current.move.commandId)
                  throw new Error("Could not confirm the original private VM move.");
                if (accepted.relay.receipt?.status === "rejected") {
                  if (cancelled()) returnToDraft();
                  else
                    failedMove(accepted.relay.receipt.detail ?? "Could not start the private VM.");
                  break;
                }
                if (accepted.relay.receipt === null) {
                  later();
                  break;
                }
              }
            }
            save({ moveAccepted: true });
            break;
          }
          case "send":
          case "open":
          case "open-draft": {
            if (!current.destination) throw new Error("Could not confirm the private VM location.");
            if (cancelled() && current.phase !== "open-draft") break;
            const destination = current.destination;
            const request = { threadId, title: current.title, expectedPlacement: destination };
            const opened = openedDestination.current;
            let target = { environmentId: destination.environmentId, threadId };
            if (
              opened?.session !== session ||
              opened?.environmentId !== destination.environmentId ||
              opened?.generation !== destination.generation
            ) {
              const result = await openVm(request);
              // A fresh VM can still be setting up or taking its first backup.
              if (
                result._tag === "Failure" &&
                isPortableThreadVmNotReady(squashAtomCommandFailure(result))
              ) {
                later();
                break;
              }
              // Opening refuses paused and saved workspaces. Resolve the
              // relay route for the existing resume and restore controls.
              if (result._tag === "Failure" && isCurrent()) await refreshPlacement({ threadId });
              target = commandValue(result);
            }
            if (!isCurrent() || (cancelled() && current.phase !== "open-draft")) return;
            openedDestination.current = { ...destination, session };
            const retryingSince =
              destinationConnection?.phase === "reconnecting" && destinationConnection.error
                ? (destinationRetryingSince.current ??= Date.now())
                : null;
            if (retryingSince === null) destinationRetryingSince.current = null;
            if (destinationConnection?.phase !== "connected") {
              const blocked =
                destinationConnection?.phase === "error" ||
                destinationConnection?.phase === "unsupported";
              const gaveUp =
                retryingSince !== null &&
                Date.now() - retryingSince > PRIVATE_VM_CONNECTION_GRACE_MS;
              if (blocked || gaveUp) {
                openedDestination.current = null;
                destinationRetryingSince.current = null;
                await refreshPlacement({ threadId });
                throw new Error(
                  blocked
                    ? (destinationConnection?.error ?? "Could not connect to the private VM.")
                    : "The private VM didn’t respond. Retry to keep waiting.",
                );
              }
              later();
              break;
            }
            if (current.phase === "send") {
              const prior = commandValue(
                await receipt({
                  environmentId: target.environmentId,
                  input: { threadId, commandId: current.prompt.commandId },
                }),
              );
              if (!isCurrent() || cancelled()) return;
              if ("relay" in prior) {
                if (prior.relay.receipt?.status === "rejected") {
                  save({
                    promptRejected: true,
                    error: prior.relay.receipt.detail ?? "The VM rejected the first message.",
                  });
                  break;
                }
                if (prior.relay.receipt?.status === "accepted") save({ phase: "open" });
                else later();
                break;
              }
              if (prior.status === "accepted") {
                save({ phase: "open" });
                break;
              }
              if (prior.status === "rejected") {
                save({
                  promptRejected: true,
                  error: prior.detail ?? "The VM rejected the first message.",
                });
                break;
              }
              let prepared = current.preparedPrompt;
              if (!prepared) {
                const attachments = await preparePrivateVmAttachments({
                  sourceEnvironmentId: source,
                  targetEnvironmentId: target.environmentId,
                  commandId: current.prompt.commandId,
                  attachments: current.prompt.message.attachments,
                  fileOverrides: reattachFiles.current,
                });
                if (!isCurrent() || cancelled()) return;
                const ids = new Map(
                  current.prompt.message.attachments.map((file, index) => [
                    file.id,
                    attachments[index]!.id,
                  ]),
                );
                const context = current.prompt.message.context;
                prepared = {
                  ...current.prompt,
                  message: {
                    ...current.prompt.message,
                    attachments,
                    ...(context
                      ? {
                          context: {
                            ...context,
                            records: context.records.map((record) =>
                              "attachmentId" in record
                                ? {
                                    ...record,
                                    attachmentId:
                                      ids.get(record.attachmentId) ?? record.attachmentId,
                                  }
                                : record,
                            ),
                          },
                        }
                      : {}),
                  },
                };
                pendingReattachment.current = null;
                save({ preparedPrompt: prepared, reattachId: undefined, error: undefined });
              }
              if (!mounted.current || !isCurrent() || cancelled()) return;
              const submitted = commandValue(
                await start({
                  environmentId: target.environmentId,
                  input: {
                    ...prepared,
                    expectedAccountId: current.accountId,
                    expectedVmPlacement: destination,
                  },
                }),
              );
              if (!("relay" in submitted)) throw new Error("Could not confirm VM-only delivery.");
              if (submitted.relay.receipt?.status === "rejected")
                save({
                  promptRejected: true,
                  error: submitted.relay.receipt.detail ?? "The VM rejected the first message.",
                });
              else if (submitted.relay.receipt?.status === "accepted") save({ phase: "open" });
              else later();
              break;
            }
            if (!mounted.current || !isCurrent()) return;
            if (current.phase === "open-draft") {
              const moved = await handoffMovedThreadDraft({
                source: { environmentId: source, threadId },
                destination: target,
                recoverFile: recoverMovedDraftFile,
                stillCurrent: () => {
                  const proofs = appAtomRegistry.get(portableThreadPlacementsAtom);
                  const active = proofs?.placements.get(threadId);
                  return (
                    mounted.current &&
                    isCurrent() &&
                    proofs?.session === appAtomRegistry.get(managedRelaySessionAtom) &&
                    proofs?.relayUrl === current.relayUrl &&
                    active?.operationId === null &&
                    active.environmentId === destination.environmentId &&
                    active.generation === destination.generation
                  );
                },
              });
              if (!isCurrent() || !mounted.current) return;
              if (moved.conflict)
                throw new Error("The private VM already has a draft. Both drafts are saved.");
            }
            await navigate({ to: "/$environmentId/$threadId", params: target, replace: true });
            const store = useComposerDraftStore.getState();
            const sourceDraft = store.getDraftIdByRef({ environmentId: source, threadId });
            if (
              sourceDraft &&
              (current.phase === "open" ||
                !composerDraftHasUserContent(store.getComposerDraft(sourceDraft)))
            )
              store.clearDraftThread(sourceDraft);
            writePrivateVmLaunch(threadId, null);
            break;
          }
        }
      } catch (cause) {
        if (current.reattachId === pendingReattachment.current) pendingReattachment.current = null;
        if (isCurrent())
          save({
            error: errorText(cause),
            ...(cause instanceof PrivateVmAttachmentNeedsReattach
              ? { reattachId: cause.attachmentId }
              : {}),
          });
      }
    }).then(
      () => {
        if (!disposed) setSetupError(null);
      },
      (cause) => {
        if (!disposed) setSetupError(errorText(cause));
      },
    );
    return () => {
      disposed = true;
      clearTimeout(receiptTimer);
    };
  }, [
    launch,
    belongsToAccount,
    source,
    threadId,
    repoEligibility,
    placement,
    move,
    cancelledAtSource,
    queueCancellationFinished,
    sourceCancellingAt,
    confirmedTarget,
    entry,
    create,
    enqueue,
    cancel,
    cancelActiveMove,
    localReceipt,
    receipt,
    openVm,
    refreshPlacement,
    sourceSharesMoveIdentity,
    sourceSupportsBranchStart,
    canonicalKey,
    remoteName,
    relayLaunchConfiguration.isPending,
    relayLaunchConfiguration.unavailableReason,
    relayLaunchConfiguration.moveEnvironmentFiles,
    relayLaunchConfiguration.startFromBranch,
    start,
    navigate,
    session,
    destinationConnection?.phase,
    destinationConnection?.error,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A pending relay receipt or a replacement attachment triggers a new read.
    wake,
  ]);

  const requestCancel = () => {
    const current = readPrivateVmLaunch(threadId);
    if (
      !current ||
      !belongsToAccount ||
      current.phase === "send" ||
      current.phase === "open" ||
      current.phase === "open-draft"
    )
      return;
    writePrivateVmLaunch(threadId, {
      ...current,
      cancelRequested: true,
      error: undefined,
    });
  };
  const retry = (file?: File) => {
    const current = readPrivateVmLaunch(threadId);
    if (!current || !belongsToAccount) return;
    if (setupError) {
      setSetupError(null);
      setWake((value) => value + 1);
    }
    if (file && current.reattachId) {
      reattachFiles.current.set(current.reattachId, file);
      pendingReattachment.current = current.reattachId;
      setWake((value) => value + 1);
      return;
    }
    if (current.phase === "verify")
      appAtomRegistry.refresh(
        threadVmRepositoryEligibilityAtom(
          checkoutPath
            ? {
                accountId: current.accountId,
                environmentId: source,
                threadId,
                projectId: current.projectId,
                checkoutPath,
                binding: null,
              }
            : null,
        ),
      );
    if (current.phase === "moving" && current.moveAccepted) {
      void checkLocation({
        environmentId: source,
        threadId,
        accountId: current.accountId,
        relayUrl: current.relayUrl,
      });
    }
    if (current.phase === "moving" && !current.moveAccepted)
      threadVmControls.refresh(appAtomRegistry, source, threadId);
    if (current.destination) {
      openedDestination.current = null;
      if (destinationConnection?.phase !== "connected")
        void reconnect(current.destination.environmentId);
    }
    const nextCommandId = current.promptRejected
      ? CommandId.make(randomUUID())
      : current.prompt.commandId;
    writePrivateVmLaunch(threadId, {
      ...current,
      error: undefined,
      reattachId: undefined,
      promptRejected: undefined,
      cancelledOperationId: undefined,
      prompt: { ...current.prompt, commandId: nextCommandId },
      // A definitive rejection allows a fresh attempt and fresh upload IDs.
      // With an uncertain outcome the original wire payload remains immutable.
      ...(current.promptRejected ? { preparedPrompt: undefined } : {}),
      ...(current.phase === "send" && current.cancelRequested
        ? { phase: "open-draft" as const }
        : {}),
    });
  };

  const recoverDraft = async () => {
    if (!belongsToAccount || recoveringDraft) return;
    setRecoveringDraft(true);
    try {
      await withPrivateVmLaunchLock(threadId, async () => {
        const current = readPrivateVmLaunch(threadId);
        const ownerSession = appAtomRegistry.get(managedRelaySessionAtom);
        const isCurrent = () =>
          current !== null &&
          ownerSession?.accountId === current.accountId &&
          appAtomRegistry.get(managedRelaySessionAtom) === ownerSession &&
          threadMoveRelayUrl() === current.relayUrl;
        if (!current || !isCurrent()) return;
        try {
          const latest = commandValue(await refreshPlacement({ threadId }));
          if (!isCurrent()) return;
          const editUnsentDraft =
            current.phase === "send" &&
            current.reattachId !== undefined &&
            current.preparedPrompt === undefined &&
            latest?.operationId === null &&
            current.destination?.environmentId === latest.environmentId &&
            current.destination.generation === latest.generation;
          if (!latest || (!editUnsentDraft && !changedLaunchPlacement(current, latest)))
            throw new Error("Wait for the thread’s current workspace to finish reopening.");
          const previous = commandValue(
            await readRelayReceipt({ threadId, commandId: current.prompt.commandId }),
          );
          if (!isCurrent()) return;
          if (previous && !previous.receipt)
            throw new Error(
              "The first message isn’t confirmed yet. Check again before opening the draft.",
            );
          openedDestination.current = null;
          writePrivateVmLaunch(threadId, {
            ...current,
            phase:
              current.phase === "open" || previous?.receipt?.status === "accepted"
                ? "open"
                : "open-draft",
            destination: {
              environmentId: EnvironmentId.make(latest.environmentId),
              generation: latest.generation,
            },
            cancelRequested: false,
            error: undefined,
            reattachId: undefined,
          });
        } catch (cause) {
          if (isCurrent()) writePrivateVmLaunch(threadId, { ...current, error: errorText(cause) });
        }
      });
    } finally {
      if (mounted.current) setRecoveringDraft(false);
    }
  };

  const hasChangedPlacement = belongsToAccount && changedLaunchPlacement(launch, placement);
  return {
    launch,
    placement,
    move,
    entry,
    belongsToAccount,
    requestCancel,
    retry,
    recoverDraft,
    recoveringDraft,
    hasChangedPlacement,
    recoveryEnvironmentId:
      belongsToAccount && launch.error && launch.destination && placement
        ? EnvironmentId.make(placement.environmentId)
        : null,
    cancelledNotice,
    setupError,
    connectingToVm: destinationConnection?.phase !== "connected",
  };
}

export function PrivateVmStartupPanel({
  startup,
  threadId,
}: {
  startup: ReturnType<typeof usePrivateVmStartup>;
  threadId: ThreadId;
}) {
  const {
    launch,
    belongsToAccount,
    move,
    entry,
    placement,
    requestCancel,
    retry,
    connectingToVm,
    recoverDraft,
    recoveringDraft,
    hasChangedPlacement,
    recoveryEnvironmentId,
  } = startup;
  if (!launch) return null;
  const error = launch.error ?? startup.setupError;
  if (!belongsToAccount)
    return (
      <p role="status" className="rounded-xl border border-border bg-card p-4 text-sm">
        Sign in to the original Launchpad Connect account to continue VM setup.
      </p>
    );
  const cancelling =
    launch.cancelRequested && launch.phase !== "send" && launch.phase !== "open-draft";
  const committedDuringCancel = launch.cancelRequested && launch.phase === "send";
  const file = launch.prompt.message.attachments.find(
    (attachment) => attachment.id === launch.reattachId,
  );
  const canCancel =
    launch.phase !== "send" &&
    launch.phase !== "open" &&
    launch.phase !== "open-draft" &&
    !cancelling;
  const showMoveProgress = launch.phase === "moving" && (move || entry);
  const startFrom =
    launch.move.destination.kind === "vm" ? launch.move.destination.startFrom : undefined;
  return (
    <section aria-label="Private VM setup" className="space-y-2">
      <div className="ml-auto w-fit max-w-[85%] rounded-2xl bg-muted px-4 py-2 text-sm">
        <p className="line-clamp-4 break-words whitespace-pre-wrap">{launch.prompt.message.text}</p>
        <p className="mt-1 text-xs text-muted-foreground">
          {launch.phase === "open"
            ? "First message · sent"
            : launch.phase === "open-draft"
              ? "First message · draft"
              : "First message · waiting for VM"}
        </p>
        {startFrom ? (
          <p className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
            <GitBranchIcon aria-hidden className="size-3 shrink-0" />
            <span className="min-w-0 truncate">{privateVmStartLabel(startFrom)}</span>
          </p>
        ) : null}
      </div>
      {showMoveProgress ? (
        <ThreadMoveQueueItem
          environmentId={launch.sourceEnvironmentId}
          threadId={threadId}
          entry={entry}
          placement={placement}
          setupCancellation={{
            label: cancelling ? "Cancelling…" : "Cancel setup",
            pending: Boolean(cancelling),
            onPress: requestCancel,
          }}
        />
      ) : null}
      {recoveryEnvironmentId && (
        <ThreadVmControlsProvider environmentId={recoveryEnvironmentId} threadId={threadId}>
          <ThreadVmNotice />
        </ThreadVmControlsProvider>
      )}
      {(!showMoveProgress || error || hasChangedPlacement) && (
        <div className="flex flex-wrap items-start gap-3 rounded-xl border border-border bg-card p-3 text-sm">
          <CloudIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <p className="font-medium" role="status">
              {committedDuringCancel
                ? "Private VM is ready"
                : cancelling
                  ? "Cancelling setup…"
                  : error
                    ? "Couldn’t start the chat"
                    : launch.phase === "open" || launch.phase === "open-draft"
                      ? "Opening chat…"
                      : launch.phase === "send"
                        ? connectingToVm
                          ? "Connecting to private VM…"
                          : "Sending first message…"
                        : "Preparing VM…"}
            </p>
            {error && (
              <p role="alert" className="mt-1 break-words text-destructive">
                {error}
              </p>
            )}
            {committedDuringCancel && (
              <p className="mt-1 text-muted-foreground">
                Setup finished before the cancellation was confirmed. Your message is still waiting.
              </p>
            )}
            {hasChangedPlacement && (
              <p className="mt-1 text-muted-foreground">
                The thread has a new workspace. Open it to see your message or recover your draft.
              </p>
            )}
            {file && !hasChangedPlacement && (
              <label className="mt-2 block text-xs text-muted-foreground">
                Reattach {file.name}
                <Input
                  type="file"
                  className="mt-1"
                  onChange={(event) => {
                    const replacement = event.currentTarget.files?.[0];
                    event.currentTarget.value = "";
                    if (replacement) retry(replacement);
                  }}
                />
              </label>
            )}
          </div>
          {canCancel && !showMoveProgress && (
            <Button size="xs" variant="ghost-muted" onClick={requestCancel}>
              Cancel setup
            </Button>
          )}
          {hasChangedPlacement ? (
            <Button
              size="xs"
              variant="secondary"
              disabled={recoveringDraft}
              onClick={() => void recoverDraft()}
            >
              {recoveringDraft ? "Checking first message…" : "Open current workspace"}
            </Button>
          ) : file ? (
            <Button
              size="xs"
              variant="secondary"
              disabled={recoveringDraft}
              onClick={() => void recoverDraft()}
            >
              Edit draft in VM
            </Button>
          ) : (
            (error || committedDuringCancel) && (
              <Button size="xs" variant="secondary" onClick={() => retry()}>
                {committedDuringCancel ? "Open draft in VM" : "Retry"}
              </Button>
            )
          )}
        </div>
      )}
    </section>
  );
}
