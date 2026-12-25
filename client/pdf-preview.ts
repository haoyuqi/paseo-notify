import { MAX_PDF_RENDER_WIDTH, MIN_PDF_RENDER_WIDTH } from "../shared/rpc.ts";

export const PDF_MIN_ZOOM = 1;
export const PDF_MAX_ZOOM = 2.5;
export const PDF_ZOOM_STEP = 0.25;
export const PDF_RENDER_WIDTH_BUCKET = 128;

export interface PdfPageDimensions {
  readonly width: number;
  readonly height: number;
}

/**
 * Quantize target render pixel width into 128px buckets so small viewport
 * changes reuse cached pages while keeping crisp DPR-aware rendering.
 */
export function quantizePdfRenderWidth(
  displayWidth: number,
  pixelRatio = 1,
  zoom = 1,
): number {
  const safeDisplay = Number.isFinite(displayWidth) && displayWidth > 0 ? displayWidth : 360;
  const safeDpr = Number.isFinite(pixelRatio) ? Math.min(Math.max(pixelRatio, 1), 2) : 1;
  const safeZoom = Number.isFinite(zoom) ? Math.min(Math.max(zoom, PDF_MIN_ZOOM), PDF_MAX_ZOOM) : 1;
  const raw = Math.ceil((safeDisplay * safeDpr * safeZoom) / PDF_RENDER_WIDTH_BUCKET) * PDF_RENDER_WIDTH_BUCKET;
  return Math.max(MIN_PDF_RENDER_WIDTH, Math.min(MAX_PDF_RENDER_WIDTH, raw));
}

/**
 * Fit a PDF page within an inline container box while preserving aspect ratio.
 */
export function computeInlinePageFrame(
  page: PdfPageDimensions,
  containerWidth: number,
  maxHeight: number,
): PdfPageDimensions {
  const safeContainer = Math.max(160, Number.isFinite(containerWidth) ? containerWidth : 360);
  const safeMaxHeight = Math.max(180, Number.isFinite(maxHeight) ? maxHeight : 520);
  const ratio = page.width > 0 && page.height > 0 ? page.height / page.width : 1.294;

  let width = safeContainer;
  let height = Math.round(width * ratio);
  if (height > safeMaxHeight) {
    height = safeMaxHeight;
    width = Math.max(120, Math.round(height / ratio));
  }
  return { width, height };
}

export function clampPageIndex(page: number, pageCount: number): number {
  if (pageCount <= 0 || !Number.isFinite(page)) return 0;
  return Math.max(0, Math.min(pageCount - 1, Math.trunc(page)));
}

export function stepPdfZoom(current: number, delta: number): number {
  const next = Math.round((current + delta) * 100) / 100;
  return Math.max(PDF_MIN_ZOOM, Math.min(PDF_MAX_ZOOM, next));
}

export function makePdfPageCacheKey(
  eventId: string,
  attachmentIndex: number,
  page: number,
  width: number,
): string {
  return `${eventId}:${attachmentIndex}:${page}:${width}`;
}
