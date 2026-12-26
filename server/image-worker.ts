import type { MessagePort } from "node:worker_threads";

export type ImageMime = "image/png" | "image/jpeg";

// The plugin checks even type-only imports against production dependencies.
// These readers are embedded in the generated worker at build time.
interface HeaderReader {
  validate(view: unknown): boolean;
  calculate(view: unknown): { width: number; height: number };
}

// Serialized into a worker, with dependencies supplied explicitly by its bootstrap.
export function imageWorkerMain(
  port: MessagePort,
  codecs: {
    JPG: HeaderReader;
    PNG: HeaderReader;
    View: { from(bytes: Buffer): unknown };
    JpegImage: new () => {
      parse(data: Uint8Array): void;
      width: number;
      height: number;
      numComponents: number;
    };
  },
  zlib: typeof import("node:zlib"),
  maxBytes: number,
) {
  function check(valid: unknown): asserts valid {
    if (!valid) throw new Error("Invalid image");
  }

  function validatePng(bytes: Buffer, width: number, height: number) {
    check(bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a");
    const depth = bytes[24];
    const color = bytes[25];
    const channels = [1, 0, 3, 1, 2, 0, 4][color];
    check(channels && [1, 2, 4, 8, 16].includes(depth));
    check((color === 0 || color === 3 || depth >= 8) && !(color === 3 && depth === 16));
    check(bytes[26] === 0 && bytes[27] === 0 && bytes[28] <= 1);

    // Include ancillary chunks in CRC checks.
    const data: Buffer[] = [];
    let palette = 0;
    let transparency = false;
    let dataStarted = false;
    let dataEnded = false;
    let end = 0;
    for (let pos = 8; pos < bytes.length;) {
      const length = bytes.readUInt32BE(pos);
      const start = pos + 8;
      const next = start + length + 4;
      check(next <= bytes.length);
      const type = bytes.toString("latin1", pos + 4, start);
      check(/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type));
      check(zlib.crc32(bytes.subarray(pos + 4, next - 4)) === bytes.readUInt32BE(next - 4));
      if (pos === 8) {
        check(type === "IHDR" && length === 13);
      } else if (type === "IDAT") {
        check(!dataEnded && (color !== 3 || palette > 0));
        dataStarted = true;
        if (length) data.push(bytes.subarray(start, next - 4));
      } else if (type === "IEND") {
        check(length === 0 && data.length);
        end = next;
        break;
      } else {
        if (dataStarted) dataEnded = true;
        if (type === "PLTE") {
          check(!palette && !transparency && !dataEnded && color !== 0 && color !== 4);
          check(length > 0 && length % 3 === 0 && length <= 768);
          palette = length / 3;
          check(color !== 3 || palette <= 2 ** depth);
        } else if (type === "tRNS") {
          check(!transparency && !dataEnded);
          check((color === 3 && length > 0 && length <= palette) ||
            (color === 0 && length === 2) || (color === 2 && length === 6));
          transparency = true;
        } else {
          check(/^[a-z]/.test(type));
        }
      }
      pos = next;
    }
    check(end === bytes.length);
    // Compute the exact decompression limit including Adam7 filter bytes.
    const passes = bytes[28]
      ? [[0,0,8,8], [4,0,8,8], [0,4,4,8], [2,0,4,4], [0,2,2,4], [1,0,2,2], [0,1,1,2]]
      : [[0,0,1,1]];
    let expected = 0;
    const layout = [];
    for (const [x, y, dx, dy] of passes) {
      if (width <= x || height <= y) continue;
      const pixels = Math.ceil((width - x) / dx);
      const size = Math.ceil(pixels * channels * depth / 8);
      const rows = Math.ceil((height - y) / dy);
      expected += (size + 1) * rows;
      layout.push({ pixels, size, rows });
    }
    const compressed = Buffer.concat(data);
    const { buffer, engine } = zlib.inflateSync(compressed, { maxOutputLength: expected, info: true }) as unknown as {
      buffer: Buffer; engine: { bytesWritten: number };
    };
    check(buffer.length === expected && engine.bytesWritten === compressed.length);
    let offset = 0;
    for (const { pixels, size, rows } of layout) {
      for (let y = 0; y < rows; y++) {
        const filter = buffer[offset++];
        check(filter <= 4);
        // Every direct-color sample is valid. Only indexed rows need unfiltering
        // in the temporary inflation buffer to check references to the palette.
        if (color === 3 && palette < 2 ** depth) {
          for (let x = 0; x < size; x++) {
            const i = offset + x;
            const left = x ? buffer[i - 1] : 0;
            const above = y ? buffer[i - size - 1] : 0;
            const corner = x && y ? buffer[i - size - 2] : 0;
            if (filter === 1) buffer[i] += left;
            if (filter === 2) buffer[i] += above;
            if (filter === 3) buffer[i] += (left + above) >> 1;
            if (filter === 4) buffer[i] += paeth(left, above, corner);
            for (let bit = 0; bit < 8 && 8 * x + bit < pixels * depth; bit += depth) {
              check(((buffer[i] >> (8 - depth - bit)) & ((1 << depth) - 1)) < palette);
            }
          }
        }
        offset += size;
      }
    }
  }

  function paeth(left: number, above: number, corner: number) {
    const p = left + above - corner;
    const a = Math.abs(p - left);
    const b = Math.abs(p - above);
    const c = Math.abs(p - corner);
    return a <= b && a <= c ? left : b <= c ? above : corner;
  }

  function validateJpeg(bytes: Buffer, width: number, height: number) {
    check(bytes.readUInt16BE(0) === 0xffd8);
    let frameSeen = false;
    const components = new Set<number>();
    const scanned = new Set<number>();
    let progressive = false;
    let end = 0;
    // Walk marker boundaries, including stuffed bytes and restart markers in
    // entropy-coded scans. An EOI inside APP data cannot terminate the frame.
    for (let pos = 2; pos < bytes.length;) {
      check(bytes[pos++] === 0xff);
      while (bytes[pos] === 0xff) pos++;
      const marker = bytes[pos++];
      if (marker === 0xd9) {
        check(frameSeen && scanned.size === components.size);
        end = pos;
        break;
      }
      const length = bytes.readUInt16BE(pos);
      check(length >= 2 && pos + length <= bytes.length);
      const segment = bytes.subarray(pos + 2, pos + length);
      pos += length;
      if (marker >= 0xc0 && marker <= 0xc2) {
        check(!frameSeen && segment[0] === 8 && segment.length === 6 + 3 * segment[5]);
        check(segment.readUInt16BE(1) === height && segment.readUInt16BE(3) === width);
        frameSeen = true;
        progressive = marker === 0xc2;
        check([1, 3, 4].includes(segment[5]));
        for (let i = 7; i < segment.length; i += 3) {
          components.add(segment[i - 1]);
          const h = segment[i] >> 4;
          const v = segment[i] & 15;
          check(h >= 1 && h <= 4 && v >= 1 && v <= 4);
        }
        check(components.size === segment[5]);
      } else if (marker === 0xda) {
        check(frameSeen && segment[0] && segment.length === 4 + 2 * segment[0]);
        const selectors = new Set<number>();
        const spectralStart = segment[segment.length - 3];
        const spectralEnd = segment[segment.length - 2];
        check(spectralStart <= spectralEnd && spectralEnd <= 63);
        if (!progressive) check(spectralStart === 0 && spectralEnd === 63 && segment.at(-1) === 0);
        else check(spectralStart === 0 ? spectralEnd === 0 : segment[0] === 1);
        for (let i = 1; i <= 2 * segment[0]; i += 2) {
          const id = segment[i];
          check(components.has(id) && !selectors.has(id));
          selectors.add(id);
          check(progressive || !scanned.has(id));
          if (!spectralStart) scanned.add(id);
        }
        const start = pos;
        while (pos < bytes.length) {
          if (bytes[pos] !== 0xff) pos++;
          else if (bytes[pos + 1] === 0 || (bytes[pos + 1] >= 0xd0 && bytes[pos + 1] <= 0xd7)) pos += 2;
          else break;
        }
        check(pos > start);
      } else {
        check((marker >= 0xe0 && marker <= 0xef) || [0xc4, 0xdb, 0xdd, 0xfe].includes(marker));
      }
    }
    check(end === bytes.length);
    const image = new codecs.JpegImage();
    image.parse(bytes);
    check(image.width === width && image.height === height && image.numComponents === components.size);
  }

  port.on("message", ({ mime, bytes }: { mime: ImageMime; bytes: Uint8Array }) => {
    try {
      check(bytes.length && bytes.length <= maxBytes);
      check(mime === "image/png" || mime === "image/jpeg");
      const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      // Only load the declared format's reader. EXIF orientation never changes the pixel limits.
      const reader = mime === "image/png" ? codecs.PNG : codecs.JPG;
      const view = codecs.View.from(input);
      check(reader.validate(view));
      const { width, height } = reader.calculate(view);
      check(width > 0 && height > 0 && width <= 4096 && height <= 4096 && width * height <= 16_777_216);
      if (mime === "image/png") validatePng(input, width, height);
      else validateJpeg(input, width, height);
      port.postMessage(true);
    } catch {
      port.postMessage(false);
    }
  });
}
