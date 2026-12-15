import assert from "node:assert/strict";
import test from "node:test";
import { createRateLimiter } from "../server/rate-limiter.ts";

test("caller quota refills independently and a denied send consumes no shared credit", () => {
  let now = 0;
  const limits = createRateLimiter(() => now);
  for (let i = 0; i < 3; i++) limits.take("a");
  assert.throws(() => limits.take("a"), { status: 429, code: "caller_rate_limited" });
  for (let i = 0; i < 6; i++) limits.take(String(i));
  assert.equal(limits.remaining("b"), 1);
  now = 11999;
  assert.equal(limits.remaining("a"), 0);
  now++;
  assert.equal(limits.remaining("a"), 1);
  now += 100000;
  assert.equal(limits.remaining("a"), 3);
});

test("global limit caps every caller without charging rejected attempts", () => {
  let now = 0;
  const limits = createRateLimiter(() => now);
  for (let i = 0; i < 10; i++) limits.take(String(i));
  for (let i = 0; i < 4; i++) {
    assert.throws(() => limits.take("other"), { status: 429, code: "global_rate_limited" });
  }
  now = 5999;
  assert.equal(limits.remaining("other"), 0);
  now++;
  assert.equal(limits.remaining("other"), 1);
  limits.take("other");
  assert.equal(limits.remaining("0"), 0);
});
