import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import * as nodeZlib from "node:zlib";
import type { MessagePort } from "node:worker_threads";
import { createPdfRenderer } from "../server/pdf-renderer.ts";
import { pdfiumWorkerMain, type PdfWorkerInitData, type PdfWorkerResponse } from "../server/pdf-worker.ts";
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

test("PDFium renderer sanitizes filesystem errors from readBytes without leaking local paths", async (t) => {
  const renderer = createPdfRenderer({ idleShutdownMs: 60_000 });
  t.after(async () => { await renderer.close(); });

  const secretPath = "/secret/local/attachments/deadbeef";
  const enoent = Object.assign(new Error(`ENOENT: no such file or directory, open '${secretPath}'`), {
    code: "ENOENT",
    path: secretPath,
  });
  await assert.rejects(
    renderer.info("missing-doc", () => { throw enoent; }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal((err as NodeJS.ErrnoException).code, "ENOENT");
      assert.ok(!err.message.includes(secretPath), "Local path must not leak in error message");
      return true;
    },
  );

  const eacces = Object.assign(new Error(`EACCES: permission denied, open '${secretPath}'`), {
    code: "EACCES",
    path: secretPath,
  });
  await assert.rejects(
    renderer.renderPage("unreadable-doc", () => { throw eacces; }, 0, 640),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(!err.message.includes(secretPath), "Local path must not leak in error message");
      return true;
    },
  );
});

test("PDFium renderer keeps workerOpenedKeys in sync when renderPage fails after evicting an older doc", async (t) => {
  const renderer = createPdfRenderer({ idleShutdownMs: 60_000 });
  t.after(async () => { await renderer.close(); });

  const docs = Array.from({ length: 5 }, (_, i) => buildSyntheticPdf([`Doc ${i + 1}`]));
  // Fill worker openDocs (capacity 4) with doc-1..doc-4.
  for (let i = 0; i < 4; i += 1) {
    await renderer.info(`sync-doc-${i + 1}`, () => docs[i]!);
  }
  // Open doc-5 via renderPage with an out-of-range page: ensureDocument() opens doc-5 and evicts doc-1,
  // then renderPage() throws a non-fatal error.
  await assert.rejects(
    renderer.renderPage("sync-doc-5", () => docs[4]!, 99, 640),
    /out of range/,
  );

  // Now render doc-1 again: renderer must know doc-1 was evicted and re-send its bytes instead of failing
  // with "Missing PDF attachment bytes".
  let reloaded = false;
  const page = await renderer.renderPage("sync-doc-1", () => {
    reloaded = true;
    return docs[0]!;
  }, 0, 512);
  assert.equal(reloaded, true);
  assert.equal(page.width, 512);
});

test("pdfiumWorkerMain clears rejected pdfiumPromise so a transient init error does not poison the worker", async () => {
  class FakePort extends EventEmitter {
    readonly sent: PdfWorkerResponse[] = [];
    postMessage(msg: PdfWorkerResponse): void {
      this.sent.push(msg);
    }
  }
  const port = new FakePort();
  // Factory fails once with a non-fatal error, then succeeds on retry.
  let attempts = 0;
  (globalThis as Record<string, unknown>).__testPdfiumInitAttempts = () => {
    attempts += 1;
    if (attempts === 1) throw new Error("transient init failure");
    return {
      _FPDF_InitLibraryWithConfig: () => {},
      _FPDF_LoadMemDocument: () => 1,
      _FPDF_GetLastError: () => 0,
      _FPDF_GetPageCount: () => 1,
      _FPDF_LoadPage: () => 1,
      _FPDF_GetPageWidth: () => 100,
      _FPDF_GetPageHeight: () => 100,
      _FPDF_ClosePage: () => {},
      _FPDF_CloseDocument: () => {},
      _FPDFBitmap_CreateEx: () => 1,
      _FPDFBitmap_FillRect: () => {},
      _FPDF_RenderPageBitmap: () => {},
      _FPDFBitmap_Destroy: () => {},
      wasmExports: { malloc: () => 1, free: () => {} },
      HEAPU8: new Uint8Array(1024),
    };
  };
  try {
    const initData: PdfWorkerInitData = {
      glue: "async () => globalThis.__testPdfiumInitAttempts()",
      importMetaName: "import_meta",
      wasm: {},
      maxPages: 10,
      maxPageDimensionPt: 14_400,
      maxPixels: 1_000_000,
      maxHeight: 2048,
      maxImageBytes: 1_000_000,
      maxAuditDepth: 64,
      maxAuditObjects: 1000,
      maxStreamDecodedBytes: 1_000_000,
      maxTotalDecodedBytes: 4_000_000,
      minWidth: 160,
      maxWidth: 1600,
    };
    pdfiumWorkerMain(
      port as unknown as MessagePort,
      initData,
      (rgba, w, h, level, fallback) => encodeRgbPng(rgba, w, h, nodeZlib, level, fallback),
      () => ({ ok: true }),
    );

    const bytes = new Uint8Array([1, 2, 3, 4]);
    port.emit("message", { id: 1, op: "info", key: "k1", bytes });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(port.sent[0]?.ok, false);
    assert.equal(port.sent[0]?.ok === false && port.sent[0].fatal, false);

    port.emit("message", { id: 2, op: "info", key: "k1", bytes });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(port.sent[1]?.ok, true);
    assert.equal(attempts, 2);
  } finally {
    delete (globalThis as Record<string, unknown>).__testPdfiumInitAttempts;
  }
});

test("encodeRgbPng reuses Sub-filtered scanlines on fallback compression and emits valid PNG", () => {
  const width = 32;
  const height = 16;
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = (i * 7) & 0xff;
    rgba[i + 1] = (i * 13) & 0xff;
    rgba[i + 2] = (i * 29) & 0xff;
    rgba[i + 3] = 255;
  }

  const deflateInputs: unknown[] = [];
  const levels: number[] = [];
  const spyZlib: typeof nodeZlib = {
    ...nodeZlib,
    deflateSync(buf: nodeZlib.InputType, opts?: nodeZlib.ZlibOptions) {
      deflateInputs.push(buf);
      levels.push(opts?.level ?? -1);
      return nodeZlib.deflateSync(buf, opts);
    },
  };

  // Trigger fallback by setting maxBytes below the level-1 PNG length.
  const level1 = encodeRgbPng(rgba, width, height, nodeZlib, 1);
  const level6 = encodeRgbPng(rgba, width, height, nodeZlib, 6);
  const withFallback = encodeRgbPng(rgba, width, height, spyZlib, 1, {
    maxBytes: level1.length - 1,
    level: 6,
  });

  assert.deepEqual(levels, [1, 6]);
  assert.equal(deflateInputs[0], deflateInputs[1], "Fallback compression must reuse the filtered scanlines buffer");
  assert.ok(withFallback.equals(level6), "Fallback output must match direct level-6 PNG byte-for-byte");
});
