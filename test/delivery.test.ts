import assert from "node:assert/strict";
import { test } from "node:test";
import { pushPayload, sendNotification } from "../server/delivery.ts";

const event = { id: "fixture-id", title: "Test", body: "Sample text", sensitive: false };

test("sensitive pushes omit the original title and body", () => {
  const payload = pushPayload({ ...event, sensitive: true });
  assert.deepEqual(payload, {
    key: event.id,
    title: "Paseo Notify",
    body: "Open Paseo to view this notification.",
    open: { type: "screen", screenId: "event-detail", params: { eventId: event.id } },
    data: { notificationId: event.id },
  });
});

test("pushes declare a detail destination so clients can open the event without a callback", () => {
  assert.deepEqual(pushPayload(event).open, {
    type: "screen", screenId: "event-detail", params: { eventId: event.id },
  });
});

test("limits the summary while preserving whole Unicode characters", () => {
  const payload = pushPayload({ ...event, body: "🚀".repeat(150) });
  assert.equal(payload.body, "🚀".repeat(120));
});

test("only sent and deduplicated results count as accepted", async () => {
  assert.equal(await sendNotification({
    async send() { return { status: "rate_limited" }; },
  }, event), "rate_limited");
  assert.equal(await sendNotification({
    async send() { return { status: "sent", notificationId: "fixture" }; },
  }, event), "accepted");
  assert.equal(await sendNotification({
    async send() { return { status: "deduplicated", notificationId: "fixture" }; },
  }, event), "accepted");
});

test("transport errors fail the current attempt without another send", async () => {
  let sends = 0;
  const accepted = await sendNotification({
    async send() {
      sends++;
      throw new Error("Synthetic transport failure");
    },
  }, event);
  assert.equal(accepted, "failed");
  assert.equal(sends, 1);
});
