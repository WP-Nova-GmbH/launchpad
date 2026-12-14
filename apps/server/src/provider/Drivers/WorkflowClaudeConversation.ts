import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { ChildProcessSpawner } from "effect/unstable/process";
import { VmCoordinatorProcess } from "../../vmWorkloadCommand.ts";
import {
  listWorkflowConversationFiles,
  stageWorkflowCheckpoint,
} from "../../vcs/WorkflowCheckpointReader.ts";
import {
  ClaudeConversationTransferError,
  exportClaudeConversation,
} from "./ClaudeConversationTransfer.ts";

export const exportWorkflowClaudeConversation = Effect.fn("exportWorkflowClaudeConversation")(
  function* (
    spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
    input: Omit<Parameters<typeof exportClaudeConversation>[0], "environment"> & {
      readonly claudeHome: string;
    },
  ) {
    const fs = yield* FileSystem.FileSystem;
    const { claudeHome, ...exported } = input;
    const files = yield* listWorkflowConversationFiles(spawner, claudeHome, input.sessionId);
    if (
      !files.some((file) => file.endsWith(`/${input.sessionId}.jsonl`)) ||
      files.some((file) => !file.startsWith("projects/"))
    )
      return yield* new ClaudeConversationTransferError({
        message: "The workflow's Claude conversation could not be read.",
      });
    yield* fs.makeDirectory(input.artifactRoot, { recursive: true, mode: 0o700 });
    const snapshot = yield* fs.makeTempDirectoryScoped({
      directory: input.artifactRoot,
      prefix: "claude-source-",
    });
    yield* stageWorkflowCheckpoint(spawner, claudeHome, snapshot, files);
    return yield* exportClaudeConversation({
      ...exported,
      environment: { CLAUDE_CONFIG_DIR: snapshot },
    }).pipe(Effect.provideService(VmCoordinatorProcess, true));
  },
  Effect.provideService(VmCoordinatorProcess, false),
  Effect.scoped,
);
