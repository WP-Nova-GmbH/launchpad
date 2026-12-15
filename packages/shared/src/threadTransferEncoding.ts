import type {
  ThreadTransferEncodingPolicy,
  ThreadTransferFormat,
} from "@t3tools/contracts/threadTransferFormat";

export const THREAD_TRANSFER_SUPPORTED_FORMATS = [
  "launchpad-thread-chunks-v1",
  "launchpad-thread-chunks-v2",
] as const satisfies readonly ThreadTransferFormat[];

export const GIT_BACKED_WORKSPACE_TRANSFER_FORMAT = "launchpad-workspace-git-v3";
export const THREAD_TRANSFER_GIT_BACKED_FORMATS = [
  ...THREAD_TRANSFER_SUPPORTED_FORMATS,
  GIT_BACKED_WORKSPACE_TRANSFER_FORMAT,
] as const satisfies readonly ThreadTransferFormat[];

export const THIN_WORKSPACE_TRANSFER_FORMAT = "launchpad-workspace-git-thin-v4";
export const THREAD_TRANSFER_THIN_FORMATS = [
  ...THREAD_TRANSFER_GIT_BACKED_FORMATS,
  THIN_WORKSPACE_TRANSFER_FORMAT,
] as const satisfies readonly ThreadTransferFormat[];

/** Missing capability claims are legacy support; an unfinished enrollment stays unknown at its caller. */
export function normalizeThreadTransferFormats(
  formats?: readonly ThreadTransferFormat[] | null,
): readonly ThreadTransferFormat[] {
  if (formats == null) return ["launchpad-thread-chunks-v1"];
  if (THREAD_TRANSFER_THIN_FORMATS.every((format) => formats.includes(format)))
    return THREAD_TRANSFER_THIN_FORMATS;
  if (THREAD_TRANSFER_GIT_BACKED_FORMATS.every((format) => formats.includes(format)))
    return THREAD_TRANSFER_GIT_BACKED_FORMATS;
  return THREAD_TRANSFER_SUPPORTED_FORMATS.filter((format) => formats.includes(format));
}

/** Git-backed workspace files use the existing v2 chunk envelope. */
export const threadTransferFormatForPolicy = (
  policy: ThreadTransferEncodingPolicy,
): ThreadTransferFormat =>
  policy === "v1-64MiB" ? "launchpad-thread-chunks-v1" : "launchpad-thread-chunks-v2";

export const threadTransferPolicyForFormat = (
  format: ThreadTransferFormat,
): ThreadTransferEncodingPolicy => {
  switch (format) {
    case "launchpad-thread-chunks-v1":
      return "v1-64MiB";
    case "launchpad-thread-chunks-v2":
      return "workspace-raw-v2-8MiB";
    case GIT_BACKED_WORKSPACE_TRANSFER_FORMAT:
      return "workspace-git-v3-8MiB";
    case THIN_WORKSPACE_TRANSFER_FORMAT:
      return "workspace-git-thin-v4-8MiB";
  }
};
