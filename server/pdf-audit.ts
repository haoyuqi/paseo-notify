import * as nodeZlib from "node:zlib";

export const PDF_MAX_AUDIT_OBJECTS = 50_000;
export const PDF_MAX_AUDIT_DEPTH = 64;
export const PDF_DEFAULT_MAX_STREAM_DECODED_BYTES = 4 * 1024 * 1024;
export const PDF_DEFAULT_MAX_TOTAL_DECODED_BYTES = 16 * 1024 * 1024;

export const FORBIDDEN_PDF_NAMES = new Set([
  "JS",
  "JavaScript",
  "OpenAction",
  "AA",
  "Launch",
  "GoToE",
  "GoToR",
  "RichMedia",
  "Movie",
  "Sound",
  "Rendition",
  "EmbeddedFile",
  "EmbeddedFiles",
  "SubmitForm",
  "ImportData",
  "ResetForm",
  "XFA",
  "Encrypt",
]);

export type PdfAuditReason =
  | "encrypted"
  | "forbidden_feature"
  | "decompression_bomb"
  | "excessive_complexity"
  | "invalid_structure";

export class PdfAuditError extends Error {
  readonly reason: PdfAuditReason;
  readonly detail?: string;

  constructor(reason: PdfAuditReason, message: string, detail?: string) {
    super(message);
    this.name = "PdfAuditError";
    this.reason = reason;
    this.detail = detail;
  }
}

export interface PdfAuditLimits {
  readonly maxDepth?: number;
  readonly maxObjects?: number;
  readonly maxStreamDecodedBytes?: number;
  readonly maxTotalDecodedBytes?: number;
}

export type BoundedInflateFn = (input: Uint8Array, maxOutputLength: number) => Buffer;

/**
 * Self-contained, zero-dependency, fail-closed PDF lexical & `/ObjStm` security auditor.
 * Designed to run both directly in unit tests and serialized inside the isolated
 * PDFium worker thread (no external imports referenced inside the function body).
 */
export function runPdfSecurityAudit(
  bytes: Uint8Array,
  limits: Required<PdfAuditLimits>,
  inflateBounded: BoundedInflateFn,
): { readonly ok: true } | { readonly ok: false; readonly reason: PdfAuditReason; readonly message: string; readonly detail?: string } {
  const FORBIDDEN = new Set([
    "JS",
    "JavaScript",
    "OpenAction",
    "AA",
    "Launch",
    "GoToE",
    "GoToR",
    "RichMedia",
    "Movie",
    "Sound",
    "Rendition",
    "EmbeddedFile",
    "EmbeddedFiles",
    "SubmitForm",
    "ImportData",
    "ResetForm",
    "XFA",
    "Encrypt",
  ]);

  const endstreamToken = Buffer.from("endstream", "ascii");
  let totalDecoded = 0;
  let objectCount = 0;

  function isWhitespace(b: number): boolean {
    return b === 0x00 || b === 0x09 || b === 0x0a || b === 0x0c || b === 0x0d || b === 0x20;
  }

  function isDelimiter(b: number): boolean {
    return (
      b === 0x28 || b === 0x29 || // ( )
      b === 0x3c || b === 0x3e || // < >
      b === 0x5b || b === 0x5d || // [ ]
      b === 0x7b || b === 0x7d || // { }
      b === 0x2f || b === 0x25    // / %
    );
  }

  function hexValue(b: number): number {
    if (b >= 0x30 && b <= 0x39) return b - 0x30;
    if (b >= 0x41 && b <= 0x46) return b - 0x41 + 10;
    if (b >= 0x61 && b <= 0x66) return b - 0x61 + 10;
    return -1;
  }

  interface DictFrame {
    isObjStm: boolean;
    filters: string[];
    expectValueForKey: string | null;
    inFilterArray: boolean;
    arrayDepth: number;
  }

  function scanBuffer(
    source: Uint8Array,
    baseDepth: number,
    allowStreams: boolean,
  ): { readonly ok: true } | { readonly ok: false; readonly reason: PdfAuditReason; readonly message: string; readonly detail?: string } {
    const buf = Buffer.from(source.buffer, source.byteOffset, source.byteLength);
    const len = buf.length;
    let i = 0;
    let depth = baseDepth;
    const dictStack: DictFrame[] = [];
    let lastClosedDict: DictFrame | null = null;

    while (i < len) {
      const b = buf[i]!;

      // Skip PDF whitespace
      if (isWhitespace(b)) {
        i += 1;
        continue;
      }

      // Skip comments (% ... EOL)
      if (b === 0x25) {
        i += 1;
        while (i < len && buf[i] !== 0x0a && buf[i] !== 0x0d) i += 1;
        continue;
      }

      // Skip literal strings (...) respecting escapes and nested parens
      if (b === 0x28) {
        let parenDepth = 1;
        i += 1;
        while (i < len && parenDepth > 0) {
          const c = buf[i]!;
          if (c === 0x5c) { // backslash escape
            i += 2;
            continue;
          }
          if (c === 0x28) parenDepth += 1;
          else if (c === 0x29) parenDepth -= 1;
          i += 1;
        }
        const top = dictStack[dictStack.length - 1];
        if (top && top.arrayDepth === 0 && top.expectValueForKey !== null) {
          top.expectValueForKey = null;
        }
        continue;
      }

      // Dictionary start << or hex string <...>
      if (b === 0x3c) {
        if (i + 1 < len && buf[i + 1] === 0x3c) {
          depth += 1;
          if (depth > limits.maxDepth) {
            return {
              ok: false,
              reason: "excessive_complexity",
              message: "PDF object nesting exceeds safe depth limit",
            };
          }
          const parent = dictStack[dictStack.length - 1];
          if (parent && parent.arrayDepth === 0 && parent.expectValueForKey !== null) {
            parent.expectValueForKey = null;
          }
          dictStack.push({
            isObjStm: false,
            filters: [],
            expectValueForKey: null,
            inFilterArray: false,
            arrayDepth: 0,
          });
          i += 2;
          continue;
        }
        // Hex string <...>
        i += 1;
        while (i < len && buf[i] !== 0x3e) i += 1;
        if (i < len) i += 1;
        const top = dictStack[dictStack.length - 1];
        if (top && top.arrayDepth === 0 && top.expectValueForKey !== null) {
          top.expectValueForKey = null;
        }
        continue;
      }

      // Dictionary end >>
      if (b === 0x3e) {
        if (i + 1 < len && buf[i + 1] === 0x3e) {
          depth = Math.max(baseDepth, depth - 1);
          lastClosedDict = dictStack.pop() ?? null;
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }

      // Array start [
      if (b === 0x5b) {
        depth += 1;
        if (depth > limits.maxDepth) {
          return {
            ok: false,
            reason: "excessive_complexity",
            message: "PDF object nesting exceeds safe depth limit",
          };
        }
        const top = dictStack[dictStack.length - 1];
        if (top) {
          if (top.arrayDepth === 0 && top.expectValueForKey === "Filter") {
            top.inFilterArray = true;
          }
          top.arrayDepth += 1;
        }
        i += 1;
        continue;
      }

      // Array end ]
      if (b === 0x5d) {
        depth = Math.max(baseDepth, depth - 1);
        const top = dictStack[dictStack.length - 1];
        if (top && top.arrayDepth > 0) {
          top.arrayDepth -= 1;
          if (top.arrayDepth === 0) {
            if (top.inFilterArray) top.inFilterArray = false;
            if (top.expectValueForKey !== null) top.expectValueForKey = null;
          }
        }
        i += 1;
        continue;
      }

      // PDF Name token (/...)
      if (b === 0x2f) {
        i += 1;
        const out: number[] = [];
        while (i < len && !isWhitespace(buf[i]!) && !isDelimiter(buf[i]!)) {
          if (buf[i] === 0x23 && i + 2 < len) {
            const hi = hexValue(buf[i + 1]!);
            const lo = hexValue(buf[i + 2]!);
            if (hi >= 0 && lo >= 0) {
              out.push((hi << 4) | lo);
              i += 3;
              continue;
            }
          }
          out.push(buf[i]!);
          i += 1;
        }
        const name = Buffer.from(out).toString("latin1");

        if (name === "Encrypt") {
          return {
            ok: false,
            reason: "encrypted",
            message: "Encrypted PDF attachments are not allowed",
            detail: "Encrypt",
          };
        }
        if (FORBIDDEN.has(name)) {
          return {
            ok: false,
            reason: "forbidden_feature",
            message: `PDF contains forbidden active or embedded feature: /${name}`,
            detail: name,
          };
        }

        const top = dictStack[dictStack.length - 1];
        if (top) {
          if (top.arrayDepth === 0) {
            if (top.expectValueForKey === null) {
              top.expectValueForKey = name;
            } else {
              if (top.expectValueForKey === "Type" && name === "ObjStm") {
                top.isObjStm = true;
              } else if (top.expectValueForKey === "Filter") {
                top.filters.push(name);
              }
              top.expectValueForKey = null;
            }
          } else if (top.inFilterArray && top.arrayDepth === 1) {
            top.filters.push(name);
          }
        }
        continue;
      }

      // Bare keyword / number / ref token
      const start = i;
      while (i < len && !isWhitespace(buf[i]!) && !isDelimiter(buf[i]!)) {
        i += 1;
      }
      if (i === start) {
        i += 1;
        continue;
      }
      const token = buf.subarray(start, i).toString("latin1");

      if (token === "obj") {
        objectCount += 1;
        if (objectCount > limits.maxObjects) {
          return {
            ok: false,
            reason: "excessive_complexity",
            message: "PDF object count exceeds safe limit",
          };
        }
        continue;
      }

      if (token === "stream" && allowStreams && dictStack.length === 0) {
        // Skip PDF stream EOL (\r\n or \n)
        let dataStart = i;
        if (dataStart < len && buf[dataStart] === 0x0d && buf[dataStart + 1] === 0x0a) dataStart += 2;
        else if (dataStart < len && buf[dataStart] === 0x0a) dataStart += 1;
        else continue;

        const endIdx = buf.indexOf(endstreamToken, dataStart);
        if (endIdx === -1) {
          return {
            ok: false,
            reason: "invalid_structure",
            message: "PDF stream is missing endstream marker",
          };
        }
        i = endIdx + endstreamToken.length;

        let dataEnd = endIdx;
        while (dataEnd > dataStart && (buf[dataEnd - 1] === 0x0a || buf[dataEnd - 1] === 0x0d)) {
          dataEnd -= 1;
        }

        const streamDict = lastClosedDict;
        lastClosedDict = null;
        if (!streamDict || dataEnd <= dataStart) continue;

        const streamSlice = buf.subarray(dataStart, dataEnd);
        const filters = streamDict.filters;
        const hasFlate = filters.includes("FlateDecode") || filters.includes("Fl");

        if (streamDict.isObjStm) {
          if (filters.length === 0) {
            const nested = scanBuffer(streamSlice, baseDepth + 1, false);
            if (!nested.ok) return nested;
          } else if (filters.length === 1 && hasFlate) {
            const remaining = limits.maxTotalDecodedBytes - totalDecoded;
            if (remaining <= 0) {
              return {
                ok: false,
                reason: "decompression_bomb",
                message: "PDF decompressed streams exceed safe memory budget",
              };
            }
            let inflated: Buffer;
            try {
              inflated = inflateBounded(streamSlice, Math.min(limits.maxStreamDecodedBytes, remaining));
            } catch (error) {
              const code = (error as { code?: string } | null)?.code;
              if (code === "ERR_BUFFER_TOO_LARGE") {
                return {
                  ok: false,
                  reason: "decompression_bomb",
                  message: "PDF object stream exceeds safe decompression limit",
                };
              }
              return {
                ok: false,
                reason: "invalid_structure",
                message: "PDF object stream could not be decompressed",
              };
            }
            totalDecoded += inflated.length;
            const nested = scanBuffer(inflated, baseDepth + 1, false);
            if (!nested.ok) return nested;
          } else {
            // Fail closed on stacked or exotic ObjStm filters that could hide active payloads.
            return {
              ok: false,
              reason: "invalid_structure",
              message: "PDF object stream uses an unsupported filter chain",
            };
          }
          continue;
        }

        if (hasFlate) {
          const remaining = limits.maxTotalDecodedBytes - totalDecoded;
          if (remaining <= 0) {
            return {
              ok: false,
              reason: "decompression_bomb",
              message: "PDF decompressed streams exceed safe memory budget",
            };
          }
          try {
            const inflated = inflateBounded(streamSlice, Math.min(limits.maxStreamDecodedBytes, remaining));
            totalDecoded += inflated.length;
          } catch (error) {
            const code = (error as { code?: string } | null)?.code;
            if (code === "ERR_BUFFER_TOO_LARGE") {
              return {
                ok: false,
                reason: "decompression_bomb",
                message: "PDF stream exceeds safe decompression limit",
              };
            }
            // Non-ObjStm streams with extra filters or non-zlib wrappers are validated by PDFium.
          }
        }
        continue;
      }

      // Clear pending key value for non-indirect-ref scalar tokens (booleans, null, numbers)
      // Indirect references like `6 0 R` have 3 tokens (`6`, `0`, `R`), so keep clearing cleanly:
      const top = dictStack[dictStack.length - 1];
      if (top && top.arrayDepth === 0 && top.expectValueForKey !== null) {
        if (token === "R" || token === "true" || token === "false" || token === "null") {
          top.expectValueForKey = null;
        } else if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(token)) {
          // Peek ahead: if this is NOT the start of `N G R`, consume the numeric value now.
          let look = i;
          while (look < len && isWhitespace(buf[look]!)) look += 1;
          const isRefStart = look < len && buf[look]! >= 0x30 && buf[look]! <= 0x39;
          if (!isRefStart && look < len && buf[look] !== 0x52) {
            top.expectValueForKey = null;
          }
        }
      }
    }

    return { ok: true };
  }

  return scanBuffer(bytes, 0, true);
}

export async function auditPdfStructure(
  bytes: Uint8Array,
  limits: PdfAuditLimits = {},
): Promise<void> {
  const result = runPdfSecurityAudit(
    bytes,
    {
      maxDepth: limits.maxDepth ?? PDF_MAX_AUDIT_DEPTH,
      maxObjects: limits.maxObjects ?? PDF_MAX_AUDIT_OBJECTS,
      maxStreamDecodedBytes: limits.maxStreamDecodedBytes ?? PDF_DEFAULT_MAX_STREAM_DECODED_BYTES,
      maxTotalDecodedBytes: limits.maxTotalDecodedBytes ?? PDF_DEFAULT_MAX_TOTAL_DECODED_BYTES,
    },
    (input, maxOutputLength) => nodeZlib.inflateSync(input, { maxOutputLength }),
  );
  if (!result.ok) {
    throw new PdfAuditError(result.reason, result.message, result.detail);
  }
}
