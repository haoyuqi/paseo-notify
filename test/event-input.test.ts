import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyCallerDefaults,
  decodeAttachment,
  eventInputSchema,
  maxAttachmentBytes,
  standardWireEventSchema,
} from "../server/event-input.ts";

const textEvent = { eventKey: "fixture-001", source: "fixture", title: "Test", body: "Hello" };

test("accepts a text event and defaults to opening details", () => {
  const event = eventInputSchema.parse(textEvent);
  assert.equal(event.clickBehavior, "details");
  assert.deepEqual(event.tags, []);
  assert.deepEqual(event.attachments, []);
});

test("supports minimal standard wire JSON, caller defaults, tag dedup, and provider-aware conversation merge", () => {
  const wire = standardWireEventSchema.parse({ title: "Backup done", body: "All clear", tags: ["db", "prod"] });
  const applied = applyCallerDefaults("backup-job", {
    source: "backups",
    severity: "warning",
    sensitive: true,
    tags: ["prod", "nightly"],
    clickBehavior: "conversation",
    conversation: { project: "ops", provider: "example/a", modeId: "review", thinkingOptionId: "high" },
  }, wire);
  assert.equal(applied.ok, true);
  if (applied.ok) {
    const canonical = eventInputSchema.parse(applied.candidate);
    assert.ok(canonical.eventKey.length > 0);
    assert.equal(canonical.source, "backups");
    assert.equal(canonical.severity, "warning");
    assert.equal(canonical.sensitive, true);
    assert.deepEqual(canonical.tags, ["prod", "nightly", "db"]);
    assert.equal(canonical.clickBehavior, "conversation");
    assert.deepEqual(canonical.conversation, {
      project: "ops",
      provider: "example/a",
      modeId: "review",
      thinkingOptionId: "high",
    });
  }

  // Changing provider drops default provider's modeId & thinkingOptionId, but preserves project
  const switched = applyCallerDefaults("backup-job", {
    clickBehavior: "conversation",
    conversation: { project: "ops", provider: "example/a", modeId: "review", thinkingOptionId: "high" },
  }, standardWireEventSchema.parse({
    title: "Alert",
    body: "Body",
    conversation: { provider: "example/b" },
  }), "example/a");
  assert.equal(switched.ok, true);
  if (switched.ok) {
    const canonical = eventInputSchema.parse(switched.candidate);
    assert.deepEqual(canonical.conversation, { project: "ops", provider: "example/b" });
  }

  // Switching away from an implicitly inherited global default provider also drops default modeId & thinkingOptionId
  const implicitSwitched = applyCallerDefaults("backup-job", {
    clickBehavior: "conversation",
    conversation: { project: "ops", modeId: "review", thinkingOptionId: "high" },
  }, standardWireEventSchema.parse({
    title: "Alert",
    body: "Body",
    conversation: { provider: "example/b" },
  }), "example/a");
  assert.equal(implicitSwitched.ok, true);
  if (implicitSwitched.ok) {
    const canonical = eventInputSchema.parse(implicitSwitched.candidate);
    assert.deepEqual(canonical.conversation, { project: "ops", provider: "example/b" });
  }

  // Keeping the same global default provider retains caller's default modeId & thinkingOptionId
  const implicitKept = applyCallerDefaults("backup-job", {
    clickBehavior: "conversation",
    conversation: { project: "ops", modeId: "review", thinkingOptionId: "high" },
  }, standardWireEventSchema.parse({
    title: "Alert",
    body: "Body",
    conversation: { provider: "example/a" },
  }), "example/a");
  assert.equal(implicitKept.ok, true);
  if (implicitKept.ok) {
    const canonical = eventInputSchema.parse(implicitKept.candidate);
    assert.deepEqual(canonical.conversation, {
      project: "ops",
      provider: "example/a",
      modeId: "review",
      thinkingOptionId: "high",
    });
  }

  // Explicit modeId on switched provider is preserved
  const switchedExplicitMode = applyCallerDefaults("backup-job", {
    clickBehavior: "conversation",
    conversation: { project: "ops", modeId: "review", thinkingOptionId: "high" },
  }, standardWireEventSchema.parse({
    title: "Alert",
    body: "Body",
    conversation: { provider: "example/b", modeId: "plan" },
  }), "example/a");
  assert.equal(switchedExplicitMode.ok, true);
  if (switchedExplicitMode.ok) {
    const canonical = eventInputSchema.parse(switchedExplicitMode.candidate);
    assert.deepEqual(canonical.conversation, { project: "ops", provider: "example/b", modeId: "plan" });
  }

  // Explicit conversation on details event is rejected
  const invalidDetails = applyCallerDefaults("backup-job", undefined, standardWireEventSchema.parse({
    title: "Alert",
    body: "Body",
    conversation: { project: "ops" },
  }));
  assert.deepEqual(invalidDetails, { ok: false, reason: "invalid_conversation_options" });
});

test("supports explicitly starting a conversation and rejects unknown modes or control chars in eventKey", () => {
  assert.equal(eventInputSchema.parse({ ...textEvent, clickBehavior: "conversation" }).clickBehavior, "conversation");
  assert.equal(eventInputSchema.safeParse({ ...textEvent, clickBehavior: "automatic" }).success, false);
  assert.equal(eventInputSchema.safeParse({ ...textEvent, eventKey: "bad\nkey" }).success, false);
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
