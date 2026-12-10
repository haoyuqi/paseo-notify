import assert from "node:assert/strict";
import { test } from "node:test";
import { createPdfPreviewUrl } from "../client/pdf-preview.ts";

test("desktop preview receives a local PDF blob URL with the original bytes", async () => {
  const content = Buffer.from("%PDF-1.0\n%\xff\xfe\n", "latin1");
  const url = createPdfPreviewUrl(content.toString("base64"));
  try {
    assert.ok(url.startsWith("blob:"));
    const response = await fetch(url);
    assert.equal(response.headers.get("content-type"), "application/pdf");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), content);
  } finally {
    URL.revokeObjectURL(url);
  }
});
