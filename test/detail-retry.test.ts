import assert from "node:assert/strict";
import { test } from "node:test";
import { loadNotificationDetail } from "../client/detail-retry.ts";

test("loads details when the connection resumes after the first request", async () => {
  let attempts = 0;
  const event = { clickBehavior: "conversation" };
  const result = await loadNotificationDetail(async () => {
    if (++attempts < 2) throw new Error("Connecting");
    return event;
  }, () => true, [0, 0]);
  assert.equal(result, event);
  assert.equal(attempts, 2);
});

test("stops retrying when the notification screen closes", async () => {
  let attempts = 0;
  let active = true;
  const result = await loadNotificationDetail(async () => {
    attempts++;
    active = false;
    throw new Error("Connecting");
  }, () => active, [0, 0]);
  assert.equal(result, undefined);
  assert.equal(attempts, 1);
});

test("surfaces the error after the bounded retries", async () => {
  let attempts = 0;
  await assert.rejects(loadNotificationDetail(async () => {
    attempts++;
    throw new Error("Unavailable");
  }, () => true, [0, 0]), /Unavailable/);
  assert.equal(attempts, 3);
});
