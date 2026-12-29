import type { MessagePort } from "node:worker_threads";
import type { PdfAuditReason } from "./pdf-audit.ts";

export interface PdfPageSize {
  readonly width: number;
  readonly height: number;
}

export interface PdfInfoResult {
  readonly pageCount: number;
  readonly pages: readonly PdfPageSize[];
}

export interface PdfRenderedPage {
  readonly base64: string;
  readonly mime: "image/png";
  readonly width: number;
  readonly height: number;
}

export interface WasmRuntimeApi {
  compile(bytes: ArrayBuffer): Promise<object>;
  instantiate(module: object, imports?: Record<string, unknown>): Promise<object>;
}

export interface PdfWorkerInitData {
  readonly glue: string;
  readonly importMetaName: string;
  readonly definePropertyName?: string;
  readonly wasm: object;
  readonly maxPages: number;
  readonly maxPageDimensionPt: number;
  readonly maxPixels: number;
  readonly maxHeight: number;
  readonly maxImageBytes: number;
  readonly maxAuditDepth: number;
  readonly maxAuditObjects: number;
  readonly maxStreamDecodedBytes: number;
  readonly maxTotalDecodedBytes: number;
  readonly minWidth: number;
  readonly maxWidth: number;
}

export type PdfWorkerRequest =
  | { readonly id: number; readonly op: "validate"; readonly key: string; readonly bytes: Uint8Array }
  | { readonly id: number; readonly op: "info"; readonly key: string; readonly bytes?: Uint8Array }
  | { readonly id: number; readonly op: "render"; readonly key: string; readonly bytes?: Uint8Array; readonly page: number; readonly width: number };

export type PdfWorkerResponse =
  | { readonly id: number; readonly ok: true; readonly value: PdfInfoResult | PdfRenderedPage }
  | {
      readonly id: number;
      readonly ok: false;
      readonly message: string;
      readonly fatal?: boolean;
      readonly auditReason?: PdfAuditReason;
      readonly auditDetail?: string;
      readonly openKeys?: readonly string[];
    };

export type WorkerPngEncoder = (
  rgba: Uint8Array,
  width: number,
  height: number,
  level?: number,
  fallback?: { readonly maxBytes: number; readonly level: number },
) => Buffer;
export type WorkerAuditFn = (
  bytes: Uint8Array,
) => { readonly ok: true } | { readonly ok: false; readonly reason: PdfAuditReason; readonly message: string; readonly detail?: string };

/**
 * Entry point serialized into the isolated PDFium worker thread.
 * Must stay self-contained (no outer module imports or closures).
 */
export function pdfiumWorkerMain(
  port: MessagePort,
  data: PdfWorkerInitData,
  encodePng: WorkerPngEncoder,
  auditPdf: WorkerAuditFn,
): void {
  const MAX_OPEN_DOCS = 4;
  const FPDF_BITMAP_BGRA = 4;
  const FPDF_ANNOT = 1;
  const FPDF_LCD_TEXT = 2;
  const FPDF_REVERSE_BYTE_ORDER = 16;

  type NativePdfium = {
    _FPDF_InitLibraryWithConfig: (config: object) => void;
    _FPDF_LoadMemDocument: (docPtr: number, docSize: number, passwordPtr: number) => number;
    _FPDF_GetLastError: () => number;
    _FPDF_GetPageCount: (docIdx: number) => number;
    _FPDF_LoadPage: (docIdx: number, pageIndex: number) => number;
    _FPDF_GetPageWidth: (page: number) => number;
    _FPDF_GetPageHeight: (page: number) => number;
    _FPDF_ClosePage: (page: number) => void;
    _FPDF_CloseDocument: (docIdx: number) => void;
    _FPDFBitmap_CreateEx: (width: number, height: number, format: number, ptr: number, stride: number) => number;
    _FPDFBitmap_FillRect: (bitmap: number, left: number, top: number, width: number, height: number, color: number) => void;
    _FPDF_RenderPageBitmap: (bitmap: number, page: number, sx: number, sy: number, w: number, h: number, rot: number, flags: number) => void;
    _FPDFBitmap_Destroy: (bitmap: number) => void;
    wasmExports: { malloc: (size: number) => number; free: (ptr: number) => void };
    HEAPU8: Uint8Array;
  };

  interface OpenDocument {
    readonly docIdx: number;
    readonly docPtr: number;
    readonly info: PdfInfoResult;
  }

  let pdfiumPromise: Promise<NativePdfium> | undefined;
  const openDocs = new Map<string, OpenDocument>();

  function getPdfium(): Promise<NativePdfium> {
    if (pdfiumPromise) return pdfiumPromise;
    pdfiumPromise = (async () => {
      const defineProperty = (target: object, key: PropertyKey, value: unknown) => {
        Object.defineProperty(target, key, {
          value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
        return target;
      };
      const argNames = [data.importMetaName];
      const argValues: unknown[] = [{ url: "file:///pdfium.js" }];
      if (data.definePropertyName) {
        argNames.push(data.definePropertyName);
        argValues.push(defineProperty);
      }
      const factory = new Function(...argNames, `return (${data.glue});`)(...argValues) as (
        options: Record<string, unknown>,
      ) => Promise<NativePdfium>;

      let wasmError: unknown;
      const wasmRuntime = (globalThis as unknown as { WebAssembly: WasmRuntimeApi }).WebAssembly;
      const instance = await factory({
        locateFile: () => "",
        instantiateWasm(
          imports: Record<string, unknown>,
          successCallback: (inst: object, mod?: object) => void,
        ) {
          wasmRuntime.instantiate(data.wasm, imports).then(
            (wasmInstance: object) => successCallback(wasmInstance, data.wasm),
            (error: unknown) => { wasmError = error; },
          );
          return {};
        },
      });
      if (wasmError) throw wasmError;
      instance._FPDF_InitLibraryWithConfig({
        version: 2,
        m_pIsolate: null,
        m_pUserFontPaths: null,
        m_v8EmbedderSlot: 0,
        m_pPlatform: null,
      });
      return instance;
    })().catch((error) => {
      pdfiumPromise = undefined;
      throw error;
    });
    return pdfiumPromise;
  }

  function closeOldestDoc(pdfium: NativePdfium): void {
    const oldestKey = openDocs.keys().next().value;
    if (oldestKey === undefined) return;
    const oldest = openDocs.get(oldestKey);
    openDocs.delete(oldestKey);
    if (!oldest) return;
    pdfium._FPDF_CloseDocument(oldest.docIdx);
    pdfium.wasmExports.free(oldest.docPtr);
  }

  function ensureDocument(pdfium: NativePdfium, key: string, bytes?: Uint8Array): OpenDocument {
    const existing = openDocs.get(key);
    if (existing) {
      openDocs.delete(key);
      openDocs.set(key, existing);
      return existing;
    }
    if (!bytes || bytes.length === 0) {
      throw new Error("Missing PDF attachment bytes");
    }
    while (openDocs.size >= MAX_OPEN_DOCS) {
      closeOldestDoc(pdfium);
    }

    const docPtr = pdfium.wasmExports.malloc(bytes.length);
    if (docPtr === 0) {
      throw new Error("Could not allocate memory for PDF document");
    }
    pdfium.HEAPU8.set(bytes, docPtr);
    const docIdx = pdfium._FPDF_LoadMemDocument(docPtr, bytes.length, 0);
    if (docIdx === 0) {
      const code = pdfium._FPDF_GetLastError();
      pdfium.wasmExports.free(docPtr);
      throw new Error(`PDF could not be opened (code ${code})`);
    }

    try {
      const pageCount = pdfium._FPDF_GetPageCount(docIdx);
      if (!Number.isInteger(pageCount) || pageCount < 1) {
        throw new Error("PDF contains no pages");
      }
      if (pageCount > data.maxPages) {
        throw new Error(`PDF exceeds the ${data.maxPages}-page preview limit`);
      }

      const pages: PdfPageSize[] = [];
      for (let i = 0; i < pageCount; i += 1) {
        const page = pdfium._FPDF_LoadPage(docIdx, i);
        if (page === 0) {
          throw new Error(`PDF page ${i + 1} could not be loaded`);
        }
        try {
          const width = pdfium._FPDF_GetPageWidth(page);
          const height = pdfium._FPDF_GetPageHeight(page);
          if (
            !Number.isFinite(width) ||
            !Number.isFinite(height) ||
            width <= 0 ||
            height <= 0 ||
            width > data.maxPageDimensionPt ||
            height > data.maxPageDimensionPt
          ) {
            throw new Error(`PDF page ${i + 1} has invalid or oversized dimensions`);
          }
          pages.push({ width, height });
        } finally {
          pdfium._FPDF_ClosePage(page);
        }
      }

      const opened: OpenDocument = { docIdx, docPtr, info: { pageCount, pages } };
      openDocs.set(key, opened);
      return opened;
    } catch (error) {
      pdfium._FPDF_CloseDocument(docIdx);
      pdfium.wasmExports.free(docPtr);
      throw error;
    }
  }

  function clampDimensions(pageSize: PdfPageSize, requestedWidth: number): { width: number; height: number } {
    let width = Math.max(data.minWidth, Math.min(data.maxWidth, Math.round(requestedWidth)));
    let height = Math.max(1, Math.round(width * (pageSize.height / pageSize.width)));
    if (height > data.maxHeight) {
      const scale = data.maxHeight / height;
      width = Math.max(1, Math.round(width * scale));
      height = data.maxHeight;
    }
    if (width * height > data.maxPixels) {
      const scale = Math.sqrt(data.maxPixels / (width * height));
      width = Math.max(1, Math.floor(width * scale));
      height = Math.max(1, Math.floor(height * scale));
    }
    return { width, height };
  }

  function renderBitmapToPng(
    pdfium: NativePdfium,
    pageHandle: number,
    width: number,
    height: number,
  ): Buffer {
    const byteLength = width * height * 4;
    const ptr = pdfium.wasmExports.malloc(byteLength);
    if (ptr === 0) {
      throw new Error("Could not allocate memory for PDF page bitmap");
    }
    let bitmap = 0;
    try {
      bitmap = pdfium._FPDFBitmap_CreateEx(width, height, FPDF_BITMAP_BGRA, ptr, width * 4);
      if (bitmap === 0) {
        throw new Error("Could not create PDF page bitmap");
      }
      pdfium._FPDFBitmap_FillRect(bitmap, 0, 0, width, height, 0xffffffff);
      const flags = FPDF_ANNOT | FPDF_LCD_TEXT | FPDF_REVERSE_BYTE_ORDER;
      pdfium._FPDF_RenderPageBitmap(bitmap, pageHandle, 0, 0, width, height, 0, flags);
      return encodePng(
        pdfium.HEAPU8.subarray(ptr, ptr + byteLength),
        width,
        height,
        1,
        { maxBytes: data.maxImageBytes, level: 6 },
      );
    } finally {
      if (bitmap !== 0) pdfium._FPDFBitmap_Destroy(bitmap);
      pdfium.wasmExports.free(ptr);
    }
  }

  function renderPage(pdfium: NativePdfium, doc: OpenDocument, pageIndex: number, requestedWidth: number): PdfRenderedPage {
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= doc.info.pageCount) {
      throw new Error("Requested PDF page is out of range");
    }
    const pageSize = doc.info.pages[pageIndex]!;
    const pageHandle = pdfium._FPDF_LoadPage(doc.docIdx, pageIndex);
    if (pageHandle === 0) {
      throw new Error(`PDF page ${pageIndex + 1} could not be loaded`);
    }
    try {
      let target = clampDimensions(pageSize, requestedWidth);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const png = renderBitmapToPng(pdfium, pageHandle, target.width, target.height);
        if (png.length <= data.maxImageBytes || target.width <= data.minWidth) {
          if (png.length > data.maxImageBytes) {
            throw new Error("Rendered PDF page exceeds the maximum preview size");
          }
          return {
            base64: png.toString("base64"),
            mime: "image/png",
            width: target.width,
            height: target.height,
          };
        }
        const nextWidth = Math.max(data.minWidth, Math.floor(target.width * 0.7));
        target = clampDimensions(pageSize, nextWidth);
      }
      throw new Error("Rendered PDF page exceeds the maximum preview size");
    } finally {
      pdfium._FPDF_ClosePage(pageHandle);
    }
  }

  let chain = Promise.resolve();
  port.on("message", (request: PdfWorkerRequest) => {
    chain = chain.then(async () => {
      try {
        if (request.op === "validate") {
          const audit = auditPdf(request.bytes);
          if (!audit.ok) {
            const response: PdfWorkerResponse = {
              id: request.id,
              ok: false,
              message: audit.message,
              auditReason: audit.reason,
              ...(audit.detail ? { auditDetail: audit.detail } : {}),
            };
            port.postMessage(response);
            return;
          }
        }
        const pdfium = await getPdfium();
        const doc = ensureDocument(pdfium, request.key, request.bytes);
        const value = request.op === "render"
          ? renderPage(pdfium, doc, request.page, request.width)
          : doc.info;
        const response: PdfWorkerResponse = { id: request.id, ok: true, value };
        port.postMessage(response);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const fatal = /abort|out of memory|unreachable|wasm|runtimeerror/i.test(message);
        const response: PdfWorkerResponse = {
          id: request.id,
          ok: false,
          message,
          fatal,
          ...(!fatal ? { openKeys: [...openDocs.keys()] } : {}),
        };
        port.postMessage(response);
      }
    });
  });
}
