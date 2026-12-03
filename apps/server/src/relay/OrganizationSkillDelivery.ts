// @effect-diagnostics nodeBuiltinImport:off - Atomic directory publication distinguishes EEXIST/ENOTEMPTY, and validates directory entries without following links.
import { ORGANIZATION_SKILL_MANIFEST_FILE, OrganizationSkillName } from "@t3tools/contracts";
import type { RelayExecutorOrganizationSkill } from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/unstable/http/FetchHttpClient";
import * as HttpClient from "effect/unstable/http/HttpClient";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { readManagedExecutorRelayConfig } from "../cloud/machineEnrollment.ts";
import { ServerConfig } from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { WorkflowVmGuest } from "../vmWorkloadCommand.ts";
import { readInstalledThreadVm } from "./ThreadVmEnrollment.ts";
import { makeExecutorRelayApiClient } from "./executorRelayClient.ts";

interface Pass {
  readonly threadId: string;
  readonly passId: string;
  readonly jobId?: string;
}
interface Manifest {
  readonly name: string;
  readonly path: string;
}
interface Selection extends Pass {
  readonly names: readonly string[];
}

export class OrganizationSkillDeliveryError extends Schema.TaggedError<OrganizationSkillDeliveryError>()(
  "OrganizationSkillDeliveryError",
  { reason: Schema.Literals(["missing", "unavailable"]), message: Schema.String },
) {}

const unavailable = (
  message = "Could not load the selected organization skills. Retry when the relay is available.",
) => new OrganizationSkillDeliveryError({ reason: "unavailable", message });

export interface OrganizationSkillDeliveryShape {
  readonly stage: (
    input: Selection,
  ) => Effect.Effect<readonly Manifest[], OrganizationSkillDeliveryError>;
  readonly authorizePaths: (
    threadId: string,
    paths: readonly Manifest[],
  ) => Effect.Effect<void, OrganizationSkillDeliveryError>;
  readonly canReadStagedFile: (
    threadId: string,
    file: string,
    selectedPaths?: readonly Manifest[],
  ) => Effect.Effect<boolean>;
  readonly release: (pass: Pass) => Effect.Effect<void, OrganizationSkillDeliveryError>;
  readonly releaseThread: (threadId: string) => Effect.Effect<void, OrganizationSkillDeliveryError>;
}

export const OrganizationSkillDelivery = Context.Reference<OrganizationSkillDeliveryShape>(
  "launchpad/relay/OrganizationSkillDelivery",
  {
    defaultValue: () => ({
      stage: ({ names }) => (names.length ? Effect.fail(unavailable()) : Effect.succeed([])),
      authorizePaths: (_, paths) => (paths.length ? Effect.fail(unavailable()) : Effect.void),
      canReadStagedFile: () => Effect.succeed(false),
      release: () => Effect.void,
      releaseThread: () => Effect.void,
    }),
  },
);

const isName = Schema.is(OrganizationSkillName);
const digest = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
const passDirectory = (root: string, input: Pass) =>
  NodePath.join(root, digest(input.threadId), digest(JSON.stringify([input.jobId, input.passId])));
const isFsError = (error: unknown, code: string) =>
  error instanceof Error && "code" in error && error.code === code;
const storageError = () =>
  unavailable("Could not read or save the selected organization skill files.");
const io = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: storageError });

/** Publish the complete selection with one rename. Concurrent retries may stage twice,
 * but every consumer reads the same winning copy, even across a controller restart. */
export const stageOrganizationSkillFiles = Effect.fn("OrganizationSkillDelivery.stageFiles")(
  function* (
    root: string,
    input: Selection,
    fetch: Effect.Effect<readonly RelayExecutorOrganizationSkill[], OrganizationSkillDeliveryError>,
  ) {
    const names = [...new Set(input.names)];
    if (!names.length) return [];
    if (names.length > 32 || !names.every(isName))
      return yield* unavailable("Invalid organization skill selection.");
    const target = passDirectory(root, input);
    const readPinned = () =>
      io(async () => {
        let entries;
        try {
          entries = await NodeFSP.readdir(target, { withFileTypes: true });
        } catch (error) {
          if (isFsError(error, "ENOENT")) return null;
          throw error;
        }
        if (
          entries.length !== names.length ||
          entries.some((entry) => !entry.isDirectory() || !names.includes(entry.name))
        )
          throw new Error("Pinned skill selection differs.");
        return names.map((name) => ({
          name,
          path: NodePath.join(target, name, ORGANIZATION_SKILL_MANIFEST_FILE),
        }));
      });
    const pinned = yield* readPinned();
    if (pinned) return pinned;
    const skills = yield* fetch;
    const missing = names.filter((name) => !skills.some((skill) => skill.name === name));
    if (missing.length) {
      // Another request may already have pinned the previous version before this fetch.
      const winner = yield* readPinned();
      if (winner) return winner;
      return yield* new OrganizationSkillDeliveryError({
        reason: "missing",
        message: `Missing organization skill: ${missing.join(", ")}. Restore it and retry.`,
      });
    }
    yield* io(async () => {
      const thread = NodePath.dirname(target);
      await NodeFSP.mkdir(thread, { recursive: true, mode: 0o755 });
      // The VM server may run with umask 077. The workflow UID needs to traverse
      // this directory; its ancestors already enforce the Machine/VM boundary.
      await NodeFSP.chmod(thread, 0o711);
      const temporary = await NodeFSP.mkdtemp(NodePath.join(thread, ".pending-"));
      try {
        for (const name of names) {
          const skill = skills.find((current) => current.name === name)!;
          const directory = NodePath.join(temporary, name);
          await NodeFSP.mkdir(directory, { mode: 0o755 });
          await NodeFSP.chmod(directory, 0o755);
          for (const file of skill.files) {
            const segments = file.path.split("/");
            if (
              segments.some(
                (part) => part === "." || part === ".." || !/^[A-Za-z0-9._-]+$/.test(part),
              )
            )
              throw new Error("Invalid organization skill file path.");
            let parent = directory;
            for (const part of segments.slice(0, -1)) {
              parent = NodePath.join(parent, part);
              await NodeFSP.mkdir(parent, { recursive: true, mode: 0o755 });
              await NodeFSP.chmod(parent, 0o755);
            }
            const filePath = NodePath.join(directory, file.path);
            await NodeFSP.writeFile(filePath, file.content, { flag: "wx" });
            await NodeFSP.chmod(filePath, file.content.startsWith("#!") ? 0o555 : 0o444);
          }
        }
        await NodeFSP.chmod(temporary, 0o711);
        try {
          await NodeFSP.rename(temporary, target);
        } catch (error) {
          if (!isFsError(error, "EEXIST") && !isFsError(error, "ENOTEMPTY")) throw error;
        }
      } finally {
        await NodeFSP.rm(temporary, { recursive: true, force: true });
      }
    });
    const installed = yield* readPinned();
    if (!installed) return yield* storageError();
    return installed;
  },
);

function stagedSkillFile(root: string, threadId: string, file: string) {
  const thread = digest(threadId);
  const base = NodePath.join(root, thread);
  const relative = NodePath.relative(base, file);
  const [pass, name, ...files] = relative.split(NodePath.sep);
  if (
    !pass ||
    !/^[a-f0-9]{64}$/.test(pass) ||
    !name ||
    !isName(name) ||
    !files.length ||
    files.some((part) => !/^[A-Za-z0-9._-]+$/.test(part) || part === "." || part === "..") ||
    file !== NodePath.join(base, relative)
  )
    return null;
  return {
    name,
    relative: NodePath.join(thread, relative),
    manifest: NodePath.join(base, pass, name, ORGANIZATION_SKILL_MANIFEST_FILE),
  };
}

/** `selected` restricts a workflow to the current turn. A private VM chat may
 * still need a helper from a previous message on the same thread. */
export const canReadStagedSkillFile = (
  root: string,
  threadId: string,
  file: string,
  selected?: readonly Manifest[],
) => {
  const entry = stagedSkillFile(root, threadId, file);
  if (
    !entry ||
    (selected && !selected.some((item) => item.name === entry.name && item.path === entry.manifest))
  )
    return Effect.succeed(false);
  return io(async () => {
    const realRoot = await NodeFSP.realpath(root);
    return (
      (await NodeFSP.realpath(file)) === NodePath.join(realRoot, entry.relative) &&
      (await NodeFSP.lstat(file)).isFile()
    );
  }).pipe(Effect.catch(() => Effect.succeed(false)));
};

/** Imported thread state may contain paths from another machine. Only locally
 * staged regular manifests for this thread can be sent to a provider. */
export function authorizeStagedSkillPaths(
  root: string,
  threadId: string,
  manifests: readonly Manifest[],
) {
  return Effect.gen(function* () {
    for (const manifest of manifests) {
      if (!(yield* canReadStagedSkillFile(root, threadId, manifest.path, [manifest])))
        return yield* storageError();
    }
  });
}

const vmDirectory = "/var/lib/launchpad/organization-skills";
const make = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const secrets = yield* ServerSecretStore;
  const environment = yield* ServerEnvironment;
  const http = yield* HttpClient.HttpClient;
  const workflowGuest = yield* WorkflowVmGuest;
  const installed = () =>
    readInstalledThreadVm().pipe(
      Effect.provideService(ServerSecretStore, secrets),
      Effect.mapError(() => unavailable()),
    );
  const machineDirectory = NodePath.join(config.stateDir, "organization-skills");
  const root = Effect.map(installed(), (vm) => (vm ? vmDirectory : machineDirectory));
  return {
    stage: Effect.fn("OrganizationSkillDelivery.stage")(function* (input: Selection) {
      if (!input.names.length) return [];
      const vm = yield* installed();
      if (vm && (vm.scope.threadId !== input.threadId || Boolean(input.jobId) !== workflowGuest))
        return yield* unavailable(
          "The selected organization skills cannot be used in this VM thread.",
        );
      if (!vm && !input.jobId)
        return yield* unavailable(
          "Organization skill selections require a private VM chat or an enrolled workflow executor.",
        );
      const fetch = Effect.gen(function* () {
        if (vm) {
          const client = yield* makeExecutorRelayApiClient({
            url: vm.relayUrl,
            issuer: vm.relayIssuer,
            environmentCredential: vm.environmentCredential,
          });
          const result = yield* client.threadEnvironment.fetchThreadOrganizationSkills({
            params: { environmentId: vm.environmentId, threadId: vm.scope.threadId },
            payload: {
              names: input.names,
              generation: vm.scope.generation,
              ...(input.jobId && { jobId: input.jobId }),
            },
          });
          return result.skills;
        }
        const machine = yield* readManagedExecutorRelayConfig(secrets);
        if (!machine)
          return yield* unavailable("This machine is not enrolled as an organization executor.");
        const id = yield* environment.getEnvironmentId;
        const client = yield* makeExecutorRelayApiClient(machine);
        return (yield* client.organizationSkillsServer.resolveOrganizationSkills({
          params: { environmentId: id },
          payload: { names: input.names },
        })).skills;
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.timeout("15 seconds"),
        Effect.mapError((error) =>
          Schema.is(OrganizationSkillDeliveryError)(error) ? error : unavailable(),
        ),
      );
      if (!vm) yield* io(() => NodeFSP.mkdir(machineDirectory, { recursive: true, mode: 0o700 }));
      return yield* stageOrganizationSkillFiles(vm ? vmDirectory : machineDirectory, input, fetch);
    }),
    authorizePaths: (threadId, paths) =>
      paths.length
        ? Effect.flatMap(root, (dir) => authorizeStagedSkillPaths(dir, threadId, paths))
        : Effect.void,
    canReadStagedFile: (threadId, file, selected) => {
      // Claude asks about ordinary project reads too. Avoid reading enrollment
      // or the filesystem for paths outside both skill directories.
      if (
        !file.startsWith(machineDirectory + NodePath.sep) &&
        !file.startsWith(vmDirectory + NodePath.sep)
      )
        return Effect.succeed(false);
      return installed().pipe(
        Effect.flatMap((vm) => {
          if (vm && vm.scope.threadId !== threadId) return Effect.succeed(false);
          return canReadStagedSkillFile(
            vm ? vmDirectory : machineDirectory,
            threadId,
            file,
            vm && !workflowGuest ? undefined : (selected ?? []),
          );
        }),
        Effect.catch(() => Effect.succeed(false)),
      );
    },
    release: (pass) =>
      Effect.flatMap(root, (dir) =>
        io(() => NodeFSP.rm(passDirectory(dir, pass), { recursive: true, force: true })),
      ),
    releaseThread: (threadId) =>
      Effect.flatMap(root, (dir) =>
        io(() =>
          NodeFSP.rm(NodePath.join(dir, digest(threadId)), { recursive: true, force: true }),
        ),
      ),
  } satisfies OrganizationSkillDeliveryShape;
});
export const layer = Layer.effect(OrganizationSkillDelivery, make).pipe(
  Layer.provide(FetchHttpClient.layer),
);
