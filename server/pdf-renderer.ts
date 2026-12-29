import { Worker } from "node:worker_threads";
import { PDFiumLibrary, PDFiumModule } from "@hyzyla/pdfium/inline";
import { MAX_PDF_PAGES, MAX_PDF_RENDER_WIDTH, MIN_PDF_RENDER_WIDTH } from "../shared/rpc.ts";
import {
  PDF_MAX_AUDIT_DEPTH,
  PDF_MAX_AUDIT_OBJECTS,
  PdfAuditError,
  runPdfSecurityAudit,
} from "./pdf-audit.ts";
import {
  pdfiumWorkerMain,
  type PdfInfoResult,
  type PdfRenderedPage,
  type PdfWorkerInitData,
  type PdfWorkerRequest,
  type PdfWorkerResponse,
  type WasmRuntimeApi,
} from "./pdf-worker.ts";
import { encodeRgbPng } from "./png.ts";

export const PDF_CALL_DEADLINE_MS = 15_000;
export const PDF_VALIDATE_DEADLINE_MS = 5_000;
export const PDF_IDLE_SHUTDOWN_MS = 60_000;
export const PDF_MAX_QUEUE_LENGTH = 16;
export const PDF_MAX_PAGE_DIMENSION_PT = 14_400; // 200 inches
export const PDF_MAX_RENDER_PIXELS = 2048 * 3072;
export const PDF_MAX_RENDER_HEIGHT = 4096;
export const PDF_MAX_IMAGE_BYTES = 2_500_000;
export const PDF_MAX_STREAM_DECODED_BYTES = 4 * 1024 * 1024;
export const PDF_MAX_TOTAL_DECODED_BYTES = 16 * 1024 * 1024;
export const PDF_INFO_CACHE_MAX = 32;
export const PDF_PAGE_CACHE_MAX_ENTRIES = 24;
export const PDF_PAGE_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const PDF_WORKER_MAX_OLD_GEN_MB = 256;
const PDF_WORKER_MAX_OPEN_DOCS = 4;

export interface PdfRendererOptions {
  readonly callDeadlineMs?: number;
  readonly validateDeadlineMs?: number;
  readonly idleShutdownMs?: number;
  readonly maxQueueLength?: number;
  readonly maxPages?: number;
  readonly maxPageDimensionPt?: number;
  readonly maxImageBytes?: number;
  readonly maxStreamDecodedBytes?: number;
  readonly maxTotalDecodedBytes?: number;
}

export interface PdfRenderer {
  validate(key: string, bytes: Uint8Array): Promise<PdfInfoResult>;
  info(key: string, readBytes: () => Uint8Array): Promise<PdfInfoResult>;
  renderPage(key: string, readBytes: () => Uint8Array, page: number, width: number): Promise<PdfRenderedPage>;
  close(): Promise<void>;
}

const WORKER_SOURCE = `
import { parentPort, workerData } from "node:worker_threads";
import * as zlib from "node:zlib";
const encodeRgbPng = ${encodeRgbPng.toString()};
const encodePng = (rgba, width, height, level = 1, fallback) => encodeRgbPng(rgba, width, height, zlib, level, fallback);
const inflateBounded = (input, maxOutputLength) => zlib.inflateSync(input, { maxOutputLength });
const runPdfSecurityAudit = ${runPdfSecurityAudit.toString()};
const auditPdf = (bytes) => runPdfSecurityAudit(bytes, {
  maxDepth: workerData.maxAuditDepth,
  maxObjects: workerData.maxAuditObjects,
  maxStreamDecodedBytes: workerData.maxStreamDecodedBytes,
  maxTotalDecodedBytes: workerData.maxTotalDecodedBytes,
}, inflateBounded);
(${pdfiumWorkerMain.toString()})(parentPort, workerData, encodePng, auditPdf);
`;

let sharedInitPromise: Promise<{
  readonly glue: string;
  readonly importMetaName: string;
  readonly definePropertyName?: string;
  readonly wasm: object;
}> | undefined;

async function extractWasmBytes(): Promise<ArrayBuffer> {
  const library = PDFiumLibrary as unknown as {
    initBase?: (options: { wasmBinary: ArrayBuffer }) => Promise<unknown>;
  };
  const previous = Object.prototype.hasOwnProperty.call(library, "initBase") ? library.initBase : undefined;
  library.initBase = async (options) => options.wasmBinary;
  try {
    const bytes = await PDFiumLibrary.init({ disableBase64Warning: true });
    if (!(bytes instanceof ArrayBuffer)) {
      throw new Error("Could not extract PDFium WebAssembly binary");
    }
    return bytes;
  } finally {
    if (previous !== undefined) library.initBase = previous;
    else delete library.initBase;
  }
}

async function prepareSharedPdfiumData() {
  const glue = PDFiumModule.toString().replace(/\bimport\.meta\b/g, "import_meta");
  const importMetaMatch = /\b(import_meta\d*)\.url\b/.exec(glue);
  if (!importMetaMatch?.[1]) {
    throw new Error("Unexpected PDFium module format");
  }
  const definePropertyMatch = /\b(_defineProperty\d*)\(/.exec(glue);
  const wasmBytes = await extractWasmBytes();
  const wasmRuntime = (globalThis as unknown as { WebAssembly: WasmRuntimeApi }).WebAssembly;
  const wasm = await wasmRuntime.compile(wasmBytes);
  return {
    glue,
    importMetaName: importMetaMatch[1],
    ...(definePropertyMatch?.[1] ? { definePropertyName: definePropertyMatch[1] } : {}),
    wasm,
  };
}

function getSharedPdfiumData() {
  sharedInitPromise ??= prepareSharedPdfiumData().catch((error) => {
    sharedInitPromise = undefined;
    throw error;
  });
  return sharedInitPromise;
}

interface QueuedJob {
  readonly id: number;
  readonly op: "validate" | "info" | "render";
  readonly key: string;
  readonly readBytes: () => Uint8Array;
  readonly page?: number;
  readonly width?: number;
  readonly deadlineMs: number;
  readonly resolve: (value: PdfInfoResult | PdfRenderedPage) => void;
  readonly reject: (error: Error) => void;
}

export function createPdfRenderer(options: PdfRendererOptions = {}): PdfRenderer {
  const callDeadlineMs = options.callDeadlineMs ?? PDF_CALL_DEADLINE_MS;
  const validateDeadlineMs = options.validateDeadlineMs ?? PDF_VALIDATE_DEADLINE_MS;
  const idleShutdownMs = options.idleShutdownMs ?? PDF_IDLE_SHUTDOWN_MS;
  const maxQueueLength = options.maxQueueLength ?? PDF_MAX_QUEUE_LENGTH;
  const maxPages = options.maxPages ?? MAX_PDF_PAGES;
  const maxPageDimensionPt = options.maxPageDimensionPt ?? PDF_MAX_PAGE_DIMENSION_PT;
  const maxImageBytes = options.maxImageBytes ?? PDF_MAX_IMAGE_BYTES;
  const maxStreamDecodedBytes = options.maxStreamDecodedBytes ?? PDF_MAX_STREAM_DECODED_BYTES;
  const maxTotalDecodedBytes = options.maxTotalDecodedBytes ?? PDF_MAX_TOTAL_DECODED_BYTES;

  let closed = false;
  let nextId = 1;
  let worker: Worker | undefined;
  let workerOpenedKeys = new Set<string>();
  let running: { job: QueuedJob; timer: ReturnType<typeof setTimeout> } | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const queue: QueuedJob[] = [];

  const infoCache = new Map<string, PdfInfoResult>();
  const pageCache = new Map<string, { page: PdfRenderedPage; bytes: number }>();
  let pageCacheBytes = 0;

  const inFlightInfo = new Map<string, Promise<PdfInfoResult>>();
  const inFlightPage = new Map<string, Promise<PdfRenderedPage>>();

  function cacheInfo(key: string, info: PdfInfoResult): void {
    infoCache.delete(key);
    infoCache.set(key, info);
    while (infoCache.size > PDF_INFO_CACHE_MAX) {
      const oldest = infoCache.keys().next().value;
      if (oldest === undefined) break;
      infoCache.delete(oldest);
    }
  }

  function cachePage(cacheKey: string, page: PdfRenderedPage): void {
    const existing = pageCache.get(cacheKey);
    if (existing) {
      pageCacheBytes -= existing.bytes;
      pageCache.delete(cacheKey);
    }
    const bytes = page.base64.length;
    if (bytes > PDF_PAGE_CACHE_MAX_BYTES) return;
    pageCache.set(cacheKey, { page, bytes });
    pageCacheBytes += bytes;
    while (pageCache.size > PDF_PAGE_CACHE_MAX_ENTRIES || pageCacheBytes > PDF_PAGE_CACHE_MAX_BYTES) {
      const oldestKey = pageCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = pageCache.get(oldestKey);
      pageCache.delete(oldestKey);
      if (oldest) pageCacheBytes -= oldest.bytes;
    }
  }

  function clearIdleTimer(): void {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  }

  function scheduleIdleShutdown(): void {
    clearIdleTimer();
    if (!worker || running || queue.length > 0 || closed) return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (!running && queue.length === 0) {
        terminateWorker();
      }
    }, idleShutdownMs);
    idleTimer.unref();
  }

  function terminateWorker(failRunningWith?: Error): void {
    clearIdleTimer();
    const target = worker;
    worker = undefined;
    workerOpenedKeys = new Set<string>();
    if (running && failRunningWith) {
      const current = running;
      running = undefined;
      clearTimeout(current.timer);
      current.job.reject(failRunningWith);
    }
    if (target) {
      void target.terminate().catch(() => undefined);
    }
  }

  async function ensureWorker(): Promise<Worker> {
    if (worker) return worker;
    const base = await getSharedPdfiumData();
    if (closed) throw new Error("PDF renderer is closed");
    if (worker) return worker;

    const workerData: PdfWorkerInitData = {
      ...base,
      maxPages,
      maxPageDimensionPt,
      maxPixels: PDF_MAX_RENDER_PIXELS,
      maxHeight: PDF_MAX_RENDER_HEIGHT,
      maxImageBytes,
      maxAuditDepth: PDF_MAX_AUDIT_DEPTH,
      maxAuditObjects: PDF_MAX_AUDIT_OBJECTS,
      maxStreamDecodedBytes,
      maxTotalDecodedBytes,
      minWidth: MIN_PDF_RENDER_WIDTH,
      maxWidth: MAX_PDF_RENDER_WIDTH,
    };

    const created = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData,
      resourceLimits: { maxOldGenerationSizeMb: PDF_WORKER_MAX_OLD_GEN_MB },
    });
    created.unref();

    created.on("message", (response: PdfWorkerResponse) => {
      if (worker !== created) return;
      if (!running || running.job.id !== response.id) return;
      const current = running;
      running = undefined;
      clearTimeout(current.timer);

      if (response.ok) {
        workerOpenedKeys.delete(current.job.key);
        workerOpenedKeys.add(current.job.key);
        while (workerOpenedKeys.size > PDF_WORKER_MAX_OPEN_DOCS) {
          const oldest = workerOpenedKeys.values().next().value;
          if (oldest === undefined) break;
          workerOpenedKeys.delete(oldest);
        }
        current.job.resolve(response.value);
      } else {
        if (response.fatal) {
          terminateWorker();
        } else if (response.openKeys) {
          workerOpenedKeys = new Set(response.openKeys);
        }
        const err = response.auditReason
          ? new PdfAuditError(response.auditReason, response.message, response.auditDetail)
          : new Error(response.message);
        current.job.reject(err);
      }
      pump();
    });

    created.on("error", (error) => {
      if (worker !== created) return;
      terminateWorker(error instanceof Error ? error : new Error("PDF renderer failed"));
      pump();
    });

    created.on("exit", (code) => {
      if (worker !== created) return;
      terminateWorker(new Error(`PDF renderer exited unexpectedly (code ${code})`));
      pump();
    });

    worker = created;
    workerOpenedKeys = new Set<string>();
    return created;
  }

  function pump(): void {
    if (closed || running) return;
    const next = queue.shift();
    if (!next) {
      scheduleIdleShutdown();
      return;
    }
    clearIdleTimer();

    const timer = setTimeout(() => {
      if (running?.job.id !== next.id) return;
      terminateWorker(new Error("PDF rendering timed out"));
      pump();
    }, next.deadlineMs);
    timer.unref();
    running = { job: next, timer };

    void ensureWorker().then(
      (activeWorker) => {
        if (running?.job.id !== next.id) return;
        let bytes: Uint8Array | undefined;
        if (next.op === "validate" || !workerOpenedKeys.has(next.key)) {
          try {
            bytes = next.readBytes();
          } catch (error) {
            const current = running;
            running = undefined;
            clearTimeout(current.timer);
            const code = typeof (error as NodeJS.ErrnoException | null)?.code === "string"
              ? (error as NodeJS.ErrnoException).code
              : undefined;
            const sanitized = Object.assign(
              new Error(code === "ENOENT" ? "Attachment not found" : "Attachment could not be read"),
              code ? { code } : {},
            );
            next.reject(sanitized);
            pump();
            return;
          }
        }
        const request: PdfWorkerRequest = next.op === "validate"
          ? { id: next.id, op: "validate", key: next.key, bytes: bytes! }
          : next.op === "info"
            ? { id: next.id, op: "info", key: next.key, ...(bytes ? { bytes } : {}) }
            : {
                id: next.id,
                op: "render",
                key: next.key,
                ...(bytes ? { bytes } : {}),
                page: next.page!,
                width: next.width!,
              };
        activeWorker.postMessage(request);
      },
      (error) => {
        if (running?.job.id !== next.id) return;
        const current = running;
        running = undefined;
        clearTimeout(current.timer);
        next.reject(error instanceof Error ? error : new Error("PDF renderer could not start"));
        pump();
      },
    );
  }

  function enqueue(
    op: "validate" | "info" | "render",
    key: string,
    readBytes: () => Uint8Array,
    deadlineMs: number,
    page?: number,
    width?: number,
  ): Promise<PdfInfoResult | PdfRenderedPage> {
    if (closed) {
      return Promise.reject(new Error("PDF renderer is closed"));
    }
    if (queue.length >= maxQueueLength) {
      return Promise.reject(new Error("PDF renderer is busy"));
    }
    return new Promise((resolve, reject) => {
      queue.push({ id: nextId++, op, key, readBytes, page, width, deadlineMs, resolve, reject });
      pump();
    });
  }

  return {
    async validate(key, bytes) {
      // Both lexical/ObjStm security audit (with bounded Flate decompression) and
      // PDFium structural/page/dimension verification run inside the isolated worker.
      const info = await (enqueue("validate", key, () => bytes, validateDeadlineMs) as Promise<PdfInfoResult>);
      cacheInfo(key, info);
      return info;
    },

    info(key, readBytes) {
      const cached = infoCache.get(key);
      if (cached) {
        cacheInfo(key, cached);
        return Promise.resolve(cached);
      }
      const active = inFlightInfo.get(key);
      if (active) return active;

      const promise = (enqueue("info", key, readBytes, callDeadlineMs) as Promise<PdfInfoResult>)
        .then((result) => {
          cacheInfo(key, result);
          return result;
        })
        .finally(() => {
          inFlightInfo.delete(key);
        });
      inFlightInfo.set(key, promise);
      return promise;
    },

    renderPage(key, readBytes, page, width) {
      const clampedWidth = Math.max(MIN_PDF_RENDER_WIDTH, Math.min(MAX_PDF_RENDER_WIDTH, Math.round(width)));
      const cacheKey = `${key}:${page}:${clampedWidth}`;
      const cached = pageCache.get(cacheKey);
      if (cached) {
        cachePage(cacheKey, cached.page);
        return Promise.resolve(cached.page);
      }
      const active = inFlightPage.get(cacheKey);
      if (active) return active;

      const promise = (enqueue("render", key, readBytes, callDeadlineMs, page, clampedWidth) as Promise<PdfRenderedPage>)
        .then((result) => {
          cachePage(cacheKey, result);
          return result;
        })
        .finally(() => {
          inFlightPage.delete(cacheKey);
        });
      inFlightPage.set(cacheKey, promise);
      return promise;
    },

    async close() {
      closed = true;
      clearIdleTimer();
      while (queue.length > 0) {
        queue.shift()!.reject(new Error("PDF renderer is closed"));
      }
      const target = worker;
      worker = undefined;
      workerOpenedKeys = new Set<string>();
      if (running) {
        const current = running;
        running = undefined;
        clearTimeout(current.timer);
        current.job.reject(new Error("PDF renderer is closed"));
      }
      infoCache.clear();
      pageCache.clear();
      pageCacheBytes = 0;
      if (target) {
        await target.terminate().catch(() => undefined);
      }
    },
  };
}
