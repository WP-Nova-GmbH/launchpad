import { act, type PropsWithChildren } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId, type ThreadWorkflowJob } from "@t3tools/contracts";
import { RelayRepositoryId } from "@t3tools/contracts/relay";
import type { RepositoryWorkflowJob } from "@t3tools/contracts/workflows";
import type { WorkflowResultOrigin } from "@t3tools/client-runtime/relay/workflow-result";
import {
  emptyWorkflowJobRead,
  workflowJobReadAtom,
  workflowSessionKey,
} from "@t3tools/client-runtime/relay/workflow-session";
import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { useWorkflowConversation, WorkflowConversationHeader } from "./WorkflowNavigation";

vi.mock("../../state/workflowVmFollowUp", () => ({ pushWorkflowVmFollowUp: "follow-up-push" }));
const fixture = vi.hoisted(() => ({
  origin: undefined as WorkflowResultOrigin | undefined,
  push: vi.fn(),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => fixture.push }));
vi.mock("../../cloud/publicConfig", () => ({ hasCloudPublicConfig: () => true }));
vi.mock("../../cloud/managedRelayState", () => ({
  useManagedRelayOrganizationCatalog: () => ({
    data: {
      membership: {
        userId: origin.accountId,
        organization: { organizationId: origin.organizationId },
        role: "member",
      },
      repositories: [{ repository: { ...fixture.origin, name: "repository" } }],
    },
  }),
}));
vi.mock("./workflowState", () => ({
  WORKFLOW_REVIEW_ANCHOR: "workflow-review",
  workflowError: (cause: Error) => cause.message,
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ hash, children }: PropsWithChildren<{ hash: string }>) => (
    <a href={`#${hash}`}>{children}</a>
  ),
}));

const checkpoint = { checkpointId: "review", turnId: "saved-turn", checkpointTurnCount: 3 };
const origin = {
  accountId: "account",
  organizationId: "organization",
  repositoryId: RelayRepositoryId.make("repository"),
  jobId: "run",
  threadId: ThreadId.make("workflow:run"),
};
const review = {
  jobId: origin.jobId,
  repositoryId: origin.repositoryId,
  workflowId: "workflow",
  runtime: { kind: "vm", threadId: origin.threadId },
  instruction: "Review changes",
  status: "awaiting_review",
  detail: null,
  workflow: null,
  progress: {
    revision: 1,
    status: "awaiting_review",
    threadId: origin.threadId,
    detail: null,
    checkpoint: { ...checkpoint, checkpointRef: "ref" },
  },
  createdAt: "2026-11-19",
  updatedAt: "2026-11-19",
} satisfies RepositoryWorkflowJob;

function Header({ threadJob }: { threadJob: typeof ThreadWorkflowJob.Type | null | undefined }) {
  const generation = fixture.origin?.workflowVmFollowUpGeneration;
  const conversation = useWorkflowConversation({
    environmentId: EnvironmentId.make("vm"),
    origin: fixture.origin ?? null,
    threadId: origin.threadId,
    threadTitle: "Run",
    threadJob,
    followUp: generation !== undefined,
    capabilities:
      generation === undefined
        ? undefined
        : {
            repositoryIdentity: true,
            workflowVmFollowUp: { threadId: origin.threadId, generation },
          },
  });
  return conversation ? <WorkflowConversationHeader conversation={conversation} /> : null;
}

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.origin = origin;
  fixture.push.mockReset();
});
afterEach(async () => {
  await act(async () => renderer?.unmount());
  vi.unstubAllGlobals();
});

async function mountHeader(job: RepositoryWorkflowJob | null, status: string | null) {
  const key = workflowSessionKey(origin, origin.jobId);
  appAtomRegistry.set(workflowJobReadAtom, {
    accountId: origin.accountId,
    activeKey: key,
    sequence: 1,
    jobs: { [key]: { ...emptyWorkflowJobRead, job } },
  });
  await act(async () => {
    renderer = create(
      <AppAtomRegistryProvider>
        <Header
          threadJob={
            status ? { jobId: origin.jobId, repositoryId: origin.repositoryId, status } : null
          }
        />
      </AppAtomRegistryProvider>,
    );
  });
}

const laterTurn = {
  ...review,
  progress: {
    ...review.progress,
    checkpoint: { ...review.progress.checkpoint, turnId: "new-turn" },
  },
} satisfies RepositoryWorkflowJob;

it.each([
  {
    case: "a review visit",
    origin: { ...origin, reviewCheckpoint: checkpoint, reviewVisitId: "visit" },
    job: review,
    title: "Review checkpoint",
    returning: true,
  },
  {
    case: "the current saved diff",
    origin: { ...origin, workflowVmResultReader: true as const, savedDiffCheckpoint: checkpoint },
    job: review,
    title: "Saved checkpoint",
    returning: false,
  },
  {
    case: "an earlier saved diff",
    origin: { ...origin, workflowVmResultReader: true as const, savedDiffCheckpoint: checkpoint },
    job: laterTurn,
    title: "Earlier checkpoint",
    returning: false,
  },
  {
    case: "a conversation",
    origin: { ...origin, workflowVmResultReader: true as const },
    job: review,
    title: null,
    returning: false,
  },
])("links back to the right place for $case", async ({ origin, job, title, returning }) => {
  fixture.origin = origin;
  await mountHeader(job, job.status);
  const titles = new Set(["Review checkpoint", "Saved checkpoint", "Earlier checkpoint"]);
  const shown = renderer!.root
    .findAllByType("span")
    .flatMap((span) => span.children)
    .filter((child) => typeof child === "string" && titles.has(child));
  expect(shown).toEqual(title ? [title] : []);
  const link = renderer!.root.findByType("a");
  expect(link.children).toContain(returning ? "Return to review" : "Back to run");
  expect(link.props.href).toBe(returning ? "#workflow-review" : "#");
});

it("checks the same push and shows a conflict even when the receipt has no detail", async () => {
  fixture.origin = { ...origin, workflowVmFollowUpGeneration: 3 };
  const receipt = { operationId: "receipt", branch: "launchpad/run", detail: null };
  fixture.push
    .mockResolvedValueOnce({ _tag: "Success", value: { ...receipt, status: "pending" } })
    .mockResolvedValueOnce({ _tag: "Success", value: { ...receipt, status: "conflict" } });
  await mountHeader(null, "done");

  const click = (label: string) =>
    act(async () => {
      const button = renderer!.root
        .findAllByType("button")
        .find((node) => node.children.includes(label));
      expect(button).toBeDefined();
      button!.props.onClick();
    });
  await click("Push");
  await click("Check push");

  expect(fixture.push.mock.calls[1]?.[0].input.operationId).toBe("receipt");
  expect(renderer!.root.findByProps({ role: "alert" }).children).toContain(
    "The workflow branch changed on GitHub.",
  );
});

it("offers no Push for a card conversation, even before its job loads", async () => {
  fixture.origin = { ...origin, workflowVmFollowUpGeneration: 3, cardId: "card" };
  await mountHeader(null, "awaiting_review");
  const labels = renderer!.root.findAllByType("button").flatMap((button) => button.children);
  expect(labels).not.toContain("Push");
});
