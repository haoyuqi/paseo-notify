import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeAttachment, eventInputSchema, maxAttachmentBytes } from "../server/event-input.ts";

const textEvent = { eventKey: "fixture-001", source: "fixture", title: "Test", body: "Hello" };

test("accepts a text event and defaults to opening details", () => {
  const event = eventInputSchema.parse(textEvent);
  assert.equal(event.clickBehavior, "details");
  assert.deepEqual(event.attachments, []);
});

test("supports explicitly starting a conversation and rejects unknown modes", () => {
  assert.equal(eventInputSchema.parse({ ...textEvent, clickBehavior: "conversation" }).clickBehavior, "conversation");
  assert.equal(eventInputSchema.safeParse({ ...textEvent, clickBehavior: "automatic" }).success, false);
});

test("checks attachment filenames and declared content types", () => {
  const attachment = { name: "sample.pdf", mime: "application/pdf" as const, base64: Buffer.from("%PDF-1.0").toString("base64") };
  assert.ok(decodeAttachment(attachment));
  assert.equal(decodeAttachment({ ...attachment, mime: "image/png" }), undefined);
  assert.equal(eventInputSchema.safeParse({ ...textEvent, attachments: [{ ...attachment, name: "../sample.pdf" }] }).success, false);
});

test("handles 4 MiB attachments cleanly without regex stack overflow and rejects oversized or malformed base64", () => {
  const header = Buffer.from("%PDF-1.0\n");
  const exactMax = Buffer.concat([header, Buffer.alloc(maxAttachmentBytes - header.length, 0x20)]);
  const exactMaxAttachment = { name: "max.pdf", mime: "application/pdf" as const, base64: exactMax.toString("base64") };
  const decoded = decodeAttachment(exactMaxAttachment);
  assert.equal(decoded?.length, maxAttachmentBytes);
  assert.equal(eventInputSchema.safeParse({ ...textEvent, attachments: [exactMaxAttachment, exactMaxAttachment] }).success, true);

  const overMax = Buffer.concat([exactMax, Buffer.from([0x20])]);
  const overMaxAttachment = { name: "over.pdf", mime: "application/pdf" as const, base64: overMax.toString("base64") };
  assert.equal(decodeAttachment(overMaxAttachment), undefined);

  const largeInvalid = { name: "bad.pdf", mime: "application/pdf" as const, base64: `${"A".repeat(4 * 1024 * 1024)}!===` };
  assert.equal(decodeAttachment(largeInvalid), undefined);
});
