import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { crc32, deflateSync } from "node:zlib";
import { grayJpeg } from "./jpeg-fixture.ts";
import { hashToken } from "../server/auth.ts";
import { parseNotifyConfig } from "../server/config.ts";
import { createImageValidator, ImageQueueFullError } from "../server/image-validator.ts";
import { encodeRgbPng } from "../server/png.ts";
import { startRuntime } from "../server/runtime.ts";

const png = encodeRgbPng(Buffer.from([33, 99, 55, 128]), 1, 1);

function chunk(type: string, value: string | Buffer) {
  const body = Buffer.concat([Buffer.from(type), Buffer.from(value)]);
  const bytes = Buffer.alloc(body.length + 8);
  bytes.writeUInt32BE(body.length - 4);
  body.copy(bytes, 4);
  bytes.writeUInt32BE(crc32(body), bytes.length - 4);
  return bytes;
}

const annotated = Buffer.concat([
  png.subarray(0, 33), chunk("tEXt", "Note\0fixture"), chunk("iTXt", "Note\0\0\0\0\0fixture"),
  png.subarray(33),
]);

function photo(direction = 6) {
  const image = grayJpeg();
  // Little-endian IFD0 with Orientation and an empty synthetic GPS directory.
  const exif = Buffer.from("45786966000049492a0008000000020012010300010000000600000025880400010000002600000000000000000000000000", "hex");
  exif.writeUInt16LE(direction, 24);
  const header = Buffer.from([255, 225, 0, exif.length + 2]);
  return Buffer.concat([image.subarray(0, 2), header, exif, image.subarray(2)]);
}

test("worker codecs match locked dependencies", () => {
  execFileSync(process.execPath, ["test/build-image-codecs.mjs", "--check"]);
});

test("format readers reject MIME mismatches and enforce the inclusive side limit", async (t) => {
  const validator = createImageValidator();
  t.after(() => validator.close());
  await assert.rejects(validator.validate("image/png", photo()));
  await assert.rejects(validator.validate("image/jpeg", png));
  for (const width of [4096, 4097]) {
    const data = Buffer.alloc(width * 4, 255);
    const files = [
      ["image/png", encodeRgbPng(data, width, 1)],
      ["image/jpeg", grayJpeg(width, 1)],
    ] as const;
    for (const [mime, bytes] of files) {
      if (width === 4096) await validator.validate(mime, bytes);
      else await assert.rejects(validator.validate(mime, bytes));
    }
  }
});

test("validates progressive scans and rejects broken entropy even with an intact EOI", async (t) => {
  const validator = createImageValidator();
  t.after(() => validator.close());
  for (const progressive of [false, true]) {
    const input = grayJpeg(256, 8, progressive);
    await validator.validate("image/jpeg", input);
    const truncated = Buffer.concat([input.subarray(0, -4), input.subarray(-2)]);
    await assert.rejects(validator.validate("image/jpeg", truncated));
    await assert.rejects(validator.validate("image/jpeg", Buffer.concat([input, Buffer.of(0)])));
  }
});

test("checks Adam7 rows, filters, packed indices and compressed stream boundaries", async (t) => {
  const validator = createImageValidator();
  t.after(() => validator.close());
  function indexed(rows: number[], interlace = 0, depth = 8, extra = false) {
    const header = Buffer.from([0, 0, 0, 2, 0, 0, 0, 2, depth, 3, 0, 0, interlace]);
    const data = deflateSync(Buffer.from(rows));
    return validator.validate("image/png", Buffer.concat([
      png.subarray(0, 8), chunk("IHDR", header), chunk("PLTE", Buffer.alloc(6)),
      chunk("IDAT", extra ? Buffer.concat([data, data]) : data), chunk("IEND", ""),
    ]));
  }
  await indexed([0, 1, 0, 0, 2, 1, 1], 1);
  await indexed([0, 0x1f, 0, 0x4f], 0, 2);
  await assert.rejects(indexed([0, 0x2f, 0, 0x4f], 0, 2));
  await assert.rejects(indexed([0, 0, 0, 5, 0, 0]));
  await assert.rejects(indexed([0, 0, 0, 0, 0, 0], 0, 8, true));
  for (const filter of [1, 2, 3, 4]) {
    const row = [0, 1, 1, filter, filter === 2 || filter === 4 ? 0 : 1];
    await indexed([...row, 255]);
    await assert.rejects(indexed([...row, 1]));
  }
});

test("accepts JPEG metadata without altering the source", async (t) => {
  const validator = createImageValidator();
  t.after(() => validator.close());
  for (let dir = 1; dir <= 8; dir++) {
    const input = photo(dir);
    const original = Buffer.from(input);
    await validator.validate("image/jpeg", input);
    assert.deepEqual(input, original);
  }
});

test("accepts indexed PNGs within the upload limit even if decoded pixels exceed 4 MiB", async (t) => {
  const validator = createImageValidator();
  t.after(() => validator.close());
  const width = 2048;
  const height = 1536;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 3;
  const indices = randomBytes((width + 1) * height);
  for (let row = 0; row < height; row++) indices[row * (width + 1)] = 0;
  const indexed = Buffer.concat([
    png.subarray(0, 8), chunk("IHDR", header), chunk("PLTE", randomBytes(768)),
    chunk("IDAT", deflateSync(indices)), chunk("IEND", ""),
  ]);
  assert.ok(indexed.length < 4 * 1024 * 1024);
  await validator.validate("image/png", indexed);
});

test("bounds queue, terminates stalled or crashed workers and resumes queued work", async (t) => {
  let starts = 0;
  const validator = createImageValidator({
    maxQueueLength: 1,
    deadlineMs: 500,
    createWorker() {
      starts++;
      return new Worker(starts === 1 ? "setInterval(() => {}, 1000)" :
        starts === 2 ? "process.exit(1)" :
        "const {parentPort:p}=require('node:worker_threads'); p.on('message', m => p.postMessage(true))",
      { eval: true });
    },
  });
  t.after(() => validator.close());
  const run = () => validator.validate("image/png", png);
  const timeout = assert.rejects(run());
  const crash = assert.rejects(run());
  await assert.rejects(run(), ImageQueueFullError);
  await Promise.all([timeout, crash]);
  await run();
  assert.equal(starts, 3);
  await validator.close();
  await assert.rejects(run());
});

for (const mime of ["image/png", "image/jpeg"] as const) {
  test(`HTTP enforces allowedAttachmentTypes for a caller restricted to ${mime}`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "notify-image-policy-"));
    const token = "pn_img001." + randomBytes(32).toString("base64url");
    const config = parseNotifyConfig({ schemaVersion: 2 }, {
      fixture: {
        schemaVersion: 2, keys: [{ id: "img001", tokenHash: hashToken(token) }],
        policy: { allowedAttachmentTypes: [mime] },
      },
    });
    let sends = 0;
    const runtime = await startRuntime(directory, config, {
      async send() { sends++; return { status: "sent", notificationId: "ok" }; },
    }, { portOverride: 0 });
    t.after(async () => {
      await runtime.close();
      await rm(directory, { recursive: true, force: true });
    });
    const { host, port } = runtime.address!;
    const files = [
      { name: "test.png", mime: "image/png", base64: png.toString("base64") },
      { name: "test.jpg", mime: "image/jpeg", base64: grayJpeg().toString("base64") },
    ];
    const allowed = files.find(file => file.mime === mime)!;
    const blocked = files.find(file => file.mime !== mime)!;
    async function submit(...attachments: typeof files) {
      const response = await fetch(`http://${host}:${port}/v1/notifications`, {
        method: "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({ title: "Test", body: "Test", attachments }),
      });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    }
    for (const batch of [[blocked], [allowed, blocked], [blocked, allowed]]) {
      const result = await submit(...batch);
      assert.equal(result.status, 403);
      assert.equal(result.body.code, "forbidden_attachment");
    }
    const spoofed = await submit({ ...allowed, base64: blocked.base64 });
    assert.equal(spoofed.status, 400);
    assert.equal(spoofed.body.code, "invalid_attachment");
    assert.deepEqual(await readdir(join(directory, "attachments")), []);
    assert.equal(sends, 0);

    const accepted = await submit(allowed);
    assert.equal(accepted.status, 201);
    assert.deepEqual(accepted.body.rateLimit, { scope: "plugin", remaining: 2 });
  });
}

test("HTTP rejects damaged or oversized frames before quota and preserves uploaded bytes for storage and preview", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "notify-image-"));
  const token = "pn_img001." + randomBytes(32).toString("base64url");
  const config = parseNotifyConfig({ schemaVersion: 2 }, {
    fixture: {
      schemaVersion: 2, keys: [{ id: "img001", tokenHash: hashToken(token) }],
      policy: { allowAttachments: true },
    },
  });
  let sends = 0;
  const runtime = await startRuntime(directory, config, {
    async send() { sends++; return { status: "sent", notificationId: "ok" }; },
  }, { portOverride: 0 });
  const db = new DatabaseSync(join(directory, "events.sqlite"), { readOnly: true });
  t.after(async () => {
    db.close();
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  });
  const files = join(directory, "attachments");
  const { host, port } = runtime.address!;
  async function submit(...images: Buffer[]) {
    const attachments = images.map((bytes, index) => ({
      name: "fixture" + index, mime: bytes[0] === 255 ? "image/jpeg" : "image/png",
      base64: bytes.toString("base64"),
    }));
    const response = await fetch(`http://${host}:${port}/v1/notifications`, {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ source: "fixture", title: "Test", body: "Test", attachments }),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  }
  const hugePng = Buffer.from(png);
  hugePng.writeUInt32BE(10_000, 16);
  hugePng.writeUInt32BE(crc32(hugePng.subarray(12, 29)), 29);
  const hugeJpeg = photo();
  hugeJpeg.writeUInt16BE(10_000, hugeJpeg.indexOf(Buffer.from([255, 192])) + 5);
  const badCrc = Buffer.from(annotated);
  badCrc[43] ^= 1;
  const badStream = Buffer.concat([
    png.subarray(0, 33), chunk("IDAT", deflateSync(Buffer.alloc(1024))), chunk("IEND", ""),
  ]);
  const badFrame = photo();
  badFrame[badFrame.indexOf(Buffer.from([255, 192])) + 11] = 0;
  for (const bad of [hugePng, hugeJpeg, badCrc, badStream, badFrame, png.subarray(0, -1), photo().subarray(0, -1)]) {
    const result = await submit(png, bad);
    assert.equal(result.status, 400);
    assert.equal(result.body.code, "invalid_attachment");
  }
  assert.deepEqual(await readdir(files), []);
  assert.equal(db.prepare("SELECT count(*) AS n FROM events").get()?.n, 0);
  assert.equal(sends, 0);
  const originals = [annotated, photo()];
  const result = await submit(...originals);
  assert.equal(result.status, 201);
  assert.deepEqual(result.body.rateLimit, { scope: "plugin", remaining: 2 });
  const row = db.prepare("SELECT attachments FROM events").get()!;
  const metadata = JSON.parse(String(row.attachments));
  assert.equal(metadata.length, 2);
  assert.equal((await readdir(files)).length, 2);
  for (const [index, file] of metadata.entries()) {
    const stored = await readFile(join(files, file.sha256));
    assert.equal(stored.length, file.size);
    assert.equal(createHash("sha256").update(stored).digest("hex"), file.sha256);
    assert.deepEqual(stored, originals[index]);
    const preview = runtime.attachment(String(result.body.id), index, 0, file.size);
    assert.equal(preview?.base64, originals[index].toString("base64"));
  }
});
