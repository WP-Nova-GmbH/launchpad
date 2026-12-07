import type { ReactNode } from "react";
import { WorkflowAlert } from "./WorkflowAlert";
import { RefreshCwIcon } from "lucide-react";
import { ClerkFailed, ClerkLoaded, ClerkLoading, useAuth } from "@clerk/react";
import { useNavigate, useParams, useRouter } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { RelayRepositoryId } from "@t3tools/contracts/relay";
import {
  workflowSessionKey,
  clearWorkflowScope,
  type WorkflowScope,
} from "@t3tools/client-runtime/relay/workflow-session";
import { hasCloudPublicConfig } from "../../cloud/publicConfig";
import { useManagedRelayOrganizationCatalog } from "../../cloud/managedRelayState";
import { useT3ConnectAuthPrompt } from "../clerk/useT3ConnectAuthPrompt";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { WorkspacePageContainer, type WorkspacePageWidth } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import { searchableSetting } from "../settings/settingsSearch";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { WorkflowJob } from "./WorkflowJob";
import { BoardPage } from "../boards/BoardPage";
import { RepositoryLandingChooser } from "../boards/RepositoryLanding";

type WorkflowView = "board" | "job";

function WorkflowPageFrame({
  children,
  contentClassName,
  width = "wide",
}: {
  children: ReactNode;
  contentClassName?: string | undefined;
  width?: Extract<WorkspacePageWidth, "wide" | "full">;
}) {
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
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-stable">
        <WorkspacePageContainer
          width={width}
          className={cn("md:ps-(--workflow-page-gutter)", contentClassName)}
        >
          {children}
        </WorkspacePageContainer>
      </div>
    </div>
  );
}

function WorkflowPageLoading() {
  return (
    <WorkflowPageFrame contentClassName="min-h-full items-center justify-center">
      <Spinner />
    </WorkflowPageFrame>
  );
}

export function WorkflowsPage({ view }: { view: WorkflowView }) {
  return hasCloudPublicConfig() ? (
    <>
      <ClerkLoading>
        <WorkflowPageLoading />
      </ClerkLoading>
      <ClerkFailed>
        <WorkflowNotice
          title="Could not load Launchpad Connect sign-in"
          message="Reload Launchpad to try again."
          actions={
            <Button variant="outline" onClick={() => window.location.reload()}>
              Retry
            </Button>
          }
        />
      </ClerkFailed>
      <ClerkLoaded>
        <ConfiguredWorkflowsPage view={view} />
      </ClerkLoaded>
    </>
  ) : (
    <WorkflowNotice
      title="Workflows unavailable"
      message="Launchpad Connect is not configured."
      variant="info"
    />
  );
}

function WorkflowNotice({
  title,
  message,
  actions,
  variant = "error",
}: {
  title: string;
  message: string;
  actions?: ReactNode;
  variant?: "error" | "warning" | "info";
}) {
  const navigate = useNavigate();
  return (
    <WorkflowPageFrame>
      <WorkflowAlert
        title={title}
        variant={variant}
        actions={
          actions ?? (
            <Button variant="outline" onClick={() => navigate({ to: "/" })}>
              Back to projects
            </Button>
          )
        }
      >
        {message}
      </WorkflowAlert>
    </WorkflowPageFrame>
  );
}

function ConfiguredWorkflowsPage({ view }: { view: WorkflowView }) {
  const { isLoaded, isSignedIn, userId } = useAuth();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();
  const catalog = useManagedRelayOrganizationCatalog({ allowMissingProjects: true });
  const { refresh: refreshCatalog } = catalog;
  const navigate = useNavigate();
  const router = useRouter();
  const params = useParams({ strict: false });
  const repositoryId = "repositoryId" in params ? params.repositoryId : undefined;
  const jobId = "jobId" in params ? params.jobId : undefined;
  const [accessAttempt, setAccessAttempt] = useState(0);
  const selection = useMemo(
    () => ({ accountId: catalog.accountId, repositoryId, accessAttempt }),
    [catalog.accountId, repositoryId, accessAttempt],
  );
  const [checkedSelection, setCheckedSelection] = useState<typeof selection | null>(null);
  useEffect(() => {
    let current = true;
    void refreshCatalog().then(() => {
      if (current) setCheckedSelection(selection);
    });
    return () => {
      current = false;
    };
  }, [selection, refreshCatalog]);
  const entry = catalog.data?.repositories.find(
    (entry) => entry.repository.repositoryId === repositoryId,
  );
  const retryOnJobNavigation =
    view === "job" && checkedSelection === selection && (!entry || !!catalog.error);
  useEffect(() => {
    if (!retryOnJobNavigation) return;
    return router.subscribe("onBeforeNavigate", ({ toLocation }) => {
      const { routeParams } = router.getMatchedRoutes(toLocation.pathname);
      if (routeParams.repositoryId === repositoryId && routeParams.jobId) {
        setAccessAttempt((attempt) => attempt + 1);
      }
    });
  }, [retryOnJobNavigation, repositoryId, router]);
  const emptyChooser = !repositoryId && catalog.data?.repositories.length === 0;
  const checkingAccess = !!repositoryId && (!entry || view === "job");
  if (
    !isLoaded ||
    (isSignedIn &&
      (catalog.accountId !== userId ||
        (checkingAccess && checkedSelection !== selection) ||
        (catalog.isPending && (!catalog.data || emptyChooser || (repositoryId && !entry)))))
  )
    return <WorkflowPageLoading />;
  if (!isSignedIn || !userId)
    return (
      <WorkflowNotice
        title="Sign in to use workflows"
        variant="info"
        message="Sign in to Launchpad Connect to manage repository workflows."
        actions={<Button onClick={() => openAuthPrompt()}>Sign in</Button>}
      />
    );
  if (!catalog.data || (catalog.error && (emptyChooser || checkingAccess)))
    return (
      <WorkflowNotice
        title={catalog.error ? "Could not load repositories" : "Organization required"}
        variant={catalog.error ? "error" : "info"}
        message={catalog.error ?? "Join or create an organization to use repository workflows."}
        actions={
          <>
            <Button variant="outline" onClick={catalog.refresh}>
              <RefreshCwIcon aria-hidden />
              Refresh
            </Button>
            <Button variant="ghost" onClick={() => navigate({ to: "/settings/organization" })}>
              Organization settings
            </Button>
          </>
        }
      />
    );
  if (repositoryId && !entry)
    return (
      <UnavailableWorkflowRepository
        scope={{
          accountId: userId,
          organizationId: catalog.data.membership.organization.organizationId,
          repositoryId: RelayRepositoryId.make(repositoryId),
        }}
      />
    );
  if (!entry)
    return (
      <WorkflowPageFrame>
        <RepositoryLandingChooser
          key={catalog.data.membership.organization.organizationId}
          repositories={catalog.data.repositories}
          canManageRepositories={catalog.data.membership.role === "admin"}
          onManageRepositories={() => {
            void navigate({
              to: "/settings/organization",
              hash: searchableSetting("organization-repositories").id,
            });
          }}
        />
      </WorkflowPageFrame>
    );
  const scope = {
    accountId: userId,
    organizationId: entry.repository.organizationId,
    repositoryId: entry.repository.repositoryId,
  };
  const { membership } = catalog.data;
  const organizationAdmin =
    membership.userId === scope.accountId &&
    membership.organization.organizationId === scope.organizationId &&
    membership.role === "admin";
  if (view === "job" && jobId)
    return (
      <WorkflowPageFrame>
        <WorkflowJob
          key={workflowSessionKey(scope, "repository")}
          repositoryName={entry.repository.name}
          scope={scope}
          jobId={jobId}
          canConfigure={membership.role === "admin" || entry.role === "maintainer"}
          organizationAdmin={organizationAdmin}
          refreshCatalog={refreshCatalog}
        />
      </WorkflowPageFrame>
    );
  return (
    <WorkflowPageFrame width="full" contentClassName="gap-3 md:pt-3">
      <BoardPage
        key={workflowSessionKey(scope, "board")}
        scope={scope}
        entry={entry}
        repositories={catalog.data.repositories}
        organizationAdmin={organizationAdmin}
      />
    </WorkflowPageFrame>
  );
}

function UnavailableWorkflowRepository({ scope }: { scope: WorkflowScope }) {
  const { accountId, organizationId, repositoryId } = scope;
  const navigate = useNavigate();
  useEffect(() => {
    clearWorkflowScope(appAtomRegistry, { accountId, organizationId, repositoryId });
  }, [accountId, organizationId, repositoryId]);
  return (
    <WorkflowNotice
      title="Repository unavailable"
      message="This repository is unavailable or you no longer have access."
      actions={
        <>
          <Button variant="outline" onClick={() => navigate({ to: "/workflows" })}>
            Choose a repository
          </Button>
          <Button variant="ghost" onClick={() => navigate({ to: "/settings/organization" })}>
            Organization settings
          </Button>
        </>
      }
    />
  );
}
