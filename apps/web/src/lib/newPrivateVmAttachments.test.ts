import { EnvironmentId, type ChatFileAttachment } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import {
  PrivateVmAttachmentNeedsReattach,
  preparePrivateVmAttachments,
} from "./newPrivateVmAttachments";

const mocks = vi.hoisted(() => ({
  recover: vi.fn(),
  readUpload: vi.fn(),
  startUpload: vi.fn(),
  retryUpload: vi.fn(),
  awaitUploads: vi.fn(),
  uploaded: vi.fn(),
}));

vi.mock("./movedThreadDraft", () => ({ recoverMovedDraftFile: mocks.recover }));
vi.mock("./attachmentUploadQueue", () => ({
  readAttachmentUpload: mocks.readUpload,
  startAttachmentUpload: mocks.startUpload,
  retryAttachmentUpload: mocks.retryUpload,
  awaitAttachmentUploads: mocks.awaitUploads,
  getUploadedAttachments: mocks.uploaded,
}));

it("keeps staged VM files when another source file needs reattaching", async () => {
  const sourceEnvironmentId = EnvironmentId.make("local");
  const targetEnvironmentId = EnvironmentId.make("vm");
  const first: ChatFileAttachment = {
    id: "local-first",
    type: "file",
    name: "first.txt",
    mimeType: "text/plain",
    sizeBytes: 3,
  };
  const second: ChatFileAttachment = { ...first, id: "local-second", name: "second.txt" };
  const input = {
    sourceEnvironmentId,
    targetEnvironmentId,
    commandId: "first-prompt",
    attachments: [first, second],
  };
  const firstFile = new File(["abc"], first.name, { type: "text/plain" });
  const reattached = new File(["def!"], second.name, { type: "text/plain" });
  mocks.recover.mockResolvedValueOnce(firstFile).mockResolvedValueOnce(null);
  const firstUpload = { ...first, id: "vm-first" };
  const secondUpload = { ...second, id: "vm-second", sizeBytes: reattached.size };
  mocks.uploaded.mockReturnValueOnce([firstUpload]).mockReturnValueOnce([secondUpload]);

  await expect(
    preparePrivateVmAttachments({ ...input, fileOverrides: new Map() }),
  ).rejects.toMatchObject({
    name: PrivateVmAttachmentNeedsReattach.name,
    attachmentId: second.id,
  });
  expect(mocks.recover).toHaveBeenLastCalledWith(
    expect.objectContaining({
      uploadedAttachmentId: second.id,
      uploadEnvironmentId: sourceEnvironmentId,
    }),
    expect.any(AbortSignal),
  );
  const firstQueueId = mocks.startUpload.mock.calls[0]![0].image.id;
  mocks.readUpload.mockImplementation((id) =>
    id === firstQueueId
      ? { status: "ready", environmentId: targetEnvironmentId, attachmentId: firstUpload.id }
      : undefined,
  );

  await expect(
    preparePrivateVmAttachments({ ...input, fileOverrides: new Map([[second.id, reattached]]) }),
  ).resolves.toEqual([firstUpload, secondUpload]);
  expect(mocks.recover).toHaveBeenCalledTimes(2);
  expect(mocks.startUpload).toHaveBeenCalledTimes(2);
  expect(mocks.startUpload).toHaveBeenLastCalledWith({
    environmentId: targetEnvironmentId,
    image: expect.objectContaining({ file: reattached, sizeBytes: reattached.size }),
  });
});
