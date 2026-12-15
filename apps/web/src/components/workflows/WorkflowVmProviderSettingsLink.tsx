import { Link } from "@tanstack/react-router";
import { Settings2Icon } from "lucide-react";
import type { Ref } from "react";
import { searchableSetting } from "../settings/settingsSearch";
import { Button } from "../ui/button";

export type WorkflowVmProviderWait = "waiting_codex" | "waiting_claude";

export const isWorkflowVmProviderWait = (
  state: string | undefined,
): state is WorkflowVmProviderWait => state === "waiting_codex" || state === "waiting_claude";

export function WorkflowVmProviderSettingsLink({
  waiting,
  linkRef,
}: {
  waiting: WorkflowVmProviderWait;
  linkRef?: Ref<HTMLAnchorElement>;
}) {
  const claude = waiting === "waiting_claude";
  return (
    <Button
      variant="outline"
      size="sm"
      render={
        <Link
          ref={linkRef}
          to="/settings/organization"
          hash={searchableSetting(claude ? "organization-claude-vms" : "organization-codex-vms").id}
        />
      }
    >
      <Settings2Icon aria-hidden />
      {claude ? "Open Claude for VMs" : "Open Codex for VMs"}
    </Button>
  );
}
