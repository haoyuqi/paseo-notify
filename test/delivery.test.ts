import assert from "node:assert/strict";
import { test } from "node:test";
import { createDelivery, pushPayload } from "../server/delivery.ts";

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

test("joins concurrent attempts and records acceptance once", async () => {
  let sends = 0;
  let accepted = 0;
  const delivery = createDelivery({
    async send() {
      sends++;
      return { status: "deduplicated" };
    },
  }, () => { accepted++; });
  await Promise.all([delivery.deliver(event), delivery.deliver(event)]);
  assert.equal(sends, 1);
  assert.equal(accepted, 1);
});

test("leaves a rate-limited event eligible for retry", async () => {
  let sends = 0;
  let accepted = 0;
  const delivery = createDelivery({
    async send() {
      return ++sends === 1 ? { status: "rate_limited" } : { status: "sent", notificationId: "fixture" };
    },
  }, () => { accepted++; });
  await delivery.deliver(event);
  assert.equal(accepted, 0);
  await delivery.deliver(event);
  assert.equal(accepted, 1);
});
