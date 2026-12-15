import {
  ChatFileAttachment,
  ChatImageAttachment,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  isProviderSendTurnSupportedImageMimeType,
  type ChatAttachment,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  readAttachmentUpload,
  retryAttachmentUpload,
  startAttachmentUpload,
} from "./attachmentUploadQueue";
import { recoverMovedDraftFile } from "./movedThreadDraft";

export class PrivateVmAttachmentNeedsReattach extends Error {
  override readonly name = "PrivateVmAttachmentNeedsReattach";

  constructor(
    readonly attachmentId: string,
    message: string,
  ) {
    super(message);
  }
}

const isImageAttachment = Schema.is(ChatImageAttachment);
const isFileAttachment = Schema.is(ChatFileAttachment);

/** Transfer staged files one at a time to keep large drafts from loading all their bytes at once. */
export async function preparePrivateVmAttachments({
  sourceEnvironmentId,
  targetEnvironmentId,
  commandId,
  attachments,
  fileOverrides,
}: {
  readonly sourceEnvironmentId: EnvironmentId;
  readonly targetEnvironmentId: EnvironmentId;
  readonly commandId: string;
  readonly attachments: readonly ChatAttachment[];
  readonly fileOverrides: ReadonlyMap<string, File>;
}): Promise<ChatAttachment[]> {
  if (sourceEnvironmentId === targetEnvironmentId) return [...attachments];

  const uploaded: ChatAttachment[] = [];
  for (const attachment of attachments) {
    if (!isImageAttachment(attachment) && !isFileAttachment(attachment)) {
      throw new Error(`The private VM cannot open the attachment ${attachment.name}.`);
    }
    const replacement = fileOverrides.get(attachment.id);
    const mimeType = replacement?.type || attachment.mimeType;
    const sizeBytes = replacement?.size ?? attachment.sizeBytes;
    if (
      sizeBytes === 0 ||
      (attachment.type === "image"
        ? !isProviderSendTurnSupportedImageMimeType(mimeType) ||
          sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
        : sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES)
    ) {
      throw new PrivateVmAttachmentNeedsReattach(
        attachment.id,
        `Choose a supported replacement for ${attachment.name}.`,
      );
    }
    const metadata = { ...attachment, mimeType, sizeBytes };
    const id = JSON.stringify([
      "new-private-vm",
      commandId,
      sourceEnvironmentId,
      targetEnvironmentId,
      attachment.id,
      replacement ? [mimeType, sizeBytes, replacement.name, replacement.lastModified] : null,
    ]);
    const previous = readAttachmentUpload(id);
    if (previous?.status === "ready") {
      uploaded.push({ ...metadata, id: previous.attachmentId });
      continue;
    }

    const file =
      replacement ??
      (await recoverMovedDraftFile(
        {
          type: "file",
          id: attachment.id,
          name: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
          file: null,
          uploadedAttachmentId: attachment.id,
          uploadEnvironmentId: sourceEnvironmentId,
        },
        AbortSignal.timeout(5 * 60_000),
      ).catch(() => {
        throw new Error(
          `Could not download ${attachment.name} from the source machine. Retry to continue.`,
        );
      }));
    if (!file) {
      throw new PrivateVmAttachmentNeedsReattach(
        attachment.id,
        `Could not retrieve ${attachment.name}. Reattach it to continue in the private VM.`,
      );
    }
    const image =
      metadata.type === "image"
        ? { ...metadata, id, file, previewUrl: "" }
        : { ...metadata, id, file };
    const uploadInput = { environmentId: targetEnvironmentId, image };
    if (readAttachmentUpload(id)?.status === "failed") retryAttachmentUpload(uploadInput);
    else startAttachmentUpload(uploadInput);
    await awaitAttachmentUploads([id]);

    const [result] =
      getUploadedAttachments({
        environmentId: targetEnvironmentId,
        images: [image],
      }) ?? [];
    if (!result) {
      const state = readAttachmentUpload(id);
      throw new Error(
        `Could not upload ${attachment.name} to the private VM. ${state?.status === "failed" ? state.reason : "Retry to continue."}`,
      );
    }
    uploaded.push(result);
  }
  return uploaded;
}
