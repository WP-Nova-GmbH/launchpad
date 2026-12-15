import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { ClaudeSessionManifest } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { WORKFLOW_VM_CLAUDE_HOME } from "../vmWorkloadCommand.ts";
import { verifyRestoredWorkflowNativeHome } from "./ThreadVmWorkflowRestore.ts";

const sessionId = "2222aaaa-3333-4444-8555-666677778888";
const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
const readerShim = (reader: string) => `
import importlib.util, os, sys
spec = importlib.util.spec_from_file_location("reader", ${JSON.stringify(reader)})
reader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reader)
reader.CLAUDE_HOME = os.getcwd()
reader.main(sys.argv[1], sys.stdin.buffer, sys.stdout.buffer)
`;

const restoredHome = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const raw = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const home = path.join(root, "claude-home");
  const project = path.join(home, "projects", "-workspace-project");
  yield* fs.makeDirectory(path.join(project, sessionId, "tool-results"), { recursive: true });
  yield* fs.writeFileString(path.join(project, `${sessionId}.jsonl`), "session\n");
  yield* fs.writeFileString(path.join(project, sessionId, "tool-results", "t1.txt"), "output");
  const reader = path.resolve(
    import.meta.dirname,
    "../../../../infra/e2b/template/workflow-checkpoint-reader.py",
  );
  const spawner = ChildProcessSpawner.make((command) => {
    if (ChildProcess.isPipedCommand(command)) return raw.spawn(command);
    const args = command.args.map((arg) =>
      arg === "/opt/launchpad/bin/launchpad-workflow-checkpoint-reader.py"
        ? `-c${readerShim(reader)}`
        : arg,
    );
    const cwd = command.options.cwd === WORKFLOW_VM_CLAUDE_HOME ? home : command.options.cwd;
    return raw.spawn(ChildProcess.make(command.command, args, { ...command.options, cwd }));
  });
  const manifest: ClaudeSessionManifest = {
    format: "claude-session-v1",
    sessionId,
    sourceCwd: "/workspace/project",
    claudeVersion: null,
    sha256: sha256("session\n"),
    sizeBytes: 8,
    files: [{ name: "tool-results/t1.txt", sha256: sha256("output"), sizeBytes: 6 }],
    resume: {},
    history: { messageCount: 1, lastMessageUuid: "u1" },
  };
  const verify = (expected: ClaudeSessionManifest) =>
    verifyRestoredWorkflowNativeHome(expected, root).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.scoped,
    );
  return { fs, path, project, manifest, verify };
});

it.layer(NodeServices.layer)("restored workflow Claude home", (it) => {
  it.effect("accepts the saved session and refuses changed or extra sidecar files", () =>
    Effect.gen(function* () {
      const { fs, path, project, manifest, verify } = yield* restoredHome();
      yield* verify(manifest);
      yield* Effect.flip(
        verify({ ...manifest, files: [{ ...manifest.files[0]!, sha256: sha256("other!") }] }),
      );
      yield* Effect.flip(verify({ ...manifest, sha256: sha256("changed") }));
      yield* fs.writeFileString(path.join(project, sessionId, "tool-results", "t2.txt"), "more");
      yield* Effect.flip(verify(manifest));
    }),
  );
});
