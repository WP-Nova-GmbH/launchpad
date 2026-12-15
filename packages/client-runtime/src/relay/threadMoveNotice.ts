export type ThreadMoveNoticeDestination =
  | { readonly kind: "vm" }
  | { readonly kind: "environment"; readonly machine: string };

export function threadMoveNotice(input: {
  readonly driver: string | undefined;
  readonly hasTurns: boolean;
  readonly destination: ThreadMoveNoticeDestination;
}): string | null {
  if (input.driver !== "claudeAgent" || !input.hasTurns) return null;
  return input.destination.kind === "vm"
    ? "This thread continues on your organization’s Claude gateway. Your own Claude login isn’t used in the VM."
    : `This thread continues with the Claude login on ${input.destination.machine}.`;
}
