import assert from "node:assert/strict";
import { test } from "node:test";
import { createPdfPreviewUrl } from "../client/pdf-preview.ts";

test("desktop preview receives a local PDF blob URL with the original bytes", async () => {
  const content = Buffer.from("%PDF-1.0\n%\xff\xfe\n", "latin1");
  const encoded = content.toString("base64");
  const url = createPdfPreviewUrl(encoded);
  try {
    assert.ok(url.startsWith("blob:"));
    const response = await fetch(url);
    assert.equal(response.headers.get("content-type"), "application/pdf");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), content);
  } finally {
    URL.revokeObjectURL(url);
  }

  // Exercise fallback decoder when Uint8Array.fromBase64 is unavailable.
  const ctor = Uint8Array as Uint8ArrayConstructor & { fromBase64?: unknown };
  const originalFromBase64 = ctor.fromBase64;
  ctor.fromBase64 = undefined;
  let fallbackUrl = "";
  try {
    fallbackUrl = createPdfPreviewUrl(encoded);
    const response = await fetch(fallbackUrl);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), content);
  } finally {
    ctor.fromBase64 = originalFromBase64;
    if (fallbackUrl) URL.revokeObjectURL(fallbackUrl);
  }
});
