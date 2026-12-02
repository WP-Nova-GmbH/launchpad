import * as Schema from "effect/Schema";

export class ThreadWorkspaceTransferError extends Schema.TaggedError<ThreadWorkspaceTransferError>()(
  "ThreadWorkspaceTransferError",
  { message: Schema.String },
) {}
export const workspaceFailure = (message: string) => new ThreadWorkspaceTransferError({ message });

export class ThreadWorkspaceOmittedFileError extends Schema.TaggedError<ThreadWorkspaceOmittedFileError>()(
  "ThreadWorkspaceOmittedFileError",
  { message: Schema.String },
) {}
