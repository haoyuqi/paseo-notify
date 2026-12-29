import * as nodeZlib from "node:zlib";

export type PngZlib = Pick<typeof nodeZlib, "crc32" | "deflateSync">;

export interface PngFallbackCompression {
  readonly maxBytes: number;
  readonly level: number;
}

/**
 * Encode an 8-bit RGBA bitmap into a standard RGB PNG (composited onto white)
 * using only Node 22's built-in `node:zlib`. Self-contained so it can also be
 * serialized into the PDFium worker thread.
 */
export function encodeRgbPng(
  rgba: Uint8Array,
  width: number,
  height: number,
  zlib: PngZlib = nodeZlib,
  compressionLevel = 1,
  fallback?: PngFallbackCompression,
): Buffer {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error("Invalid PNG dimensions");
  }
  const expectedLength = width * height * 4;
  if (rgba.length < expectedLength) {
    throw new Error("RGBA buffer is smaller than the specified dimensions");
  }

  const rowStride = width * 3 + 1;
  const rows = Buffer.allocUnsafe(rowStride * height);
  let src = 0;
  let dst = 0;
  for (let y = 0; y < height; y += 1) {
    rows[dst++] = 1; // PNG Sub filter
    let prevR = 0;
    let prevG = 0;
    let prevB = 0;
    for (let x = 0; x < width; x += 1, src += 4) {
      let r = rgba[src]!;
      let g = rgba[src + 1]!;
      let b = rgba[src + 2]!;
      const a = rgba[src + 3]!;
      if (a !== 255) {
        const alpha = a / 255;
        const white = (1 - alpha) * 255;
        r = Math.round(white + alpha * r);
        g = Math.round(white + alpha * g);
        b = Math.round(white + alpha * b);
      }
      rows[dst++] = (r - prevR) & 0xff;
      rows[dst++] = (g - prevG) & 0xff;
      rows[dst++] = (b - prevB) & 0xff;
      prevR = r;
      prevG = g;
      prevB = b;
    }
  }

  // 8 (signature) + 25 (IHDR) + 12 (IDAT framing) + 12 (IEND) = 57 fixed bytes.
  const PNG_FIXED_OVERHEAD = 57;
  let compressed = zlib.deflateSync(rows, { level: compressionLevel, chunkSize: 32 * 1024 });
  if (
    fallback &&
    fallback.level !== compressionLevel &&
    PNG_FIXED_OVERHEAD + compressed.length > fallback.maxBytes
  ) {
    compressed = zlib.deflateSync(rows, { level: fallback.level, chunkSize: 32 * 1024 });
  }

  const out = Buffer.allocUnsafe(PNG_FIXED_OVERHEAD + compressed.length);
  // PNG signature
  out[0] = 0x89;
  out[1] = 0x50;
  out[2] = 0x4e;
  out[3] = 0x47;
  out[4] = 0x0d;
  out[5] = 0x0a;
  out[6] = 0x1a;
  out[7] = 0x0a;

  // IHDR chunk (offset 8..32)
  out.writeUInt32BE(13, 8);
  out.write("IHDR", 12, 4, "ascii");
  out.writeUInt32BE(width, 16);
  out.writeUInt32BE(height, 20);
  out[24] = 8; // 8-bit channel depth
  out[25] = 2; // RGB color type
  out[26] = 0; // compression method
  out[27] = 0; // filter method
  out[28] = 0; // interlace method
  out.writeUInt32BE(zlib.crc32(out.subarray(12, 29)) >>> 0, 29);

  // IDAT chunk (offset 33 .. 45 + compressed.length)
  const idatOffset = 33;
  out.writeUInt32BE(compressed.length, idatOffset);
  out.write("IDAT", idatOffset + 4, 4, "ascii");
  compressed.copy(out, idatOffset + 8);
  const idatCrcOffset = idatOffset + 8 + compressed.length;
  out.writeUInt32BE(zlib.crc32(out.subarray(idatOffset + 4, idatCrcOffset)) >>> 0, idatCrcOffset);

  // IEND chunk (final 12 bytes)
  const iendOffset = idatCrcOffset + 4;
  out.writeUInt32BE(0, iendOffset);
  out.write("IEND", iendOffset + 4, 4, "ascii");
  out.writeUInt32BE(zlib.crc32(out.subarray(iendOffset + 4, iendOffset + 8)) >>> 0, iendOffset + 8);

  return out;
}
