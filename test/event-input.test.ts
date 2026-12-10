import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeAttachment, eventInputSchema } from "../server/event-input.ts";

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
