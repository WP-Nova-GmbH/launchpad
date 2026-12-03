import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadMoveEnqueueCommand,
  ThreadTurnStartCommand,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useMemo, useSyncExternalStore } from "react";

const PrivateVmLaunch = Schema.Struct({
  accountId: Schema.String,
  relayUrl: Schema.String,
  sourceEnvironmentId: EnvironmentId,
  projectId: ProjectId,
  branch: Schema.NullOr(Schema.String),
  title: Schema.String,
  createCommandId: CommandId,
  move: ThreadMoveEnqueueCommand,
  prompt: ThreadTurnStartCommand,
  phase: Schema.Literals(["create", "verify", "moving", "send", "open", "open-draft"]),
  moveAccepted: Schema.optionalKey(Schema.Boolean),
  moveDispatched: Schema.optional(Schema.Boolean),
  cancelRequested: Schema.optionalKey(Schema.Boolean),
  sourceCancellingSequence: Schema.optionalKey(Schema.Number),
  cancelledOperationId: Schema.optional(Schema.String),
  cancelCommand: Schema.optional(
    Schema.Struct({
      commandId: CommandId,
      messageId: MessageId,
      expectedRevision: Schema.Number,
      acceptedSequence: Schema.optionalKey(Schema.Number),
    }),
  ),
  destination: Schema.optionalKey(
    Schema.Struct({ environmentId: EnvironmentId, generation: Schema.Number }),
  ),
  preparedPrompt: Schema.optional(ThreadTurnStartCommand),
  promptRejected: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.String),
  reattachId: Schema.optional(Schema.String),
});
export type PrivateVmLaunch = typeof PrivateVmLaunch.Type;
const storedLaunch = Schema.fromJsonString(PrivateVmLaunch);
const decode = Schema.decodeUnknownOption(storedLaunch);
const encode = Schema.encodeSync(storedLaunch);
const changed = "launchpad-private-vm-launch-changed";

const key = (threadId: string) => `launchpad.private-vm-launch:${threadId}`;

function decodeLaunch(raw: string | null): PrivateVmLaunch | null {
  if (raw === null) return null;
  const parsed = decode(raw);
  return parsed._tag === "Some" ? parsed.value : null;
}

export function readPrivateVmLaunch(threadId: string): PrivateVmLaunch | null {
  return decodeLaunch(readStoredLaunch(threadId));
}

function readStoredLaunch(threadId: string): string | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage.getItem(key(threadId));
  } catch {
    return null;
  }
}

export function writePrivateVmLaunch(threadId: string, launch: PrivateVmLaunch | null): void {
  if (launch) window.localStorage.setItem(key(threadId), encode(launch));
  else window.localStorage.removeItem(key(threadId));
  window.dispatchEvent(new Event(changed));
}

/** Every retry reads the saved command IDs under the same lock as the original send. */
export async function withPrivateVmLaunchLock<A>(threadId: string, action: () => Promise<A>) {
  if (!navigator.locks)
    throw new Error("Open Launchpad in the desktop app or a browser that supports saved VM setup.");
  return navigator.locks.request(key(threadId), action);
}

function subscribe(notify: () => void) {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(changed, notify);
  window.addEventListener("storage", notify);
  return () => {
    window.removeEventListener(changed, notify);
    window.removeEventListener("storage", notify);
  };
}

const subscribeInactive = () => () => undefined;

export function usePrivateVmLaunch(threadId: string | null): PrivateVmLaunch | null {
  const raw = useSyncExternalStore(
    threadId === null ? subscribeInactive : subscribe,
    () => (threadId ? readStoredLaunch(threadId) : null),
    () => null,
  );
  return useMemo(() => decodeLaunch(raw), [raw]);
}
