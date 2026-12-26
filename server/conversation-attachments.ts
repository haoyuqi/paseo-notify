import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { maxAttachmentBytes } from "./event-input.ts";
import type { AttachmentMetadata } from "./event-store.ts";

export interface AttachmentReference {
  path: string;
  mime: string;
}

// Never derive a path from the display name or from client-supplied paths.
async function verifiedReference(directory: string, file: AttachmentMetadata): Promise<AttachmentReference> {
  if (!/^[a-f0-9]{64}$/.test(file.sha256) || file.size < 1 || file.size > maxAttachmentBytes) {
    throw new Error("Invalid attachment metadata");
  }
  const path = resolve(directory, file.sha256);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== file.size) throw new Error("Invalid attachment file");
    const bytes = await handle.readFile();
    if (createHash("sha256").update(bytes).digest("hex") !== file.sha256) {
      throw new Error("Attachment integrity check failed");
    }
    return { path, mime: file.mime };
  } finally {
    await handle.close();
  }
}

export async function prepareAttachmentPaths(
  directory: string,
  files: readonly AttachmentMetadata[],
): Promise<AttachmentReference[]> {
  return Promise.all(files.map(file => verifiedReference(directory, file)));
}
