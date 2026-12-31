import assert from "node:assert/strict";
import { test } from "node:test";
import { attachmentFormat, attachmentFormats } from "../shared/attachments.ts";
import { decodeTextPage, validateText } from "../server/text-attachment.ts";

test("the registry maps all nine formats and disambiguates text/plain by suffix", () => {
  assert.equal(attachmentFormats.length, 9);
  for (const format of attachmentFormats) {
    for (const ext of format.extensions) {
      assert.equal(attachmentFormat({ name: "test" + ext.toUpperCase(), mime: format.mime }), format);
    }
    assert.equal(attachmentFormat({ name: "sample.bin", mime: format.mime }), undefined);
  }
  assert.equal(attachmentFormat({ name: "legacy", mime: "image/png" }, true)?.subtype, "png");
});

test("validates text encoding, JSON and quoted delimited rows without interpreting markup", () => {
  for (const subtype of ["txt", "log", "markdown"] as const) {
    validateText(subtype, Buffer.from("sample\t**plain**\r\n测试"));
    for (const bytes of [Buffer.of(0xff), Buffer.of(0), Buffer.of(27), Buffer.from("%PDF-1.7"), Buffer.from("\uFEFF")]) {
      assert.throws(() => validateText(subtype, bytes));
    }
  }
  validateText("json", Buffer.from('\uFEFF{"test":[1,true]}'));
  for (const bad of ['{"a":}', '{"a":1,"a":2}', "[".repeat(50) + "]".repeat(50)]) {
    assert.throws(() => validateText("json", Buffer.from(bad)));
  }
  validateText("csv", Buffer.from('a,b,c\r\n"a""b","c\nd",\r\n'));
  validateText("tsv", Buffer.from("a\tb\n1\t2"));
  for (const bad of ['a,"b', 'a,"b"x', 'a,b\na', 'a"b', ",".repeat(1024), "x".repeat(65_537), "\n".repeat(100_001)]) {
    assert.throws(() => validateText("csv", Buffer.from(bad)));
  }
  assert.throws(() => validateText("tsv", Buffer.from("a\tb\n1")));
});

test("text page boundaries preserve multibyte characters without duplication", () => {
  const text = "a中😀ñ".repeat(10);
  const bytes = Buffer.from(text);
  for (const width of [5, 6, 7, 8, 9]) {
    let output = "";
    for (let i = 0; i < bytes.length; i += width) {
      const start = Math.max(0, i - 3);
      const page = decodeTextPage(bytes.subarray(start, i + width + 1), i - start, width);
      assert.ok(page);
      output += page;
    }
    assert.equal(output, text);
  }
});
