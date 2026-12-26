import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { prepareAttachmentPaths } from "../server/conversation-attachments.ts";
import { encodeRgbPng } from "../server/png.ts";
import { buildSyntheticPdf } from "./pdf-fixture.ts";

async function fixture(t: TestContext, bytes: Buffer, mime: string) {
  const directory = await mkdtemp(join(tmpdir(), "notify-share-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const file = { name: "fixture", sha256, size: bytes.length, mime };
  const path = join(directory, sha256);
  await writeFile(path, bytes);
  return { directory, file, path };
}

test("attachment references use verified storage paths and reject tampering or symlinks", async (t) => {
  const bytes = encodeRgbPng(new Uint8Array([0, 0, 0, 255]), 1, 1);
  const { directory, file, path } = await fixture(t, bytes, "image/png");
  const prepare = () => prepareAttachmentPaths(directory, [file]);
  assert.deepEqual(await prepare(), [{ path, mime: "image/png" }]);
  await writeFile(path, bytes.subarray(1));
  await assert.rejects(prepare(), /Invalid attachment file/);
  await writeFile(path, Buffer.alloc(bytes.length));
  await assert.rejects(prepare(), /integrity/);
  await rm(path);
  await writeFile(join(directory, "other"), bytes);
  await symlink("other", path);
  await assert.rejects(prepare());
});

test("sharing never uses display names as paths and fails if any reference is missing or invalid", async (t) => {
  const { directory, file, path } = await fixture(t, buildSyntheticPdf(["Test"]), "application/pdf");
  const named = { ...file, name: "../ignored.pdf" };
  assert.deepEqual(await prepareAttachmentPaths(directory, [named]), [{ path, mime: file.mime }]);
  for (const sha256 of ["../invalid", "0".repeat(64)]) {
    await assert.rejects(prepareAttachmentPaths(directory, [file, { ...file, sha256 }]));
  }
});
