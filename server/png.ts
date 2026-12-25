import * as nodeZlib from "node:zlib";

export type PngZlib = Pick<typeof nodeZlib, "crc32" | "deflateSync">;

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

  const compressed = zlib.deflateSync(rows, { level: compressionLevel, chunkSize: 32 * 1024 });
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit channel depth
  ihdr[9] = 2; // RGB color type

  function makeChunk(type: string, body: Buffer): Buffer {
    const out = Buffer.allocUnsafe(body.length + 12);
    out.writeUInt32BE(body.length, 0);
    out.write(type, 4, 4, "ascii");
    body.copy(out, 8);
    out.writeUInt32BE(zlib.crc32(out.subarray(4, out.length - 4)) >>> 0, out.length - 4);
    return out;
  }

  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", compressed),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}
