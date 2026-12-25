import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clampPageIndex,
  computeInlinePageFrame,
  makePdfPageCacheKey,
  PDF_MAX_ZOOM,
  PDF_MIN_ZOOM,
  PDF_ZOOM_STEP,
  quantizePdfRenderWidth,
  stepPdfZoom,
} from "../client/pdf-preview.ts";
import { MAX_PDF_RENDER_WIDTH, MIN_PDF_RENDER_WIDTH } from "../shared/rpc.ts";

test("quantizes DPR-aware PDF render widths into bounded 128px buckets", () => {
  assert.equal(quantizePdfRenderWidth(320, 1, 1), 384);
  assert.equal(quantizePdfRenderWidth(320, 2, 1), 640);
  assert.equal(quantizePdfRenderWidth(320, 3, 1), 640); // DPR capped at 2
  assert.equal(quantizePdfRenderWidth(600, 2, 1.5), 1920);
  assert.equal(quantizePdfRenderWidth(900, 2, 2.5), MAX_PDF_RENDER_WIDTH);
  assert.equal(quantizePdfRenderWidth(40, 1, 1), MIN_PDF_RENDER_WIDTH);
});

test("fits inline PDF page frames inside container bounds while preserving aspect ratio", () => {
  // Portrait US Letter inside desktop container: constrained by maxHeight
  const portrait = computeInlinePageFrame({ width: 612, height: 792 }, 640, 600);
  assert.equal(portrait.height, 600);
  assert.equal(portrait.width, Math.round(600 / (792 / 612)));

  // Landscape slide inside desktop container: constrained by containerWidth
  const landscape = computeInlinePageFrame({ width: 960, height: 540 }, 640, 600);
  assert.equal(landscape.width, 640);
  assert.equal(landscape.height, 360);

  // Portrait page on compact mobile screen: constrained by containerWidth
  const mobile = computeInlinePageFrame({ width: 612, height: 792 }, 300, 480);
  assert.equal(mobile.width, 300);
  assert.equal(mobile.height, Math.round(300 * (792 / 612)));
});

test("clamps page indices, zoom levels, and builds deterministic cache keys", () => {
  assert.equal(clampPageIndex(-1, 3), 0);
  assert.equal(clampPageIndex(1, 3), 1);
  assert.equal(clampPageIndex(9, 3), 2);
  assert.equal(clampPageIndex(0, 0), 0);

  assert.equal(stepPdfZoom(PDF_MIN_ZOOM, -PDF_ZOOM_STEP), PDF_MIN_ZOOM);
  assert.equal(stepPdfZoom(PDF_MIN_ZOOM, PDF_ZOOM_STEP), 1.25);
  assert.equal(stepPdfZoom(PDF_MAX_ZOOM, PDF_ZOOM_STEP), PDF_MAX_ZOOM);

  assert.equal(makePdfPageCacheKey("evt-1", 0, 2, 768), "evt-1:0:2:768");
});
