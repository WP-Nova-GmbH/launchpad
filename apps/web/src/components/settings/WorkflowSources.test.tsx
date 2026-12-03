import * as Schema from "effect/Schema";
import type { WorkflowAutomation } from "@t3tools/contracts/workflows";
import { WorkflowTriggerInspector } from "../workflows/WorkflowTriggerInspector";
import {
  act,
  createElement,
  useState,
  type ComponentType,
  type PropsWithChildren,
  type ReactElement,
  type ReactNode,
} from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import { it } from "@effect/vitest";
import type { HttpClient } from "effect/unstable/http";
import type { ManagedRelayTenancy } from "@t3tools/client-runtime/relay";
import {
  RelayOrganizationId,
  RelayRepositoryId,
  type WorkflowRepositorySources,
  type WorkflowSource,
  type WorkflowSourceOwner,
  type BeginWorkflowSource,
} from "@t3tools/contracts/relay";
const decodeAutomation = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const fixture = vi.hoisted(() => ({
  account: "owner",
  navigate: vi.fn(),
  getToken: vi.fn(async () => "fixture-token"),
  fetch: vi.fn<typeof fetch>(),
  deliveries: [] as Array<Promise<void>>,
  enqueue: (_effect: Effect.Effect<void>) => {},
  repo: null as unknown as WorkflowRepositorySources,
  failRead: false,
  metadataReads: [] as string[],
  metadataReply: null as null | ((kind: string, cursor?: string) => Response | Promise<Response>),
  failSelection: false,
  automaticRunsAvailable: true,
  selectionReply: null as
    | null
    | ((body: { teamId: string; stateId?: string; labelIds: string[] }) => Promise<Response>),
  delivery: "unverified" as WorkflowSource["delivery"],
  denyRead: false,
  dropAllow: false,
  allowCount: 0,
  readCount: 0,
  owner: null as unknown as WorkflowSourceOwner,
  begins: [] as Array<typeof BeginWorkflowSource.Type>,
  beginReply: null as
    | null
    | ((body: typeof BeginWorkflowSource.Type) => Response | Promise<Response>),
  dropWithdraw: false,
  confirm: vi.fn<(message: string) => Promise<boolean>>(),
}));
vi.mock("@clerk/react", () => ({
  useAuth: () => ({ userId: fixture.account, isLoaded: true, getToken: fixture.getToken }),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => fixture.navigate }));
vi.mock("../../cloud/publicConfig", () => ({ resolveRelayClerkTokenOptions: () => ({}) }));
vi.mock("../../confirmDialog", () => ({ requestConfirmDialog: fixture.confirm }));
vi.mock("../ui/button", () => ({
  Button: (props: Record<string, unknown>) => createElement("button", props),
}));
vi.mock("../ui/switch", () => ({
  Switch: ({
    checked,
    onCheckedChange,
    ...props
  }: {
    checked: boolean;
    onCheckedChange: (checked: boolean) => void;
  }) =>
    createElement("button", {
      ...props,
      role: "switch",
      checked,
      onClick: () => onCheckedChange(!checked),
    }),
}));
vi.mock("../ui/combobox", () => {
  const part = ({ children }: PropsWithChildren) => createElement("div", null, children);
  return {
    Combobox: ({
      children,
      value,
      items,
      onValueChange,
      ...props
    }: PropsWithChildren<{
      value: { id: string } | null;
      items: Array<{ id: string; name: string }>;
      onValueChange: (item: { id: string; name: string }) => void;
    }>) =>
      createElement(
        "div",
        {
          ...props,
          "data-picker": true,
          "data-options": items.map((item) => item.name),
          value: value?.id ?? "",
          onValueChange: (id: string) =>
            onValueChange(items.find((item) => item.id === id) ?? { id, name: id }),
        },
        children,
      ),
    ComboboxTrigger: part,
    ComboboxPopup: part,
    ComboboxSearchInput: part,
    ComboboxList: () => null,
    ComboboxItem: part,
    ComboboxEmpty: part,
    ComboboxStatus: part,
  };
});
vi.mock("../ui/select", () => {
  const part = ({ children }: PropsWithChildren) => createElement("div", null, children);
  return {
    Select: (props: Record<string, unknown>) =>
      createElement("div", { ...props, "data-picker": true }),
    SelectTrigger: part,
    SelectValue: ({ children, placeholder }: PropsWithChildren<{ placeholder?: string }>) =>
      createElement("div", { "data-picker-value": true }, children ?? placeholder),
    SelectPopup: part,
    SelectItem: ({
      children,
      label,
      value,
    }: PropsWithChildren<{ label?: string; value: string }>) =>
      createElement(
        "div",
        { role: "option", "data-picker-option": value, "data-typeahead-label": label },
        children,
      ),
  };
});
vi.mock("../ui/menu", async (importOriginal) => {
  const original = await importOriginal<typeof import("../ui/menu")>();
  const { cloneElement, createContext, useContext, useState } = await import("react");
  const MenuOpen = createContext<[boolean, (open: boolean) => void]>([false, () => {}]);
  return {
    ...original,
    Menu: ({ children }: PropsWithChildren) => {
      const state = useState(false);
      return <MenuOpen.Provider value={state}>{children}</MenuOpen.Provider>;
    },
    MenuTrigger: ({
      render,
      children,
    }: PropsWithChildren<{ render: ReactElement<{ onClick: () => void }> }>) => {
      const [open, setOpen] = useContext(MenuOpen);
      return cloneElement(render, { onClick: () => setOpen(!open) }, children);
    },
    MenuPopup: ({ children }: PropsWithChildren) => (useContext(MenuOpen)[0] ? children : null),
    MenuItem: ({
      children,
      onClick,
      disabled,
      "aria-label": ariaLabel,
    }: PropsWithChildren<{
      onClick: () => void;
      disabled?: boolean;
      "aria-label"?: string;
    }>) => {
      const [, setOpen] = useContext(MenuOpen);
      return (
        <button
          type="button"
          disabled={disabled}
          aria-label={ariaLabel}
          onClick={() => {
            setOpen(false);
            onClick();
          }}
        >
          {children}
        </button>
      );
    },
    MenuSeparator: () => null,
  };
});
vi.mock("../ui/sheet", () => {
  const part = ({ children }: PropsWithChildren) => children;
  return {
    Sheet: ({ open, children }: PropsWithChildren<{ open: boolean }>) => (open ? children : null),
    SheetPopup: part,
    SheetHeader: part,
    SheetTitle: part,
    SheetDescription: part,
  };
});
vi.mock("./settingsLayout", () => ({
  SettingsSection: ({ children, headerAction }: PropsWithChildren<{ headerAction?: ReactNode }>) =>
    createElement("section", null, headerAction, children),
  SettingsRow: ({
    title,
    description,
    control,
  }: {
    title: ReactNode;
    description?: ReactNode;
    control?: ReactNode;
  }) => createElement("div", null, title, description, control),
}));
vi.mock("./settingsSearch", () => ({
  searchableSetting: (id: string) => ({ id, title: "Workflow sources" }),
}));
vi.mock("../../lib/runtime", async () => {
  const Effect = await import("effect/Effect");
  const Layer = await import("effect/Layer");
  const { ManagedRelayTenancy } = await import("@t3tools/client-runtime/relay");
  const { remoteHttpClientLayer } = await import("@t3tools/client-runtime/rpc");
  const http = remoteHttpClientLayer((input, init) => fixture.fetch(input, init));
  const layer = ManagedRelayTenancy.layer({ relayUrl: "https://relay.test" }).pipe(
    Layer.provideMerge(http),
  );
  return {
    runtime: {
      runPromiseExit: <A, E>(
        program: Effect.Effect<
          A,
          E,
          HttpClient.HttpClient | ManagedRelayTenancy.ManagedRelayTenancyClient
        >,
        _options?: { signal?: AbortSignal },
      ) => {
        let complete!: () => void;
        const receipt = {
          promise: new Promise<void>((resolve) => {
            complete = resolve;
          }),
          resolve: () => complete(),
        };
        fixture.deliveries.push(receipt.promise);
        return new Promise((resolve) => {
          fixture.enqueue(
            program.pipe(
              Effect.provide(layer),
              Effect.exit,
              Effect.tap((exit) =>
                Effect.sync(() => {
                  resolve(exit);
                  receipt.resolve();
                }),
              ),
              Effect.asVoid,
            ),
          );
        });
      },
    },
  };
});

vi.mock(
  "../../../../mobile/node_modules/react/index.js",
  async () => await vi.importActual("react"),
);
vi.mock("../../../../mobile/node_modules/react-native/index.js", () => ({
  Text: (props: PropsWithChildren) => createElement("text", props),
  View: (props: PropsWithChildren) => createElement("view", props),
  Pressable: ({ onPress, ...props }: PropsWithChildren<{ onPress: () => void }>) =>
    createElement("button", { ...props, onClick: onPress }),
  Platform: { OS: "ios" },
}));
vi.mock("../../../../mobile/node_modules/@clerk/expo/dist/index.js", () => ({
  useAuth: () => ({ userId: fixture.account, getToken: fixture.getToken }),
}));
vi.mock("../../../../mobile/src/lib/runtime", async () => await import("../../lib/runtime"));
vi.mock("../../../../mobile/src/features/cloud/publicConfig", () => ({
  resolveRelayClerkTokenOptions: () => ({}),
}));
vi.mock("../../../../mobile/src/features/settings/components/SettingsSection", () => ({
  SettingsSection: ({ children }: PropsWithChildren) => createElement("section", null, children),
}));
vi.mock("../../../../mobile/src/features/settings/components/SettingsActionRow", () => ({
  SettingsActionRow: ({ label, onPress }: { label: string; onPress: () => void }) =>
    createElement("button", { onClick: onPress }, label),
}));
const { WorkflowSourceHealth } = await vi.importActual<{
  WorkflowSourceHealth: ComponentType<{ repositoryId: RelayRepositoryId; focused: boolean }>;
}>("../../../../mobile/src/features/settings/WorkflowSourceHealth");
import { WorkflowSourcesSettings } from "./WorkflowSources";
import { RepositorySources, RepositorySourcesButton } from "../workflows/WorkflowSources";
import { OwnerSources } from "../workflows/WorkflowOwnerSources";
const source: WorkflowSource = {
  connectionId: "connection",
  organizationId: "org",
  applicationId: "app",
  workspaceId: "workspace",
  workspaceName: "Engineering workspace",
  viewerName: "Launchpad",
  authorizationEpoch: 1,
  status: "connected",
  health: { code: "healthy", retryAt: null },
  delivery: "unverified",
};
let renderer: ReactTestRenderer;
const words = () => JSON.stringify(renderer.toJSON());
const textContent = (node: ReactTestInstance): string =>
  node.children.map((child) => (typeof child === "string" ? child : textContent(child))).join("");
const button = (text: string) =>
  renderer.root.findAllByType("button").find(
    (b) =>
      b.props["aria-label"] === text ||
      b.children
        .filter((child) => typeof child === "string")
        .join("")
        .trim() === text,
  )!;
const checkConnectionInDisclosure = () =>
  renderer.root
    .findAllByType("details")
    .some((disclosure) => disclosure.findAllByType("button").includes(button("Check connection")));
const drain = async () => {
  do {
    await act(async () => {
      while (fixture.deliveries.length) await Promise.all(fixture.deliveries.splice(0));
    });
  } while (fixture.deliveries.length);
};
const mount = async () => {
  await act(async () => {
    renderer = create(
      <RepositorySources accountId="owner" repositoryId={RelayRepositoryId.make("repo")} />,
    );
  });
  await drain();
};
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.account = "owner";
  fixture.deliveries = [];
  fixture.begins = [];
  fixture.beginReply = null;
  fixture.dropWithdraw = false;
  fixture.confirm.mockReset().mockResolvedValue(true);
  fixture.owner = {
    configured: true,
    applicationId: "app",
    version: 0,
    exchangeInProgress: false,
    attempt: null,
    connections: [],
    repositories: [],
    grants: [],
    withdrawableGrants: [],
  };
  fixture.failRead = false;
  fixture.metadataReads = [];
  fixture.metadataReply = null;
  fixture.failSelection = false;
  fixture.automaticRunsAvailable = true;
  fixture.selectionReply = null;
  fixture.delivery = "unverified";
  fixture.denyRead = false;
  fixture.dropAllow = false;
  fixture.allowCount = 0;
  fixture.readCount = 0;
  fixture.repo = {
    configured: true,
    canAllow: true,
    canManage: true,
    exchangeInProgress: false,
    sources: [],
    eligible: [{ source, previousGrantId: null }],
  };
  vi.stubGlobal("window", {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    confirm: () => true,
    open: vi.fn(),
  });
  fixture.fetch.mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    expect(request.headers.get("authorization")).toBe("Bearer fixture-token");
    if (request.method === "GET") {
      fixture.readCount++;
      if (fixture.denyRead)
        return Response.json(
          { _tag: "WorkflowSourceError", code: "forbidden", message: "Repository access removed." },
          { status: 400 },
        );
      if (fixture.failRead) return new Response("temporarily unavailable", { status: 503 });
      if (request.url.endsWith("/health"))
        return Response.json({
          sources: [
            {
              connectionId: "connection",
              workspaceName: source.workspaceName,
              status: source.status,
              health: source.health,
              delivery: fixture.delivery,
            },
          ],
        });
      return Response.json(
        new URL(request.url).pathname.startsWith("/v1/organizations/")
          ? fixture.owner
          : fixture.repo,
      );
    }
    if (request.url.endsWith("/metadata")) {
      const body = (await request.json()) as { kind: string; cursor?: string };
      fixture.metadataReads.push(body.kind);
      if (fixture.metadataReply) return fixture.metadataReply(body.kind, body.cursor);
      return Response.json({
        items: [{ id: "new-team", name: "Another page item" }],
        nextCursor: null,
      });
    }
    if (request.url.endsWith("/selection")) {
      if (fixture.failSelection) return new Response("Unavailable", { status: 503 });
      const body = (await request.json()) as {
        teamId: string;
        stateId?: string;
        labelIds: string[];
      };
      if (fixture.selectionReply) return fixture.selectionReply(body);
      return Response.json({
        authorizationEpoch: fixture.repo.sources[0]?.source.authorizationEpoch ?? 1,
        team: { id: body.teamId, name: "Saved team" },
        state: body.stateId ? { id: body.stateId, name: "Saved status" } : null,
        labels: body.labelIds.map((id) => ({
          id,
          name: id === "global" ? "Global label" : "Team label",
          teamId: id === "global" ? null : body.teamId,
        })),
        issues: [],
        deliveryReady: fixture.automaticRunsAvailable,
      });
    }
    if (request.url.endsWith("/linear/begin")) {
      const body = (await request.json()) as typeof BeginWorkflowSource.Type;
      fixture.begins.push(body);
      fixture.owner = {
        ...fixture.owner,
        version: fixture.owner.version + 1,
        attempt: {
          attemptId: body.attemptId,
          connectionId: body.connectionId,
          ...(body.enableStatusUpdates ? { enableStatusUpdates: true } : {}),
          expiresAt: 600000,
          status: "pending",
          canResume: true,
          error: null,
        },
      };
      if (fixture.beginReply) return fixture.beginReply(body);
      return Response.json({
        authorization: {
          applicationId: "app",
          attemptId: body.attemptId,
          url: "https://linear.app/oauth/authorize?state=" + body.attemptId,
        },
        owner: fixture.owner,
      });
    }
    if (request.url.endsWith("/v1/organizations/org/workflow-sources/withdraw")) {
      const { grantId } = (await request.json()) as { grantId: string };
      fixture.owner = {
        ...fixture.owner,
        withdrawableGrants: fixture.owner.withdrawableGrants.filter((g) => g.grantId !== grantId),
      };
      if (fixture.dropWithdraw) throw new Error("withdraw reply lost after commit");
      return Response.json(fixture.owner);
    }
    if (request.url.endsWith("/linear/cancel")) {
      fixture.owner = {
        ...fixture.owner,
        version: fixture.owner.version + 1,
        attempt: fixture.owner.attempt
          ? { ...fixture.owner.attempt, status: "cancelled", canResume: false }
          : null,
      };
      return Response.json(fixture.owner);
    }
    if (request.url.endsWith("/allow")) {
      fixture.allowCount++;
      const body = (await request.json()) as { grantId: string };
      fixture.repo = {
        ...fixture.repo,
        eligible: [],
        sources: [
          {
            source,
            grant: {
              grantId: body.grantId,
              connectionId: source.connectionId,
              organizationId: "org",
              repositoryId: "repo",
              generation: 1,
              revoked: false,
            },
          },
        ],
      };
      if (fixture.dropAllow) throw new Error("response lost after commit");
      return Response.json(fixture.repo);
    }
    return Response.json(fixture.repo);
  });
});
afterEach(async () => {
  if (renderer) await act(async () => renderer.unmount());
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
const serveRequests = Effect.gen(function* () {
  const queue = yield* Queue.unbounded<Effect.Effect<void>>();
  fixture.enqueue = (effect) => {
    Queue.offerUnsafe(queue, effect);
  };
  yield* Effect.forever(
    Queue.take(queue).pipe(Effect.flatMap((read) => read.pipe(Effect.forkScoped))),
  ).pipe(Effect.forkScoped);
});
it.effect("retries a failed source read and recovers its repository state", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      fixture.failRead = true;
      await mount();
      expect(words()).toContain("Could not workflow sources");
      fixture.failRead = false;
      await act(async () => button("Refresh sources").props.onClick());
      await drain();
      expect(words()).toContain("Engineering workspace");
      expect(button("Allow repository")).toBeDefined();
    });
  }),
);
it.effect("reconciles a lost Allow reply without repeating consent", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      await mount();
      fixture.dropAllow = true;
      await act(async () => button("Allow repository").props.onClick());
      await drain();
      expect(fixture.allowCount).toBe(1);
      expect(fixture.readCount).toBe(2);
      expect(words()).toContain("Engineering workspace");
      expect(button("Withdraw access")).toBeDefined();
      expect(button("Allow repository")).toBeUndefined();
    });
  }),
);
it.effect("retains explicitly stale rows during an outage and clears them on lost access", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      await mount();
      fixture.failRead = true;
      await act(async () => button("Refresh sources").props.onClick());
      await drain();
      expect(words()).toContain("Engineering workspace");
      expect(words()).toContain("Showing last available status");
      fixture.failRead = false;
      fixture.denyRead = true;
      await act(async () => button("Refresh sources").props.onClick());
      await drain();
      expect(words()).not.toContain("Engineering workspace");
      expect(words()).toContain("Repository access removed");
    });
  }),
);
it.effect("shows service recovery for a granted organization connection", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      fixture.repo = {
        ...fixture.repo,
        eligible: [],
        sources: [
          {
            source: {
              ...source,
              health: { code: "service_configuration", retryAt: null },
            },
            grant: {
              grantId: "grant",
              connectionId: "connection",
              repositoryId: "repo",
              organizationId: "org",
              generation: 1,
              revoked: false,
            },
          },
        ],
      };
      await mount();
      expect(words()).toContain("Engineering workspace");
      expect(words()).toContain("Service configuration needs attention");
      expect(button("Check connection").props.disabled).toBe(false);
      expect(checkConnectionInDisclosure()).toBe(false);
      expect(button("Allow repository")).toBeUndefined();
    });
  }),
);

it.effect("disables repository credential retry while exchange is in progress", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      await mount();
      await click("Allow repository");
      fixture.repo = { ...fixture.repo, exchangeInProgress: true };
      await click("Refresh sources");

      expect(button("Check connection").props.disabled).toBe(true);
      expect(button("Withdraw access").props.disabled).toBe(false);
      expect(button("Refresh sources").props.disabled).toBe(false);

      fixture.repo = { ...fixture.repo, exchangeInProgress: false };
      await click("Refresh sources");
      expect(button("Check connection").props.disabled).toBe(false);
    });
  }),
);

it.effect("mobile reads safe source health, refreshes stale status and clears revoked access", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      await act(async () => {
        renderer = create(
          <WorkflowSourceHealth repositoryId={RelayRepositoryId.make("repo")} focused />,
        );
      });
      await drain();
      expect(words()).toContain("Engineering workspace");
      expect(words()).toContain("Configure workflow sources in the web or desktop app");
      expect(button("Allow repository")).toBeUndefined();
      expect(words()).toContain("Event delivery is not verified.");
      fixture.delivery = "verified";
      await act(async () => button("Refresh workflow sources").props.onClick());
      await drain();
      expect(words()).toContain("Event delivery verified for observed teams.");
      fixture.failRead = true;
      await act(async () => button("Refresh workflow sources").props.onClick());
      await drain();
      expect(words()).toContain("Showing last available status");
      expect(words()).toContain("Engineering workspace");
      fixture.failRead = false;
      fixture.denyRead = true;
      await act(async () => button("Refresh workflow sources").props.onClick());
      await drain();
      expect(words()).not.toContain("Engineering workspace");
      expect(words()).toContain("Repository access removed");
    });
  }),
);

const ownerSettings = (repositoryRevision = 0) => (
  <WorkflowSourcesSettings
    organizationId={RelayOrganizationId.make("org")}
    isAdmin
    repositoryRevision={repositoryRevision}
  />
);
const mountOwner = async () => {
  await act(async () => {
    renderer = create(ownerSettings());
  });
  await drain();
};
it.effect(
  "refreshes the Linear repository picker when the organization registers a repository",
  () =>
    Effect.gen(function* () {
      yield* serveRequests;
      yield* Effect.promise(async () => {
        fixture.owner = {
          ...fixture.owner,
          connections: [source],
          repositories: [{ repositoryId: "repo", organizationId: "org", name: "Existing repo" }],
        };
        await mountOwner();
        const picker = () => renderer.root.findByProps({ "data-picker": true });
        const optionLabels = () =>
          renderer.root.findAllByProps({ role: "option" }).map(textContent);
        await act(() => picker().props.onValueChange("repo"));
        expect(optionLabels()).toEqual(["Existing repo"]);

        fixture.owner = {
          ...fixture.owner,
          repositories: [
            ...fixture.owner.repositories,
            { repositoryId: "new-repo", organizationId: "org", name: "New repo" },
          ],
        };
        await act(() => renderer.update(ownerSettings(1)));
        await drain();

        expect(optionLabels()).toEqual(["Existing repo", "New repo"]);
        expect(textContent(renderer.root.findByProps({ "data-picker-value": true }))).toBe(
          "Existing repo",
        );
      });
    }),
);
const openOwnerActions = () => click(`Linear connection actions for ${source.workspaceName}`);
const refreshOwner = async () => {
  if (button("Retry connections")) await click("Retry connections");
  else if (button("Refresh workflow sources")) await click("Refresh workflow sources");
  else {
    if (!button("Refresh status")) await openOwnerActions();
    await click("Refresh status");
  }
};
const click = async (label: string) => {
  await act(async () => {
    button(label).props.onClick();
  });
  await drain();
};
it.effect("keeps a rejected Linear grant visible while refreshing repository options", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      fixture.owner = {
        ...fixture.owner,
        connections: [source],
        repositories: [{ repositoryId: "repo", organizationId: "org", name: "Existing repo" }],
      };
      await mountOwner();
      const picker = () => renderer.root.findByProps({ "data-picker": true });
      await act(() => picker().props.onValueChange("repo"));

      let markGrantStarted!: () => void;
      const grantStarted = new Promise<void>((resolve) => {
        markGrantStarted = resolve;
      });
      let resolveGrant!: (response: Response) => void;
      const grantResponse = new Promise<Response>((resolve) => {
        resolveGrant = resolve;
      });
      fixture.fetch.mockImplementationOnce((input, init) => {
        const request = new Request(input, init);
        expect(request.method).toBe("POST");
        expect(new URL(request.url).pathname).toBe("/v1/repositories/repo/workflow-sources/allow");
        markGrantStarted();
        return grantResponse;
      });
      await act(async () => {
        button("Allow repository").props.onClick();
        await grantStarted;
      });

      fixture.owner = {
        ...fixture.owner,
        repositories: [
          ...fixture.owner.repositories,
          { repositoryId: "new-repo", organizationId: "org", name: "New repo" },
        ],
      };
      await act(() => renderer.update(ownerSettings(1)));
      resolveGrant(
        Response.json(
          { _tag: "WorkflowSourceError", code: "conflict", message: "Linear grant was rejected." },
          { status: 400 },
        ),
      );
      await drain();
      expect(words()).toContain("New repo");
      expect(words()).toContain("Linear grant was rejected.");

      fixture.failRead = true;
      await act(() => renderer.update(ownerSettings(2)));
      await drain();
      expect(words()).toContain("Showing last available status.");
      expect(picker().props.disabled).toBe(true);

      fixture.failRead = false;
      await act(() => renderer.update(ownerSettings(3)));
      await drain();
      expect(words()).not.toContain("Showing last available status.");
      expect(words()).toContain("Linear grant was rejected.");
      expect(picker().props.disabled).toBe(false);

      await click("Retry connections");
      expect(words()).not.toContain("Linear grant was rejected.");
    });
  }),
);
it.effect("keeps repository access visible and routes admins to reconnect Linear", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      fixture.repo = {
        ...fixture.repo,
        canAllow: false,
        eligible: [],
        sources: [
          {
            source: { ...source, status: "reconnect_required" },
            grant: {
              grantId: "grant",
              connectionId: "connection",
              repositoryId: "repo",
              organizationId: "org",
              generation: 1,
              revoked: false,
            },
          },
        ],
      };
      await act(async () => {
        renderer = create(
          <RepositorySourcesButton repositoryId="repo" repositoryName="launchpad" />,
        );
      });
      await click("Workflow sources");
      expect(words()).toContain("Allowed");
      expect(words()).toContain("Reconnect required");
      expect(words()).toContain("Ask an organization admin to reconnect Linear.");
      expect(button("Reconnect Linear")).toBeUndefined();

      fixture.repo = { ...fixture.repo, canAllow: true };
      await click("Refresh sources");
      await click("Reconnect Linear");
      expect(fixture.navigate).toHaveBeenCalledWith({
        to: "/settings/organization",
        hash: "workflow-sources",
      });
      expect(words()).not.toContain("Reconnect required");
    });
  }),
);

it.effect("reconnects from the editor source sheet and refreshes access on return", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      const unavailable = { ...source, health: { code: "unavailable" as const, retryAt: null } };
      const disconnected = { ...source, status: "reconnect_required" as const };
      fixture.repo = {
        ...fixture.repo,
        eligible: [],
        sources: [
          {
            source: unavailable,
            grant: {
              grantId: "grant",
              connectionId: source.connectionId,
              repositoryId: "repo",
              organizationId: "org",
              generation: 1,
              revoked: false,
            },
          },
        ],
      };
      await act(async () => {
        renderer = create(
          <RepositorySourcesButton
            repositoryId="repo"
            repositoryName="launchpad"
            connectionSettings={
              <OwnerSources accountId="owner" organizationId={RelayOrganizationId.make("org")} />
            }
          />,
        );
      });

      await click("Workflow sources");
      fixture.fetch.mockImplementationOnce(async (input, init) => {
        const request = new Request(input, init);
        expect(request.method).toBe("POST");
        expect(new URL(request.url).pathname).toBe(
          "/v1/repositories/repo/workflow-sources/refresh",
        );
        expect(await request.json()).toEqual({ grantId: "grant" });
        fixture.repo = {
          ...fixture.repo,
          sources: fixture.repo.sources.map((entry) => ({ ...entry, source: disconnected })),
        };
        fixture.owner = { ...fixture.owner, connections: [disconnected] };
        return Response.json(
          { _tag: "WorkflowSourceError", code: "reconnect_required", message: "Reconnect Linear." },
          { status: 400 },
        );
      });
      await click("Check connection");
      expect(words()).toContain("Reconnect required");
      expect(button("Reconnect Linear").props.disabled).toBe(false);
      await click("Reconnect Linear");
      expect(button("Back to repository access")).toBeDefined();
      await click("Reconnect Linear");
      expect(fixture.begins.map((request) => request.connectionId)).toEqual([source.connectionId]);
      expect(fixture.navigate).not.toHaveBeenCalled();

      fixture.repo = {
        ...fixture.repo,
        sources: fixture.repo.sources.map((entry) => ({ ...entry, source })),
      };
      await click("Back to repository access");
      expect(words()).toContain("Allowed");
      expect(words()).toContain("Connected");
      expect(button("Reconnect Linear")).toBeUndefined();
    });
  }),
);

it.effect("lets admins check an unavailable connection directly in Organization settings", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      fixture.owner = {
        ...fixture.owner,
        connections: [{ ...source, health: { code: "unavailable", retryAt: null } }],
      };
      await mountOwner();
      expect(words()).toContain("Linear unavailable");
      expect(button("Check connection").props.disabled).toBe(false);
      expect(checkConnectionInDisclosure()).toBe(false);

      fixture.fetch.mockImplementationOnce(async (input, init) => {
        const request = new Request(input, init);
        expect(request.method).toBe("POST");
        expect(new URL(request.url).pathname).toBe(
          "/v1/organizations/org/workflow-sources/refresh",
        );
        expect(await request.json()).toEqual({ connectionId: source.connectionId });
        fixture.owner = { ...fixture.owner, connections: [source] };
        return Response.json(fixture.owner);
      });
      await click("Check connection");
      expect(words()).toContain("Connected");
      expect(words()).not.toContain("Linear unavailable");
      expect(button("Check connection")).toBeUndefined();
      expect(button("Reconnect Linear")).toBeUndefined();
      expect(button("Disconnect")).toBeUndefined();
      await openOwnerActions();
      expect(button("Check connection").props.disabled).toBe(false);
      expect(button("Reconnect Linear").props.disabled).toBe(false);
      expect(button("Disconnect").props.disabled).toBe(false);
    });
  }),
);

const pendingB = () => {
  fixture.owner = {
    ...fixture.owner,
    version: fixture.owner.version + 1,
    attempt: {
      attemptId: "other-device-B",
      connectionId: null,
      expiresAt: 600000,
      status: "pending",
      canResume: true,
      error: null,
    },
  };
};
const links = () => renderer.root.findAllByType("a");

it.effect("starts fresh authorization once first-time Linear configuration is restored", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      fixture.owner = {
        ...fixture.owner,
        configured: false,
        applicationId: null,
      };
      await mountOwner();
      expect(button("Connect Linear workspace")).toBeUndefined();
      expect(button("Retry authorization")).toBeUndefined();
      await refreshOwner();
      expect(fixture.begins).toHaveLength(0);

      const failedAttemptId = "first-authorization";
      fixture.owner = {
        ...fixture.owner,
        configured: true,
        applicationId: "app",
        version: 2,
        attempt: {
          attemptId: failedAttemptId,
          connectionId: null,
          expiresAt: 600000,
          status: "failed",
          canResume: false,
          error: "service_configuration",
        },
      };
      await refreshOwner();
      expect(words()).toContain("Linear authorization did not finish");
      expect(button("Connect Linear workspace")).toBeUndefined();
      expect(button("Refresh connection status")).toBeUndefined();
      await click("Retry authorization");
      expect(fixture.begins).toHaveLength(1);
      expect(fixture.begins[0]).toMatchObject({ connectionId: null, expectedVersion: 2 });
      expect(fixture.begins[0]?.attemptId).not.toBe(failedAttemptId);
      expect(window.open).toHaveBeenCalledExactlyOnceWith(
        links()[0]!.props.href,
        "_blank",
        "noopener,noreferrer",
      );
    });
  }),
);

it.effect(
  "names the repository in withdrawal confirmations and keeps the hidden grant actionable",
  () =>
    Effect.gen(function* () {
      yield* serveRequests;
      yield* Effect.promise(async () => {
        fixture.owner = {
          ...fixture.owner,
          connections: [source],
          withdrawableGrants: [
            { grantId: "hidden", connectionId: source.connectionId, repositoryName: null },
            {
              grantId: "visible",
              connectionId: source.connectionId,
              repositoryName: "Visible repository",
            },
          ],
        };
        await mountOwner();
        expect(words()).toContain("Repository no longer visible");
        expect(words()).toContain("You can still withdraw");
        fixture.dropWithdraw = true;
        await click("Withdraw access");
        expect(fixture.confirm).toHaveBeenLastCalledWith(
          "Withdraw this repository's source access? Starting and running work may continue.",
        );
        expect(words()).not.toContain("Repository no longer visible");
        expect(words()).toContain("Visible repository");
        expect(fixture.owner.withdrawableGrants.map((g) => g.grantId)).toEqual(["visible"]);

        fixture.confirm.mockResolvedValueOnce(false);
        await click("Withdraw access for Visible repository");
        expect(fixture.confirm).toHaveBeenLastCalledWith(
          "Withdraw source access for Visible repository? Starting and running work may continue.",
        );
        expect(fixture.owner.withdrawableGrants.map((g) => g.grantId)).toEqual(["visible"]);

        fixture.dropWithdraw = false;
        await click("Withdraw access for Visible repository");
        expect(fixture.owner.withdrawableGrants).toHaveLength(0);
      });
    }),
);
it.effect("identifies same-named repositories before withdrawing a specific grant", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      const otherSource = {
        ...source,
        connectionId: "old-connection",
        applicationId: "old-app",
        workspaceId: "old-workspace",
        workspaceName: "Old workspace",
        status: "disconnected" as const,
      };
      fixture.owner = {
        ...fixture.owner,
        connections: [source, otherSource],
        repositories: [
          { repositoryId: "platform-repo", organizationId: source.organizationId, name: "API" },
          { repositoryId: "services-repo", organizationId: source.organizationId, name: "api" },
        ],
        grants: [
          {
            grantId: "old-grant",
            connectionId: otherSource.connectionId,
            organizationId: source.organizationId,
            repositoryId: "legacy-repo",
            generation: 1,
            revoked: false,
          },
        ],
        withdrawableGrants: [
          {
            grantId: "platform-grant",
            connectionId: source.connectionId,
            repositoryName: "API",
            repositoryRemote: "github.com/platform/api",
          },
          {
            grantId: "services-grant",
            connectionId: source.connectionId,
            repositoryName: "API",
            repositoryRemote: "github.com/services/api",
          },
          {
            grantId: "old-grant",
            connectionId: otherSource.connectionId,
            repositoryName: "API",
          },
        ],
      };
      await mountOwner();
      expect(words()).toContain('"github.com/platform/api"');
      expect(words()).toContain('"github.com/services/api"');
      expect(words()).toContain('"Repository ID legacy-repo"');
      fixture.confirm.mockResolvedValueOnce(false);
      await click("Withdraw access for API (github.com/services/api)");
      expect(fixture.confirm).toHaveBeenLastCalledWith(
        "Withdraw source access for API (github.com/services/api)? Starting and running work may continue.",
      );
      expect(fixture.owner.withdrawableGrants).toHaveLength(3);

      await click("Withdraw access for API (github.com/services/api)");
      expect(fixture.owner.withdrawableGrants.map(({ grantId }) => grantId)).toEqual([
        "platform-grant",
        "old-grant",
      ]);
      await click("Withdraw access for API (Repository ID legacy-repo)");
      expect(fixture.confirm).toHaveBeenLastCalledWith(
        "Withdraw source access for API (Repository ID legacy-repo)? Starting and running work may continue.",
      );
      expect(fixture.owner.withdrawableGrants.map(({ grantId }) => grantId)).toEqual([
        "platform-grant",
      ]);
      expect(words()).toContain('"github.com/platform/api"');
      expect(button("Withdraw access for API (github.com/platform/api)")).toBeDefined();
    });
  }),
);
it.effect("suppresses a superseded link and explicitly resumes the same current attempt", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      await mountOwner();
      await click("Connect Linear workspace");
      const oldUrl = links()[0]!.props.href;
      expect(window.open).toHaveBeenCalledExactlyOnceWith(oldUrl, "_blank", "noopener,noreferrer");
      pendingB();
      await refreshOwner();
      expect(links()).toHaveLength(0);
      expect(button("Continue authorization")).toBeDefined();
      expect(window.open).toHaveBeenCalledTimes(1);
      await click("Continue authorization");
      expect(fixture.begins[1]?.attemptId).toBe("other-device-B");
      expect(links()[0]!.props.href).toContain("state=other-device-B");
      expect(window.open).toHaveBeenCalledTimes(2);
      await refreshOwner();
      expect(window.open).toHaveBeenCalledTimes(2);
      await click("Cancel authorization");
      expect(links()).toHaveLength(0);
    });
  }),
);
for (const responseOwner of ["A", "B"] as const) {
  it.effect(
    `rejects link A when response owner is ${responseOwner} and verification observes B`,
    () =>
      Effect.gen(function* () {
        yield* serveRequests;
        yield* Effect.promise(async () => {
          fixture.beginReply = (body) => {
            const oldOwner = fixture.owner;
            pendingB();
            return Response.json({
              authorization: {
                applicationId: "app",
                attemptId: body.attemptId,
                url: "https://linear.app/oauth/authorize?state=A",
              },
              owner: responseOwner === "A" ? oldOwner : fixture.owner,
            });
          };
          await mountOwner();
          await click("Connect Linear workspace");
          expect(links()).toHaveLength(0);
          expect(window.open).not.toHaveBeenCalled();
          expect(button("Continue authorization")).toBeDefined();
        });
      }),
  );
}
it.effect(
  "recovers a lost Begin reply without offering the retained old link or starting new consent",
  () =>
    Effect.gen(function* () {
      yield* serveRequests;
      yield* Effect.promise(async () => {
        await act(async () => {
          renderer = create(
            <OwnerSources accountId="owner" organizationId={RelayOrganizationId.make("org")} />,
          );
        });
        await drain();
        await click("Connect Linear workspace");
        fixture.beginReply = () => {
          throw new Error("Begin reply lost after commit");
        };
        await click("Connect Linear workspace");
        const committed = fixture.owner.attempt!.attemptId;
        expect(links()).toHaveLength(0);
        expect(window.open).toHaveBeenCalledTimes(1);
        fixture.beginReply = null;
        await click("Continue authorization");
        expect(fixture.begins[2]?.attemptId).toBe(committed);
        expect(links()[0]!.props.href).toContain(committed);
      });
    }),
);
it.effect(
  "blocks writes and consent links until a successful Refresh after failed mutation verification",
  () =>
    Effect.gen(function* () {
      yield* serveRequests;
      yield* Effect.promise(async () => {
        await mountOwner();
        fixture.beginReply = (body) => {
          fixture.failRead = true;
          return Response.json({
            authorization: {
              applicationId: "app",
              attemptId: body.attemptId,
              url: "https://linear.app/oauth/authorize?state=unverified",
            },
            owner: fixture.owner,
          });
        };
        await click("Connect Linear workspace");
        expect(window.open).not.toHaveBeenCalled();
        expect(links()).toHaveLength(0);
        expect(button("Connect Linear workspace").props.disabled).toBe(true);
        // Invoke the handler as well: the shared hook must reject a second write.
        await click("Connect Linear workspace");
        expect(fixture.begins).toHaveLength(1);
        fixture.failRead = false;
        fixture.beginReply = null;
        await refreshOwner();
        expect(button("Continue authorization").props.disabled).toBe(false);
        await click("Continue authorization");
        expect(fixture.begins[1]?.attemptId).toBe(fixture.begins[0]?.attemptId);
        expect(window.open).toHaveBeenCalledTimes(1);
      });
    }),
);
for (const status of ["exchanging", "connected", "failed", "cancelled"] as const) {
  it.effect(`removes the local authorization link when the attempt becomes ${status}`, () =>
    Effect.gen(function* () {
      yield* serveRequests;
      yield* Effect.promise(async () => {
        await mountOwner();
        await click("Connect Linear workspace");
        fixture.owner = {
          ...fixture.owner,
          attempt: { ...fixture.owner.attempt!, status, canResume: false },
        };
        await refreshOwner();
        expect(links()).toHaveLength(0);
        expect(button("Continue authorization")).toBeUndefined();
        expect(window.open).toHaveBeenCalledTimes(1);
      });
    }),
  );
}
it.effect(
  "shows the selected repository path and grants access to the exact same-named repository",
  () =>
    Effect.gen(function* () {
      yield* serveRequests;
      yield* Effect.promise(async () => {
        const previousGrant = {
          grantId: "previous",
          connectionId: source.connectionId,
          organizationId: "org",
          repositoryId: "labs-launchpad",
          generation: 1,
          revoked: true,
        };
        fixture.owner = {
          ...fixture.owner,
          connections: [source],
          repositories: [
            {
              repositoryId: "acme-launchpad",
              organizationId: "org",
              name: "launchpad",
              repositoryRemote: "github.com/acme/launchpad",
            },
            {
              repositoryId: "labs-launchpad",
              organizationId: "org",
              name: "launchpad",
              repositoryRemote: "github.com/acme-labs/launchpad",
            },
            { repositoryId: "legacy", organizationId: "org", name: "launchpad" },
          ],
          grants: [previousGrant],
        };
        await mountOwner();

        const picker = () => renderer.root.findByProps({ "data-picker": true });
        const selection = () => renderer.root.findByProps({ "data-picker-value": true });
        const optionLabels = () =>
          renderer.root.findAllByProps({ role: "option" }).map(textContent);
        expect(optionLabels()).toEqual([
          "acme/launchpad",
          "acme-labs/launchpad",
          "launchpad (Repository ID legacy)",
        ]);
        expect(button("Allow repository").props.disabled).toBe(true);
        await act(() => picker().props.onValueChange("labs-launchpad"));
        expect(textContent(selection())).toBe("acme-labs/launchpad");
        expect(button("Allow repository").props.disabled).toBe(false);

        const allow = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init);
          expect(request.method).toBe("POST");
          expect(new URL(request.url).pathname).toBe(
            "/v1/repositories/labs-launchpad/workflow-sources/allow",
          );
          const body = (await request.json()) as { grantId: string };
          expect(body).toMatchObject({
            connectionId: source.connectionId,
            previousGrantId: "previous",
            expectedRepositoryRemote: "github.com/acme-labs/launchpad",
          });
          fixture.owner = {
            ...fixture.owner,
            grants: [
              ...fixture.owner.grants,
              {
                ...previousGrant,
                grantId: body.grantId,
                generation: 2,
                revoked: false,
              },
            ],
          };
          return Response.json(fixture.repo);
        });
        fixture.fetch.mockImplementationOnce(allow);
        await click("Allow repository");
        expect(allow).toHaveBeenCalledTimes(1);
        expect(optionLabels()).toEqual(["acme/launchpad", "launchpad (Repository ID legacy)"]);
        expect(selection().children).toEqual(["Choose repository"]);
        expect(button("Allow repository").props.disabled).toBe(true);
      });
    }),
);

it.effect("keeps colliding paths distinct and preserves custom repository names", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      fixture.owner = {
        ...fixture.owner,
        connections: [source],
        repositories: [
          {
            repositoryId: "github-api",
            organizationId: "org",
            name: "api",
            repositoryRemote: "github.com/git.example.com/team/api",
          },
          {
            repositoryId: "internal-api",
            organizationId: "org",
            name: "api",
            repositoryRemote: "git.example.com/team/api",
          },
          {
            repositoryId: "billing",
            organizationId: "org",
            name: "Billing production",
            repositoryRemote: "github.com/acme/monorepo",
          },
        ],
      };
      await mountOwner();

      const picker = () => renderer.root.findByProps({ "data-picker": true });
      const selection = () => renderer.root.findByProps({ "data-picker-value": true });
      const option = (id: string) => renderer.root.findByProps({ "data-picker-option": id });
      expect(textContent(option("github-api"))).toBe("github.com/git.example.com/team/api");
      expect(textContent(option("internal-api"))).toBe("git.example.com/team/api");
      expect(textContent(option("billing"))).toBe("Billing production (acme/monorepo)");
      expect(option("github-api").props["data-typeahead-label"]).toBe("api");
      expect(option("billing").props["data-typeahead-label"]).toBe("Billing production");

      await act(() => picker().props.onValueChange("github-api"));
      expect(textContent(selection())).toBe("github.com/git.example.com/team/api");
      await act(() => picker().props.onValueChange("billing"));
      expect(textContent(selection())).toBe("Billing production (acme/monorepo)");
    });
  }),
);

it.effect("requires a fresh selection after a repository becomes eligible again", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      const grant = {
        grantId: "allowed-elsewhere",
        connectionId: source.connectionId,
        organizationId: "org",
        repositoryId: "repo",
        generation: 1,
        revoked: false,
      };
      fixture.owner = {
        ...fixture.owner,
        connections: [source],
        repositories: [
          {
            repositoryId: "repo",
            organizationId: "org",
            name: "api",
            repositoryRemote: "github.com/acme/api",
          },
          { repositoryId: "other", organizationId: "org", name: "Other repository" },
        ],
      };
      await mountOwner();

      const picker = () => renderer.root.findByProps({ "data-picker": true });
      const selection = () => renderer.root.findByProps({ "data-picker-value": true });
      await act(() => picker().props.onValueChange("repo"));
      expect(textContent(selection())).toBe("acme/api");
      expect(button("Allow repository").props.disabled).toBe(false);

      fixture.owner = {
        ...fixture.owner,
        grants: [grant],
        withdrawableGrants: [
          {
            grantId: grant.grantId,
            connectionId: grant.connectionId,
            repositoryName: "api",
            repositoryRemote: "github.com/acme/api",
          },
        ],
      };
      await refreshOwner();
      expect(textContent(selection())).toBe("Choose repository");
      expect(button("Allow repository").props.disabled).toBe(true);

      fixture.owner = {
        ...fixture.owner,
        grants: [{ ...grant, revoked: true }],
        withdrawableGrants: [],
      };
      await refreshOwner();
      expect(textContent(renderer.root.findByProps({ "data-picker-option": "repo" }))).toBe(
        "acme/api",
      );
      expect(textContent(selection())).toBe("Choose repository");
      expect(button("Allow repository").props.disabled).toBe(true);

      await act(() => picker().props.onValueChange("repo"));
      expect(textContent(selection())).toBe("acme/api");
      expect(button("Allow repository").props.disabled).toBe(false);
    });
  }),
);

it.effect("requires fresh repository information before granting Linear access", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      fixture.owner = {
        ...fixture.owner,
        connections: [source],
        repositories: [
          {
            repositoryId: "repo",
            organizationId: "org",
            name: "api",
            repositoryRemote: "github.com/acme/api",
          },
          {
            repositoryId: "other",
            organizationId: "org",
            name: "api",
            repositoryRemote: "github.com/acme-labs/api",
          },
        ],
      };
      await mountOwner();

      const picker = () => renderer.root.findByProps({ "data-picker": true });
      const selection = () => renderer.root.findByProps({ "data-picker-value": true });
      await act(() => picker().props.onValueChange("repo"));
      expect(textContent(selection())).toBe("acme/api");

      fixture.failRead = true;
      await refreshOwner();
      expect(words()).toContain("Showing last available status.");
      expect(picker().props.disabled).toBe(true);
      expect(button("Allow repository").props.disabled).toBe(true);
      await click("Allow repository");
      expect(fixture.allowCount).toBe(0);

      fixture.failRead = false;
      await refreshOwner();
      expect(textContent(selection())).toBe("acme/api");
      expect(picker().props.disabled).toBe(false);
      expect(button("Allow repository").props.disabled).toBe(false);

      fixture.owner = {
        ...fixture.owner,
        repositories: fixture.owner.repositories.map((repository) => ({
          ...repository,
          repositoryRemote:
            repository.repositoryId === "repo"
              ? "github.com/acme-mirror/api"
              : "github.com/acme/api",
        })),
      };
      fixture.failRead = true;
      await refreshOwner();
      expect(picker().props.disabled).toBe(true);
      await click("Allow repository");
      expect(fixture.allowCount).toBe(0);

      fixture.failRead = false;
      await refreshOwner();
      expect(textContent(selection())).toBe("Choose repository");
      expect(picker().props.disabled).toBe(false);
      expect(button("Allow repository").props.disabled).toBe(true);

      await act(() => picker().props.onValueChange("other"));
      expect(textContent(selection())).toBe("acme/api");
      const allow = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        expect(request.method).toBe("POST");
        expect(new URL(request.url).pathname).toBe("/v1/repositories/other/workflow-sources/allow");
        return Response.json(fixture.repo);
      });
      fixture.fetch.mockImplementationOnce(allow);
      await click("Allow repository");
      expect(allow).toHaveBeenCalledTimes(1);
    });
  }),
);

it.effect("requires reselection when the relay rejects a moved repository key", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      const remote = "github.com/acme/api";
      const repository = {
        repositoryId: "repo",
        organizationId: "org",
        name: "api",
        repositoryRemote: remote,
      };
      const other = {
        ...repository,
        repositoryId: "other",
        repositoryRemote: "github.com/acme-labs/api",
      };
      fixture.owner = {
        ...fixture.owner,
        connections: [source],
        repositories: [repository, other],
      };
      await mountOwner();

      const picker = () => renderer.root.findByProps({ "data-picker": true });
      const selection = () => renderer.root.findByProps({ "data-picker-value": true });
      await act(() => picker().props.onValueChange(repository.repositoryId));
      expect(textContent(selection())).toBe("acme/api");

      fixture.owner = {
        ...fixture.owner,
        repositories: [
          { ...repository, repositoryRemote: "github.com/acme-mirror/api" },
          { ...other, repositoryRemote: remote },
        ],
      };
      const message = "The selected repository key changed. Choose a repository again.";
      const submit = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        expect(request.method).toBe("POST");
        expect(new URL(request.url).pathname).toBe("/v1/repositories/repo/workflow-sources/allow");
        expect(await request.json()).toMatchObject({ expectedRepositoryRemote: remote });
        return Response.json(
          { _tag: "WorkflowSourceError", code: "conflict", message },
          { status: 400 },
        );
      });
      fixture.fetch.mockImplementationOnce(submit);
      const readsBeforeSubmit = fixture.readCount;
      await click("Allow repository");

      expect(submit).toHaveBeenCalledTimes(1);
      expect(fixture.readCount).toBe(readsBeforeSubmit + 1);
      expect(words()).toContain(message);
      expect(textContent(selection())).toBe("Choose repository");
      expect(button("Allow repository").props.disabled).toBe(true);

      await act(() => picker().props.onValueChange(other.repositoryId));
      expect(textContent(selection())).toBe("acme/api");
      expect(button("Allow repository").props.disabled).toBe(false);
    });
  }),
);

it.effect("keeps the selected repository while a cancelled exchange is still in progress", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      fixture.owner = {
        ...fixture.owner,
        connections: [source],
        repositories: [{ repositoryId: "repo", organizationId: "org", name: "Repository" }],
      };
      await mountOwner();
      await act(() =>
        renderer.root.findByProps({ "data-picker": true }).props.onValueChange("repo"),
      );
      expect(button("Allow repository").props.disabled).toBe(false);

      fixture.owner = {
        ...fixture.owner,
        exchangeInProgress: true,
        attempt: {
          attemptId: "reconnect",
          connectionId: source.connectionId,
          expiresAt: 600000,
          status: "exchanging",
          canResume: false,
          error: null,
        },
      };
      await refreshOwner();
      expect(button("Allow repository").props.disabled).toBe(true);
      await openOwnerActions();
      expect(button("Reconnect Linear").props.disabled).toBe(true);
      expect(button("Check connection").props.disabled).toBe(true);
      expect(button("Disconnect").props.disabled).toBe(false);
      await click("Cancel authorization");
      expect(words()).toContain("Finishing Linear authorization");
      expect(button("Allow repository").props.disabled).toBe(true);

      fixture.owner = { ...fixture.owner, exchangeInProgress: false };
      await refreshOwner();
      expect(renderer.root.findByProps({ "data-picker": true }).props.value).toBe("repo");
      expect(button("Allow repository").props.disabled).toBe(false);
      await click("Allow repository");
      expect(fixture.allowCount).toBe(1);
    });
  }),
);
it.effect("lets an admin cancel another admin's pending authorization", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      pendingB();
      fixture.owner = {
        ...fixture.owner,
        attempt: { ...fixture.owner.attempt!, canResume: false },
      };
      await mountOwner();
      expect(button("Continue authorization")).toBeUndefined();
      expect(button("Connect Linear workspace")).toBeUndefined();
      await click("Cancel authorization");
      expect(words()).not.toContain("Waiting for Linear authorization.");
      expect(button("Connect Linear workspace")).toBeDefined();
    });
  }),
);
for (const changed of ["account", "organization", "admin role"] as const)
  it.effect(`drops a delayed Begin result after the ${changed} changes`, () =>
    Effect.gen(function* () {
      yield* serveRequests;
      yield* Effect.promise(async () => {
        let enter!: () => void, release!: () => void;
        const entered = new Promise<void>((resolve) => {
          enter = resolve;
        });
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        fixture.beginReply = async (body) => {
          const owner = fixture.owner;
          enter();
          await gate;
          return Response.json({
            authorization: {
              applicationId: "app",
              attemptId: body.attemptId,
              url: "https://linear.app/oauth/authorize?state=old-account",
            },
            owner,
          });
        };
        await mountOwner();
        await act(async () => {
          button("Connect Linear workspace").props.onClick();
          await entered;
        });
        if (changed === "account") fixture.account = "another-account";
        fixture.owner = { ...fixture.owner, attempt: null, version: 0 };
        await act(async () => {
          renderer.update(
            <WorkflowSourcesSettings
              organizationId={RelayOrganizationId.make(
                changed === "organization" ? "other-org" : "org",
              )}
              isAdmin={changed !== "admin role"}
            />,
          );
          release();
        });
        await drain();
        expect(window.open).not.toHaveBeenCalled();
        expect(links()).toHaveLength(0);
        expect(button("Continue authorization")).toBeUndefined();
      });
    }),
  );

it.effect(
  "resolves saved selections beyond the current page and clears only incompatible team criteria",
  () =>
    Effect.gen(function* () {
      yield* serveRequests;
      yield* Effect.promise(async () => {
        fixture.repo = {
          ...fixture.repo,
          eligible: [],
          sources: [
            {
              source,
              grant: {
                grantId: "grant",
                connectionId: "connection",
                organizationId: "org",
                repositoryId: "repo",
                generation: 1,
                revoked: false,
              },
            },
          ],
        };
        const initial: WorkflowAutomation = {
          enabled: false,
          trigger: {
            provider: "linear",
            connectionId: "connection",
            grantId: "grant",
            teamId: "saved-team",
            event: "entered_status",
            stateId: "saved-status",
            labelIds: ["global", "team-label"],
          },
        };
        function Editor() {
          const [automation, setAutomation] = useState(initial);
          return (
            <>
              <WorkflowTriggerInspector
                scope={{
                  accountId: "owner",
                  organizationId: "org",
                  repositoryId: RelayRepositoryId.make("repo"),
                }}
                automation={automation}
                supported
                disabled={false}
                onChange={setAutomation}
                onClose={() => {}}
                onSave={() => {}}
                onChooseMachine={() => {}}
              />
              <output>{JSON.stringify(automation)}</output>
            </>
          );
        }
        await act(() => {
          renderer = create(<Editor />);
        });
        await drain();
        expect(words()).toContain("Saved team");
        expect(words()).toContain("Saved status");
        expect(words()).toContain("Global label");
        expect(words()).toContain("Team label");
        const team = renderer.root
          .findAllByProps({ "data-picker": true })
          .find((node) => node.props.value === "saved-team")!;
        await act(() => team.props.onValueChange("new-team"));
        await drain();
        const state = renderer.root.findByType("output").children.join("");
        expect(decodeAutomation(state)).toMatchObject({
          trigger: { teamId: "new-team", stateId: "", labelIds: ["global"] },
        });
        expect(words()).not.toContain("Team label");
      });
    }),
);
it.effect("keeps selected IDs and shows an error when selection metadata is unavailable", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      fixture.failSelection = true;
      fixture.repo = {
        ...fixture.repo,
        eligible: [],
        sources: [
          {
            source,
            grant: {
              grantId: "grant",
              connectionId: "connection",
              organizationId: "org",
              repositoryId: "repo",
              generation: 1,
              revoked: false,
            },
          },
        ],
      };
      const automation: WorkflowAutomation = {
        enabled: false,
        trigger: {
          provider: "linear",
          connectionId: "connection",
          grantId: "grant",
          teamId: "saved-team",
          event: "entered_status",
          stateId: "saved-status",
          labelIds: ["global"],
        },
      };
      const change = vi.fn();
      await act(() => {
        renderer = create(
          <WorkflowTriggerInspector
            scope={{
              accountId: "owner",
              organizationId: "org",
              repositoryId: RelayRepositoryId.make("repo"),
            }}
            automation={automation}
            supported
            disabled={false}
            onChange={change}
            onClose={() => {}}
            onSave={() => {}}
            onChooseMachine={() => {}}
          />,
        );
      });
      await drain();
      expect(words()).toContain("Saved selections are retained");
      const criteria = renderer.root
        .findAllByProps({ "data-picker": true })
        .map((picker) => picker.props.value);
      expect(criteria).toEqual(expect.arrayContaining(["saved-team", "saved-status"]));
      expect(textContent(renderer.root)).not.toContain("saved-team");
      expect(textContent(renderer.root)).not.toContain("saved-status");
      expect(change).not.toHaveBeenCalled();
    });
  }),
);

const triggerScope = {
  accountId: "owner",
  organizationId: "org",
  repositoryId: RelayRepositoryId.make("repo"),
};
const triggerInitial: WorkflowAutomation = {
  enabled: false,
  trigger: {
    provider: "linear",
    connectionId: "connection",
    grantId: "grant",
    teamId: "saved-team",
    event: "entered_status",
    stateId: "saved-status",
    labelIds: ["global", "team-label"],
  },
};
const saveTrigger = vi.fn<(automation: WorkflowAutomation) => void>();
function TriggerEditor({
  initial = triggerInitial,
  vmTarget = false,
  vmAutomationAvailable = false,
}: {
  initial?: WorkflowAutomation;
  vmTarget?: boolean;
  vmAutomationAvailable?: boolean;
}) {
  const [automation, setAutomation] = useState(initial);
  return (
    <>
      <WorkflowTriggerInspector
        scope={triggerScope}
        automation={automation}
        savedAutomation={initial}
        supported
        resolved
        disabled={false}
        vmTarget={vmTarget}
        vmAutomationAvailable={vmAutomationAvailable}
        onChange={setAutomation}
        onClose={() => {}}
        onChooseMachine={() => {}}
        onSave={() => saveTrigger(automation)}
      />
      <output>{JSON.stringify(automation)}</output>
    </>
  );
}
async function mountTrigger(
  initial = triggerInitial,
  vmTarget = false,
  vmAutomationAvailable = false,
  linearSource = source,
) {
  fixture.repo = {
    ...fixture.repo,
    eligible: [],
    sources: [
      {
        source: linearSource,
        grant: {
          grantId: "grant",
          connectionId: "connection",
          organizationId: "org",
          repositoryId: "repo",
          generation: 1,
          revoked: false,
        },
      },
    ],
  };
  await act(() => {
    renderer = create(
      <TriggerEditor
        initial={initial}
        vmTarget={vmTarget}
        vmAutomationAvailable={vmAutomationAvailable}
      />,
    );
  });
  await drain();
}
const enableControl = () =>
  renderer.root.findByProps({ role: "switch", "aria-label": "Enable automatic runs" });
const openTriggerActions = () => act(() => button("Trigger actions").props.onClick());
const teamPicker = () =>
  renderer.root
    .findAllByProps({ "data-picker": true })
    .find((node) => node.props.value === "saved-team");

it.effect("requests write access on the existing workspace only when an admin asks for it", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      fixture.owner = { ...fixture.owner, connections: [source] };
      await act(() => {
        renderer = create(ownerSettings());
      });
      await drain();
      expect(fixture.begins).toEqual([]);
      await click("Allow status updates");
      expect(fixture.begins).toEqual([
        {
          attemptId: expect.any(String),
          expectedVersion: 0,
          connectionId: source.connectionId,
          enableStatusUpdates: true,
        },
      ]);
    });
  }),
);

it.effect("saves two distinct team statuses and resets the mapping when the team changes", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      fixture.metadataReply = (kind) =>
        Response.json({
          items:
            kind === "states"
              ? [
                  { id: "working", name: "In Progress" },
                  { id: "review", name: "Ready for Review" },
                ]
              : [{ id: "new-team", name: "Another team" }],
          nextCursor: null,
        });
      await mountTrigger(triggerInitial, false, false, {
        ...source,
        canUpdateIssueStatus: true,
      });
      const toggle = renderer.root.findByProps({
        role: "switch",
        "aria-label": "Update Linear issue status",
      });
      expect(toggle.props.checked).toBe(false);
      await act(() => toggle.props.onClick());
      await drain();
      expect(button("Save workflow").props.disabled).toBe(true);
      const destination = (index: number) =>
        renderer.root.findAllByProps({ "data-picker": true }).slice(-2)[index]!;
      await act(() => destination(0).props.onValueChange("working"));
      await act(() => destination(1).props.onValueChange("working"));
      await drain();
      expect(words()).toContain("Choose two different statuses.");
      expect(button("Save workflow").props.disabled).toBe(true);
      await act(() => destination(1).props.onValueChange("review"));
      await drain();
      expect(button("Save workflow").props.disabled).toBe(false);
      await click("Save workflow");
      expect(saveTrigger).toHaveBeenLastCalledWith({
        ...triggerInitial,
        statusUpdates: { inProgressStateId: "working", readyForReviewStateId: "review" },
      });
      await act(() => teamPicker()!.props.onValueChange("new-team"));
      await drain();
      expect(toggle.props.checked).toBe(false);
      expect(
        decodeAutomation(renderer.root.findByType("output").children.join("")),
      ).not.toHaveProperty("statusUpdates");
    });
  }),
);

it.effect("can turn off automatic runs after losing Linear status write access", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      const saved = {
        ...triggerInitial,
        enabled: true,
        statusUpdates: { inProgressStateId: "working", readyForReviewStateId: "review" },
      };
      await mountTrigger(saved);
      expect(button("Save workflow").props.disabled).toBe(true);

      await act(() => enableControl().props.onClick());
      await drain();
      expect(button("Save workflow").props.disabled).toBe(false);
      await click("Save workflow");
      expect(saveTrigger).toHaveBeenLastCalledWith({ ...saved, enabled: false });
    });
  }),
);

it.effect("directs a maintainer without a grant to an organization admin", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      fixture.repo = { ...fixture.repo, canAllow: false, eligible: [] };
      await act(() => {
        renderer = create(<TriggerEditor initial={{ enabled: false, trigger: null }} />);
      });
      await drain();
      expect(words()).toContain(
        "Ask an organization admin to allow this repository to use Linear.",
      );
      expect(button("Connect Linear")).toBeUndefined();
      expect(button("Allow this repository")).toBeUndefined();
      expect(words()).not.toContain("Engineering workspace");
    });
  }),
);

it.effect("lets a maintainer refresh a new workspace grant without losing the trigger draft", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      fixture.repo = { ...fixture.repo, canAllow: false, eligible: [] };
      await act(() => {
        renderer = create(<TriggerEditor />);
      });
      await drain();
      const refresh = () => button("Refresh workspace access");
      await openTriggerActions();
      expect(refresh().props.disabled).toBe(false);
      expect(words()).not.toContain("Engineering workspace");

      let markStarted!: () => void;
      let releaseRead!: () => void;
      const started = new Promise<void>((resolve) => (markStarted = resolve));
      const blocked = new Promise<void>((resolve) => (releaseRead = resolve));
      fixture.fetch.mockImplementationOnce(async () => {
        markStarted();
        await blocked;
        return Response.json(fixture.repo);
      });
      await act(() => refresh().props.onClick());
      await started;
      try {
        await openTriggerActions();
        expect(refresh().props.disabled).toBe(true);
        expect(words()).toContain("Checking workspace access");
        fixture.repo = {
          ...fixture.repo,
          sources: [
            {
              source,
              grant: {
                grantId: "new-grant",
                connectionId: "connection",
                organizationId: "org",
                repositoryId: "repo",
                generation: 2,
                revoked: false,
              },
            },
          ],
        };
      } finally {
        releaseRead();
        await drain();
      }
      expect(refresh().props.disabled).toBe(false);
      expect(words()).toContain("Engineering workspace");
      expect(button("Connect Linear")).toBeUndefined();
      expect(button("Allow this repository")).toBeUndefined();
      expect(decodeAutomation(renderer.root.findByType("output").children.join(""))).toEqual(
        triggerInitial,
      );
    });
  }),
);

it.effect("refreshes repository access when returning from Linear setup", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      fixture.repo = { ...fixture.repo, eligible: [] };
      await act(() => {
        renderer = create(<TriggerEditor initial={{ enabled: false, trigger: null }} />);
      });
      await drain();
      await click("Connect Linear");
      const unavailable = { ...source, health: { code: "unavailable" as const, retryAt: null } };
      fixture.owner = { ...fixture.owner, connections: [unavailable] };
      fixture.repo = {
        ...fixture.repo,
        eligible: [{ source: unavailable, previousGrantId: null }],
      };
      await click("Continue to repository access");
      expect(button("Allow repository").props.disabled).toBe(false);
      await click("Manage Linear connection");
      expect(button("Check connection").props.disabled).toBe(false);
      expect(fixture.allowCount).toBe(0);
    });
  }),
);

it.effect("drops a late admin snapshot while the access sheet and trigger draft stay open", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      await mountTrigger();
      const refreshOnFocus = vi
        .mocked(window.addEventListener)
        .mock.calls.find(([type]) => type === "focus")?.[1];
      if (typeof refreshOnFocus !== "function") throw new Error("Missing source focus listener");
      await act(() =>
        renderer.root
          .findAllByType("button")
          .find((node) => node.props["aria-label"] === "Remove label Global label")!
          .props.onClick(),
      );
      await drain();
      await click("Manage access");
      expect(button("Manage Linear connection")).toBeDefined();

      let markStarted!: () => void;
      let releaseOldRead!: () => void;
      const started = new Promise<void>((resolve) => (markStarted = resolve));
      const blocked = new Promise<void>((resolve) => (releaseOldRead = resolve));
      const oldAdmin = {
        ...fixture.repo,
        sources: [],
        eligible: [{ source, previousGrantId: "grant" }],
      };
      fixture.fetch.mockImplementationOnce(async () => {
        markStarted();
        await blocked;
        return Response.json(oldAdmin);
      });
      await act(() => button("Refresh sources").props.onClick());
      await started;
      const oldReadReceipt = fixture.deliveries.splice(0);
      try {
        expect(button("Withdraw access")).toBeDefined();
        fixture.repo = {
          ...fixture.repo,
          canAllow: false,
          sources: fixture.repo.sources.map((entry) => ({
            ...entry,
            grant: { ...entry.grant, grantId: "new-grant", generation: 2 },
          })),
        };
        await act(() => refreshOnFocus(new Event("focus")));
        await drain();
        expect(button("Manage Linear connection")).toBeUndefined();
        expect(button("Withdraw access").props.disabled).toBe(false);
      } finally {
        releaseOldRead();
        fixture.deliveries.push(...oldReadReceipt);
        await drain();
      }
      expect(button("Allow repository")).toBeUndefined();
      expect(button("Manage Linear connection")).toBeUndefined();
      expect(button("Withdraw access").props.disabled).toBe(false);
      expect(decodeAutomation(renderer.root.findByType("output").children.join(""))).toMatchObject({
        trigger: { labelIds: ["team-label"], teamId: "saved-team", grantId: "grant" },
      });
    });
  }),
);

it.effect("keeps picker results and query while retrying the same metadata page", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      const platform = { id: "platform", name: "Platform" };
      const firstPage = [{ id: "saved-team", name: "Saved team" }, platform];
      const reads: (string | undefined)[] = [];
      let markStarted!: () => void;
      let releasePage!: (response: Response) => void;
      const started = new Promise<void>((resolve) => (markStarted = resolve));
      const blocked = new Promise<Response>((resolve) => (releasePage = resolve));
      fixture.metadataReply = (kind, cursor) => {
        if (kind !== "teams") return Response.json({ items: [], nextCursor: null });
        reads.push(cursor);
        if (!cursor) return Response.json({ items: firstPage, nextCursor: "next-page" });
        if (reads.length === 2) {
          markStarted();
          return blocked;
        }
        return Response.json({
          items: [platform, { id: "platform-ops", name: "Platform Ops" }],
          nextCursor: null,
        });
      };

      await mountTrigger();
      const expectRetainedPicker = () => {
        expect(teamPicker()?.props["data-options"]).toEqual(["Saved team", "Platform"]);
        expect(teamPicker()?.props.inputValue).toBe("plat");
        expect(teamPicker()?.props.disabled).not.toBe(true);
      };
      await act(() => teamPicker()!.props.onInputValueChange("plat", { reason: "input-change" }));
      await act(() => button("Load more teams").props.onClick());
      await started;
      try {
        expectRetainedPicker();
      } finally {
        releasePage(new Response("temporarily unavailable", { status: 503 }));
        await drain();
      }
      expectRetainedPicker();
      expect(button("Retry loading teams")).toBeDefined();

      await act(() => button("Retry loading teams").props.onClick());
      await drain();
      expect(reads).toEqual([undefined, "next-page", "next-page"]);
      expect(teamPicker()?.props["data-options"]).toEqual([
        "Saved team",
        "Platform",
        "Platform Ops",
      ]);
      expect(teamPicker()?.props.inputValue).toBe("plat");
      expect(button("Load more teams")).toBeUndefined();
      expect(button("Retry loading teams")).toBeUndefined();
    });
  }),
);

it.effect("reloads from the first page when a cursor is rejected without losing the filter", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      const reads: (string | undefined)[] = [];
      fixture.metadataReply = (kind, cursor) => {
        if (kind !== "teams") return Response.json({ items: [], nextCursor: null });
        reads.push(cursor);
        if (cursor) {
          return Response.json(
            {
              _tag: "WorkflowSourceError",
              code: "invalid_input",
              message: "Metadata cursor belongs to another source or selection.",
            },
            { status: 400 },
          );
        }
        return reads.length === 1
          ? Response.json({ items: [{ id: "old", name: "Old Platform" }], nextCursor: "old-page" })
          : Response.json({ items: [{ id: "new", name: "New Platform" }], nextCursor: null });
      };

      await mountTrigger();
      await act(() => teamPicker()!.props.onInputValueChange("plat", { reason: "input-change" }));
      const connectionReads = fixture.readCount;
      await click("Load more teams");
      expect(button("Retry loading teams")).toBeUndefined();
      await click("Reload teams");

      expect(fixture.readCount).toBeGreaterThan(connectionReads);
      expect(reads).toEqual([undefined, "old-page", undefined]);
      expect(teamPicker()?.props["data-options"]).toEqual(["Saved team", "New Platform"]);
      expect(teamPicker()?.props.inputValue).toBe("plat");
    });
  }),
);

it.effect("rechecks the source when the first metadata page conflicts with reauthorization", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      fixture.metadataReply = (kind) => {
        if (kind !== "teams") return Response.json({ items: [], nextCursor: null });
        return fixture.repo.sources[0]?.source.authorizationEpoch === 1
          ? Response.json(
              {
                _tag: "WorkflowSourceError",
                code: "conflict",
                message: "The source changed while loading metadata.",
              },
              { status: 400 },
            )
          : Response.json({ items: [{ id: "new", name: "New Platform" }], nextCursor: null });
      };
      await mountTrigger();
      const connectionReads = fixture.readCount;
      fixture.repo = {
        ...fixture.repo,
        sources: fixture.repo.sources.map((entry) => ({
          ...entry,
          source: { ...entry.source, authorizationEpoch: 2 },
        })),
      };

      await click("Reload teams");

      expect(fixture.readCount).toBe(connectionReads + 1);
      expect(teamPicker()?.props["data-options"]).toEqual(["Saved team", "New Platform"]);
      expect(button("Reload teams")).toBeUndefined();
    });
  }),
);

it.effect("rechecks Linear credentials after a rate limit", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      await mountTrigger();
      fixture.repo = {
        ...fixture.repo,
        sources: fixture.repo.sources.map((entry) => ({
          ...entry,
          source: { ...entry.source, health: { code: "rate_limited", retryAt: null } },
        })),
      };

      await openTriggerActions();
      await click("Refresh workspace access");

      expect(words()).toContain("Waiting for Linear rate limit");
      expect(button("Check connection").props.disabled).toBe(false);
      expect(button("Reconnect Linear")).toBeUndefined();

      fixture.fetch.mockImplementationOnce(async (input, init) => {
        const request = new Request(input, init);
        expect(request.method).toBe("POST");
        expect(new URL(request.url).pathname).toBe(
          "/v1/repositories/repo/workflow-sources/refresh",
        );
        expect(await request.json()).toEqual({ grantId: "grant" });
        fixture.repo = {
          ...fixture.repo,
          sources: fixture.repo.sources.map((entry) => ({ ...entry, source })),
        };
        return Response.json(fixture.repo);
      });
      await click("Check connection");

      expect(button("Check connection")).toBeUndefined();
      expect(teamPicker()).toBeDefined();
    });
  }),
);

it.effect(
  "refreshes degraded Linear status without checking credentials when access is read only",
  () =>
    Effect.gen(function* () {
      yield* serveRequests;
      yield* Effect.promise(async () => {
        await mountTrigger();
        fixture.repo = {
          ...fixture.repo,
          canAllow: false,
          canManage: false,
          sources: fixture.repo.sources.map((entry) => ({
            ...entry,
            source: { ...entry.source, health: { code: "unavailable", retryAt: null } },
          })),
        };

        await openTriggerActions();
        await click("Refresh workspace access");

        expect(button("Check connection")).toBeUndefined();
        fixture.fetch.mockImplementationOnce(async (input, init) => {
          const request = new Request(input, init);
          expect(request.method).toBe("GET");
          expect(new URL(request.url).pathname).toBe("/v1/repositories/repo/workflow-sources");
          fixture.repo = {
            ...fixture.repo,
            sources: fixture.repo.sources.map((entry) => ({ ...entry, source })),
          };
          return Response.json(fixture.repo);
        });
        await click("Refresh status");

        expect(button("Refresh status")).toBeUndefined();
        expect(teamPicker()).toBeDefined();
      });
    }),
);

it.effect("rechecks the workspace and shows reconnect guidance after metadata loses access", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      fixture.metadataReply = (kind, cursor) => {
        if (kind !== "teams") return Response.json({ items: [], nextCursor: null });
        if (!cursor)
          return Response.json({
            items: [
              {
                id: "platform",
                name:
                  fixture.repo.sources[0]?.source.authorizationEpoch === 1
                    ? "Old Platform"
                    : "New Platform",
              },
            ],
            nextCursor:
              fixture.repo.sources[0]?.source.authorizationEpoch === 1 ? "next-page" : null,
          });
        return Response.json(
          {
            _tag: "WorkflowSourceError",
            code: "reconnect_required",
            message: "An organization admin must reconnect Linear.",
          },
          { status: 400 },
        );
      };
      await mountTrigger();
      expect(teamPicker()?.props["data-options"]).toContain("Old Platform");

      const connectionReads = fixture.readCount;
      await click("Load more teams");

      expect(fixture.readCount).toBe(connectionReads + 1);
      expect(button("Reconnect Linear")).toBeDefined();
      expect(button("Retry loading teams")).toBeUndefined();
      expect(teamPicker()).toBeUndefined();

      fixture.repo = {
        ...fixture.repo,
        sources: fixture.repo.sources.map((entry) => ({
          ...entry,
          source: { ...entry.source, authorizationEpoch: 2 },
        })),
      };
      await openTriggerActions();
      await click("Refresh workspace access");
      expect(button("Reconnect Linear")).toBeUndefined();
      expect(teamPicker()?.props["data-options"]).toEqual(["Saved team", "New Platform"]);
      expect(decodeAutomation(renderer.root.findByType("output").children.join(""))).toEqual(
        triggerInitial,
      );
    });
  }),
);

it.effect(
  "keeps known rule names while reconnecting and hides them when the grant is withdrawn",
  () =>
    Effect.gen(function* () {
      yield* serveRequests;
      yield* Effect.promise(async () => {
        await mountTrigger();
        fixture.repo = {
          ...fixture.repo,
          sources: fixture.repo.sources.map((entry) => ({
            ...entry,
            source: {
              ...entry.source,
              authorizationEpoch: 2,
              status: "reconnect_required",
              health: { code: "reconnect_required", retryAt: null },
            },
          })),
        };

        await openTriggerActions();
        await click("Refresh workspace access");

        const ruleValues = () => renderer.root.findAllByType("dd").map(textContent);
        expect(button("Reconnect Linear")).toBeDefined();
        expect(teamPicker()).toBeUndefined();
        expect(ruleValues()).toEqual([
          "Issue enters a status",
          "Saved team",
          "Saved status",
          "Global label, Team label",
        ]);

        fixture.repo = { ...fixture.repo, sources: [] };
        await openTriggerActions();
        await click("Refresh workspace access");

        expect(ruleValues()).toEqual([
          "Issue enters a status",
          "Selected team",
          "Selected status",
          "2 selected",
        ]);
      });
    }),
);

it.effect("keeps loaded picker results and the filter during a same-source focus refresh", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      fixture.metadataReply = (kind, cursor) => {
        if (kind !== "teams") return Response.json({ items: [], nextCursor: null });
        return cursor
          ? Response.json({ items: [{ id: "ops", name: "Platform Ops" }], nextCursor: null })
          : Response.json({
              items: [{ id: "platform", name: "Platform" }],
              nextCursor: "next-page",
            });
      };
      await mountTrigger();
      await act(() => teamPicker()!.props.onInputValueChange("plat", { reason: "input-change" }));
      await click("Load more teams");

      const refreshOnFocus = vi
        .mocked(window.addEventListener)
        .mock.calls.find(([type]) => type === "focus")?.[1];
      if (typeof refreshOnFocus !== "function") throw new Error("Missing source focus listener");
      let markStarted!: () => void;
      let releaseRead!: () => void;
      const started = new Promise<void>((resolve) => (markStarted = resolve));
      const blocked = new Promise<void>((resolve) => (releaseRead = resolve));
      fixture.fetch.mockImplementationOnce(async () => {
        markStarted();
        await blocked;
        return Response.json(fixture.repo);
      });
      await act(() => refreshOnFocus(new Event("focus")));
      await started;
      const expectRetainedPicker = () => {
        expect(teamPicker()?.props.inputValue).toBe("plat");
        expect(teamPicker()?.props["data-options"]).toEqual([
          "Saved team",
          "Platform",
          "Platform Ops",
        ]);
      };
      try {
        expect(words()).toContain("Checking workspace access");
        expectRetainedPicker();
      } finally {
        releaseRead();
        await drain();
      }
      expectRetainedPicker();
    });
  }),
);

it.effect("drops loaded picker results when the next metadata page rejects access", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      fixture.metadataReply = (kind, cursor) => {
        if (kind !== "teams") return Response.json({ items: [], nextCursor: null });
        return cursor
          ? Response.json(
              { _tag: "WorkflowSourceError", code: "forbidden", message: "Team access removed." },
              { status: 400 },
            )
          : Response.json({
              items: [{ id: "platform", name: "Platform" }],
              nextCursor: "next-page",
            });
      };
      await mountTrigger();
      expect(words()).toContain("Platform");

      await act(() => button("Load more teams").props.onClick());
      await drain();

      expect(words()).not.toContain("Platform");
      expect(decodeAutomation(renderer.root.findByType("output").children.join(""))).toMatchObject({
        trigger: { teamId: "saved-team" },
      });
    });
  }),
);

it.effect("discards pending metadata from before reconnect while preserving draft edits", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      let oldReadStarted!: () => void;
      let releaseOldRead!: () => void;
      const started = new Promise<void>((resolve) => (oldReadStarted = resolve));
      const blocked = new Promise<void>((resolve) => (releaseOldRead = resolve));
      fixture.metadataReply = async (kind, cursor) => {
        if (kind !== "teams") return Response.json({ items: [], nextCursor: null });
        if (cursor === "old-page") {
          oldReadStarted();
          await blocked;
          return Response.json({
            items: [{ id: "old-team", name: "Team from before reconnect" }],
            nextCursor: null,
          });
        }
        return fixture.repo.sources[0]?.source.authorizationEpoch === 1
          ? Response.json({ items: [], nextCursor: "old-page" })
          : Response.json({
              items: [{ id: "fresh-team", name: "Team after reconnect" }],
              nextCursor: null,
            });
      };
      await mountTrigger();
      await act(() =>
        renderer.root
          .findAllByType("button")
          .find((node) => node.props["aria-label"] === "Remove label Global label")!
          .props.onClick(),
      );
      await drain();

      await act(() => button("Load more teams").props.onClick());
      await started;
      const oldReadReceipt = fixture.deliveries.splice(0);
      try {
        fixture.repo = {
          ...fixture.repo,
          sources: fixture.repo.sources.map((entry) => ({
            ...entry,
            source: { ...entry.source, authorizationEpoch: 2 },
          })),
        };
        await openTriggerActions();
        await act(() => button("Refresh workspace access").props.onClick());
        await drain();
        expect(words()).toContain("Team after reconnect");
      } finally {
        releaseOldRead();
        fixture.deliveries.push(...oldReadReceipt);
        await drain();
      }
      expect(words()).toContain("Team after reconnect");
      expect(words()).not.toContain("Team from before reconnect");
      expect(decodeAutomation(renderer.root.findByType("output").children.join(""))).toMatchObject({
        trigger: { labelIds: ["team-label"], teamId: "saved-team", grantId: "grant" },
      });
    });
  }),
);

for (const enabled of [false, true])
  it.effect(
    `can save a valid rule off when automatic runs are unavailable (initially ${enabled ? "on" : "off"})`,
    () =>
      Effect.gen(function* () {
        yield* serveRequests;
        yield* Effect.promise(async () => {
          fixture.automaticRunsAvailable = false;
          await mountTrigger({ ...triggerInitial, enabled });
          expect(words()).toContain("Automatic runs unavailable");
          expect(words()).toContain("enable automatic Linear runs on this relay");
          expect(enableControl().props.disabled).toBe(!enabled);
          if (enabled) await act(() => enableControl().props.onClick());
          expect(button("Save workflow").props.disabled).toBe(false);
          await act(() => button("Save workflow").props.onClick());
          expect(saveTrigger).toHaveBeenCalledWith({ ...triggerInitial, enabled: false });
        });
      }),
  );

it.effect("does not mistake a failed initial workspace check for removed repository access", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      fixture.failRead = true;
      await mountTrigger();
      expect(words()).toContain("Could not check the workspace");
      expect(words()).not.toContain("Repository source access unavailable");
      expect(decodeAutomation(renderer.root.findByType("output").children.join(""))).toEqual(
        triggerInitial,
      );
      expect(enableControl().props.disabled).toBe(true);
    });
  }),
);

it.effect("keeps metadata controls mounted when a selected label is removed", () =>
  Effect.gen(function* () {
    yield* serveRequests;
    yield* Effect.promise(async () => {
      await mountTrigger();
      const reads = [...fixture.metadataReads];
      await act(() =>
        renderer.root
          .findAllByType("button")
          .find((node) => node.props["aria-label"] === "Remove label Global label")!
          .props.onClick(),
      );
      await drain();
      expect(fixture.metadataReads).toEqual(reads);
      expect(decodeAutomation(renderer.root.findByType("output").children.join(""))).toMatchObject({
        trigger: { labelIds: ["team-label"] },
      });
      expect(words()).toContain("all labels: Team label");
    });
  }),
);

it.effect.each([false, true])(
  "checks a changed rule and keeps any pending enablement (pending: %s)",
  (enablePending) =>
    Effect.gen(function* () {
      yield* serveRequests;
      yield* Effect.promise(async () => {
        await mountTrigger();
        if (enablePending) {
          await act(() => enableControl().props.onClick());
          await drain();
        }
        const reads = [...fixture.metadataReads];
        let enter!: () => void, release!: () => void;
        const entered = new Promise<void>((resolve) => {
          enter = resolve;
        });
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        fixture.selectionReply = async (body) => {
          enter();
          await gate;
          return Response.json({
            authorizationEpoch: 1,
            team: { id: body.teamId, name: "Saved team" },
            state: null,
            labels: [],
            issues: [],
            deliveryReady: true,
          });
        };
        await act(() => {
          renderer.root
            .findAllByProps({ "data-picker": true })
            .find((node) => node.props.value === "entered_status")!
            .props.onValueChange("issue_created");
        });
        await act(async () => {
          await entered;
        });
        try {
          expect(enableControl().props.disabled).toBe(!enablePending);
          expect(words()).toContain("Checking trigger settings");
          if (enablePending) {
            expect(enableControl().props.checked).toBe(true);
            expect(words()).toContain("Turns on when saved");
            expect(button("Save workflow").props.disabled).toBe(true);
          }
        } finally {
          await act(async () => release());
        }
        await drain();
        expect(enableControl().props.disabled).toBe(false);
        expect(fixture.metadataReads).toEqual(reads);
        expect(button("Save workflow").props.disabled).toBe(false);
      });
    }),
);

it.effect.each([false, true])(
  "shows saved configuration alongside recovery when automatic VM runs are unavailable (saved on: %s)",
  (enabled) =>
    Effect.gen(function* () {
      yield* serveRequests;
      yield* Effect.promise(async () => {
        await mountTrigger({ ...triggerInitial, enabled }, true);
        expect(words()).toContain(enabled ? "Saved rule on" : "Saved rule off");
        expect(words()).toContain("Automatic VM runs unavailable");
        expect(words()).toContain("Choose a Machine target");
        expect(renderer.root.findAllByProps({ "data-picker": true })).toHaveLength(0);
        expect(fixture.metadataReads).toHaveLength(0);
        expect(saveTrigger).not.toHaveBeenCalled();
      });
    }),
);

it.effect(
  "enables a VM trigger before any webhook delivery is verified and discloses repository secrets",
  () =>
    Effect.gen(function* () {
      yield* serveRequests;
      yield* Effect.promise(async () => {
        await mountTrigger(triggerInitial, true, true);
        expect(words()).not.toContain("Event delivery not verified");
        expect(words()).toContain(
          "Automatic VM runs write this repository’s env files, including their secrets.",
        );
        expect(enableControl().props.disabled).toBe(false);
        await act(() => enableControl().props.onClick());
        await drain();
        await click("Save workflow");
        expect(saveTrigger).toHaveBeenCalledWith({ ...triggerInitial, enabled: true });
      });
    }),
);

it.effect(
  "explicitly removes an incomplete off trigger before saving the workflow without it",
  () =>
    Effect.gen(function* () {
      yield* serveRequests;
      yield* Effect.promise(async () => {
        await mountTrigger({
          enabled: false,
          trigger: {
            provider: "linear",
            connectionId: "connection",
            grantId: "grant",
            teamId: "",
            event: "issue_created",
            labelIds: [],
          },
        });
        expect(button("Save workflow").props.disabled).toBe(true);
        await openTriggerActions();
        await act(() => button("Remove trigger").props.onClick());
        expect(button("Save workflow").props.disabled).toBe(false);
        await act(() => button("Save workflow").props.onClick());
        expect(saveTrigger).toHaveBeenCalledWith({ enabled: false, trigger: null });
      });
    }),
);
