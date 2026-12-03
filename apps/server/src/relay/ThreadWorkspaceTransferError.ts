import * as Schema from "effect/Schema";

export class ThreadWorkspaceTransferError extends Schema.TaggedError<ThreadWorkspaceTransferError>()(
  "ThreadWorkspaceTransferError",
  { message: Schema.String, requiresRetry: Schema.optionalKey(Schema.Literal(true)) },
) {}
export const workspaceFailure = (message: string) => new ThreadWorkspaceTransferError({ message });
export const quoteWorkspacePath = Schema.encodeSync(Schema.fromJsonString(Schema.String));

export class ThreadWorkspaceOmittedFileError extends Schema.TaggedError<ThreadWorkspaceOmittedFileError>()(
  "ThreadWorkspaceOmittedFileError",
  { message: Schema.String },
) {}
