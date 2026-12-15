import assert from "node:assert/strict";
import { test } from "node:test";
import { IngressLimiter } from "../server/ingress-limiter.ts";

test("enforces global and per-IP connection limits and releases on close", () => {
  const limiter = new IngressLimiter({ maxGlobalConnections: 3, maxConnectionsPerIp: 2 });

  const c1 = limiter.admitConnection("::ffff:127.0.0.1");
  const c2 = limiter.admitConnection("127.0.0.1");
  assert.ok(c1 && c2);
  assert.equal(limiter.admitConnection("127.0.0.1"), undefined);

  const c3 = limiter.admitConnection("10.0.0.2");
  assert.ok(c3);
  assert.equal(limiter.admitConnection("10.0.0.3"), undefined);

  c1();
  c1(); // idempotent release
  const c4 = limiter.admitConnection("127.0.0.1");
  assert.ok(c4);

  c2();
  c3();
  c4();
});

test("throttles repeated auth failures per IP, bounds map size, and expires old entries", () => {
  let now = 1_000;
  const limiter = new IngressLimiter({
    maxAuthFailuresPerMinute: 2,
    authFailureWindowMs: 60_000,
    authFailureEntryTtlMs: 300_000,
    maxTrackedIps: 2,
    clock: () => now,
  });

  assert.equal(limiter.isAuthThrottled("127.0.0.1").throttled, false);
  limiter.recordAuthFailure("::ffff:127.0.0.1");
  limiter.recordAuthFailure("127.0.0.1");
  const throttled = limiter.isAuthThrottled("127.0.0.1");
  assert.equal(throttled.throttled, true);
  assert.ok((throttled.retryAfterSeconds ?? 0) >= 1);

  // Evicts oldest IP when maxTrackedIps is exceeded
  limiter.recordAuthFailure("10.0.0.2");
  limiter.recordAuthFailure("10.0.0.3");
  assert.equal(limiter.isAuthThrottled("127.0.0.1").throttled, false);

  // Expires after window passes
  limiter.recordAuthFailure("10.0.0.3");
  assert.equal(limiter.isAuthThrottled("10.0.0.3").throttled, true);
  now += 61_000;
  assert.equal(limiter.isAuthThrottled("10.0.0.3").throttled, false);
});

test("bounds concurrent body reads globally and per caller", () => {
  const limiter = new IngressLimiter({ maxConcurrentBodyReads: 3, maxConcurrentBodyReadsPerCaller: 2 });
  const r1 = limiter.admitBodyRead("alpha");
  const r2 = limiter.admitBodyRead("alpha");
  assert.ok(r1 && r2);
  assert.equal(limiter.admitBodyRead("alpha"), undefined);

  const r3 = limiter.admitBodyRead("beta");
  assert.ok(r3);
  assert.equal(limiter.admitBodyRead("gamma"), undefined);

  r1();
  assert.ok(limiter.admitBodyRead("gamma"));
});
