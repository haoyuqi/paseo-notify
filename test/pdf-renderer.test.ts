import assert from "node:assert/strict";
import { test } from "node:test";
import { createPdfRenderer } from "../server/pdf-renderer.ts";
import { encodeRgbPng } from "../server/png.ts";
import { buildSyntheticPdf } from "./pdf-fixture.ts";

test("encodeRgbPng emits a valid PNG signature, IHDR dimensions, and composites alpha onto white", () => {
  const rgba = new Uint8Array([
    255, 0, 0, 255,     // opaque red
    0, 0, 0, 0,         // transparent -> white
    0, 255, 0, 128,     // semi-transparent green
    0, 0, 255, 255,     // opaque blue
  ]);
  const png = encodeRgbPng(rgba, 2, 2);
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.subarray(12, 16).toString("ascii"), "IHDR");
  assert.equal(png.readUInt32BE(16), 2);
  assert.equal(png.readUInt32BE(20), 2);
  assert.equal(png[24], 8);
  assert.equal(png[25], 2);
  assert.throws(() => encodeRgbPng(rgba, 0, 2), /Invalid PNG dimensions/);
  assert.throws(() => encodeRgbPng(new Uint8Array(4), 2, 2), /smaller/);
});

test("PDFium worker renders multi-page PDFs, caches results, evicts old open docs, and rejects bad inputs", async (t) => {
  const renderer = createPdfRenderer({ idleShutdownMs: 60_000 });
  t.after(async () => { await renderer.close(); });

  const pdfBytes = buildSyntheticPdf(["Summary Page One", "Details Page Two"]);
  let reads = 0;
  const readBytes = () => {
    reads += 1;
    return pdfBytes;
  };

  const info = await renderer.info("doc-1", readBytes);
  assert.equal(info.pageCount, 2);
  assert.deepEqual(info.pages, [
    { width: 612, height: 792 },
    { width: 612, height: 792 },
  ]);
  assert.equal(reads, 1);

  // Info cache hit skips worker & disk read.
  const cachedInfo = await renderer.info("doc-1", readBytes);
  assert.deepEqual(cachedInfo, info);
  assert.equal(reads, 1);

  // Render pages 0 and 1 (concurrent requests deduplicate).
  const [page0a, page0b, page1] = await Promise.all([
    renderer.renderPage("doc-1", readBytes, 0, 640),
    renderer.renderPage("doc-1", readBytes, 0, 640),
    renderer.renderPage("doc-1", readBytes, 1, 640),
  ]);
  assert.deepEqual(page0a, page0b);
  assert.equal(page0a.mime, "image/png");
  assert.equal(page0a.width, 640);
  assert.equal(page0a.height, Math.round(640 * (792 / 612)));
  assert.equal(Buffer.from(page0a.base64, "base64").subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.notEqual(page0a.base64, page1.base64);

  // Page cache hit skips worker.
  const page0Cached = await renderer.renderPage("doc-1", readBytes, 0, 640);
  assert.equal(page0Cached.base64, page0a.base64);

  // Open >4 distinct documents so the worker evicts doc-1, then re-render doc-1 at a new width.
  for (let i = 2; i <= 6; i += 1) {
    const extra = buildSyntheticPdf([`Extra document ${i}`], { width: 500, height: 300 });
    const extraInfo = await renderer.info(`doc-${i}`, () => extra);
    assert.equal(extraInfo.pageCount, 1);
    assert.deepEqual(extraInfo.pages[0], { width: 500, height: 300 });
  }
  const page0Reloaded = await renderer.renderPage("doc-1", readBytes, 0, 512);
  assert.equal(page0Reloaded.width, 512);
  assert.ok(reads >= 2, "Evicted document bytes should be reloaded seamlessly");

  // Out-of-range page and invalid PDF bytes fail cleanly without poisoning the worker.
  await assert.rejects(renderer.renderPage("doc-1", readBytes, 5, 640), /out of range/);
  await assert.rejects(
    renderer.info("corrupt-doc", () => Buffer.from("%PDF-1.4\nnot a real pdf")),
    /PDF could not be opened/,
  );

  // Worker remains healthy after rejected documents.
  const afterError = await renderer.renderPage("doc-1", readBytes, 1, 512);
  assert.equal(afterError.width, 512);
});

test("PDFium renderer rejects requests cleanly after close", async () => {
  const renderer = createPdfRenderer();
  await renderer.close();
  await assert.rejects(renderer.info("closed-doc", () => buildSyntheticPdf(["Page 1"])), /closed/);
});
