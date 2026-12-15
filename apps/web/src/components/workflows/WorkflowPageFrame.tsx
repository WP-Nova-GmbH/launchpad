import type { ReactNode } from "react";
import { WorkspacePageContainer, type WorkspacePageWidth } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { isElectron } from "../../env";
import { cn } from "../../lib/utils";

export function WorkflowPageFrame({
  children,
  contentClassName,
  width = "wide",
  aside,
}: {
  children: ReactNode;
  contentClassName?: string | undefined;
  width?: Extract<WorkspacePageWidth, "wide" | "full">;
  aside?: ReactNode;
}) {
  const content = (
    <div className="min-h-0 min-w-0 flex-1 overflow-y-auto scrollbar-gutter-stable">
      <WorkspacePageContainer
        width={width}
        className={cn("md:ps-(--workflow-page-gutter)", contentClassName)}
      >
        {children}
      </WorkspacePageContainer>
    </div>
  );
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col md:[--workflow-page-gutter:--spacing(12)] md:[[data-sidebar-state=collapsed]_&]:[--workflow-page-gutter:max(--spacing(12),var(--workspace-titlebar-content-left))]">
      <WorkspacePageHeader
        electron={isElectron}
        className="md:scrollbar-gutter-stable md:overflow-hidden md:[--workspace-gutter-start:0px] md:[--workspace-gutter-end:0px] md:[--workspace-titlebar-content-left:0px]"
      >
        <h1
          className={cn(
            "text-sm font-medium md:ps-(--workflow-page-gutter)",
            width === "wide" &&
              "md:ms-[max(0px,calc((100%_+_var(--workspace-native-controls-inset)_-_var(--container-5xl))/2))]",
          )}
        >
          Workflows
        </h1>
      </WorkspacePageHeader>
      {aside ? (
        <div className="flex min-h-0 flex-1">
          {content}
          {aside}
        </div>
      ) : (
        content
      )}
    </div>
  );
}
