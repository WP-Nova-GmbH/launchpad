import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { exportWorkflowClaudeConversation } from "./WorkflowClaudeConversation.ts";

const sessionId = "2222aaaa-3333-4444-8555-666677778888";
const record = (type: string, uuid: string, parentUuid: string | null) =>
  `{"type":"${type}","uuid":"${uuid}","parentUuid":${parentUuid === null ? "null" : `"${parentUuid}"`},"sessionId":"${sessionId}","cwd":"/workspace/project","version":"2.1.337","message":{"role":"${type}","content":"kiwi"}}`;
const session = `${record("user", "u1", null)}\n${record("assistant", "a1", "u1")}\n`;

const readerShim = (reader: string) => `
import importlib.util, os, sys
spec = importlib.util.spec_from_file_location("reader", ${JSON.stringify(reader)})
reader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reader)
reader.CLAUDE_HOME = os.getcwd()
reader.main(sys.argv[1], sys.stdin.buffer, sys.stdout.buffer)
`;

it.layer(NodeServices.layer)("Workflow Claude conversation export", (it) => {
  it.effect("exports the session and its sidecar through the workflow reader only", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const raw = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const home = path.join(root, "claude-home");
      const project = path.join(home, "projects", "-workspace-project");
      yield* fs.makeDirectory(path.join(project, sessionId, "tool-results"), { recursive: true });
      yield* fs.writeFileString(path.join(project, `${sessionId}.jsonl`), session);
      yield* fs.writeFileString(path.join(project, sessionId, "tool-results", "t1.txt"), "output");
      yield* fs.writeFileString(path.join(home, ".credentials.json"), "private-credential");
      const reader = path.resolve(
        import.meta.dirname,
        "../../../../../infra/e2b/template/workflow-checkpoint-reader.py",
      );
      const spawned: string[] = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isPipedCommand(command)) return raw.spawn(command);
        spawned.push(`${command.options.cwd} ${command.args.at(-1)}`);
        const args = command.args.map((arg) =>
          arg === "/opt/launchpad/bin/launchpad-workflow-checkpoint-reader.py"
            ? `-c${readerShim(reader)}`
            : arg,
        );
        return raw.spawn(ChildProcess.make(command.command, args, command.options));
      });
      const archive = yield* exportWorkflowClaudeConversation(spawner, {
        claudeHome: home,
        sessionId,
        sourceCwd: "/",
        resumeCursor: { resume: sessionId },
        artifactRoot: path.join(root, "artifacts"),
        readHistory: () => Effect.succeed([{ uuid: "u1" }, { uuid: "a1" }]),
      });
      expect(spawned).toEqual([`${home} conversation-files`, `${home} capture`]);
      expect(archive.manifest).toMatchObject({
        sessionId,
        files: [{ name: "tool-results/t1.txt" }],
        history: { messageCount: 2, lastMessageUuid: "a1" },
      });
      expect(yield* fs.readFileString(path.join(archive.directory, "session.jsonl"))).toBe(session);
      expect(yield* fs.readDirectory(path.join(root, "artifacts"))).toHaveLength(1);
    }),
  );
});
