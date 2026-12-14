import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts";

const THREAD_TRANSFER_DRIVERS = ["codex", "claudeAgent"] as const;
export type ThreadTransferDriver = (typeof THREAD_TRANSFER_DRIVERS)[number];

export const threadTransferDriver = (driverKind: string): ThreadTransferDriver | undefined =>
  THREAD_TRANSFER_DRIVERS.find((driver) => driver === driverKind);

export const isThreadVmInstance = (instanceId: ProviderInstanceId | string) =>
  THREAD_TRANSFER_DRIVERS.some(
    (driver) => defaultInstanceIdForDriver(ProviderDriverKind.make(driver)) === instanceId,
  );

export const canTransferInstance = (
  instance: { readonly driverKind: string; readonly instanceId: string } | undefined,
  destination: "vm" | "machine",
) =>
  instance !== undefined &&
  threadTransferDriver(instance.driverKind) !== undefined &&
  (destination === "machine" || isThreadVmInstance(instance.instanceId));
