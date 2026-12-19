import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { PluginNotifications } from "@getpaseo/plugin/server";
import { hashToken } from "../server/auth.ts";
import { parseNotifyConfig, type NotifyConfig } from "../server/config.ts";
import { EventStore } from "../server/event-store.ts";
import { startRuntime } from "../server/runtime.ts";

const ownerToken = "pn_ex0001.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ownerTokenRotated = "pn_ex0002.ccccccccccccccccccccccccccccccccccccccccccc";
const otherToken = "pn_ot0001.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

test("submission enforces caller auth, policy, retry re-authorization, and survives restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "notify-e2e-"));
  const config = parseNotifyConfig(
    { schemaVersion: 2 },
    {
      example: {
        schemaVersion: 2,
        keys: [
          { id: "ex0001", tokenHash: hashToken(ownerToken) },
          { id: "ex0002", tokenHash: hashToken(ownerTokenRotated) },
        ],
        policy: {
          allowedSources: ["example", "fixture"],
          allowAttachments: true,
        },
      },
      other: {
        schemaVersion: 2,
        keys: [{ id: "ot0001", tokenHash: hashToken(otherToken) }],
        policy: {
          allowedSources: ["other", "fixture"],
        },
      },
    },
  );
  const sent: Parameters<PluginNotifications["send"]>[0][] = [];
  let accepting = true;
  const notifications: PluginNotifications = {
    async send(payload) {
      if (!accepting) return { status: "rate_limited" };
      sent.push(payload);
      return { status: "sent", notificationId: "fixture" };
    },
  };
  let runtime: Awaited<ReturnType<typeof startRuntime>> | undefined;

  function call(method: string, path: string, token?: string, data?: unknown) {
    return new Promise<{ status: number | undefined; body: Record<string, unknown> }>((resolve, reject) => {
      const address = runtime?.address;
      if (!address) return reject(new Error("Runtime listener is not started"));
      const body = data === undefined ? undefined : JSON.stringify(data);
      const req = request({ host: address.host, port: address.port, path, method, headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {}),
      } }, (res) => {
        let response = "";
        res.setEncoding("utf8").on("data", (chunk: string) => { response += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(response) }));
      });
      req.on("error", reject);
      req.end(body);
    });
  }

  try {
    runtime = await startRuntime(directory, config, notifications, { portOverride: 0 });
    const path = "/v1/notifications";
    const event = { eventKey: "text", source: "fixture", title: "Test", body: "A text notification" };
    assert.equal((await call("POST", path, undefined, event)).status, 401);

    // Spoofed source rejected with 403
    const spoofed = await call("POST", path, ownerToken, { ...event, source: "security-monitor" });
    assert.equal(spoofed.status, 403);
    assert.equal(spoofed.body.code, "forbidden_source");

    // Conversation disabled by default -> 403
    for (const forbiddenConv of [
      { clickBehavior: "conversation" },
      { clickBehavior: "conversation", conversation: { project: "unknown" } },
    ]) {
      const rejected = await call("POST", path, ownerToken, { ...event, ...forbiddenConv });
      assert.equal(rejected.status, 403);
      assert.equal(rejected.body.code, "forbidden_conversation");
      assert.equal(sent.length, 0);
    }

    // details mode with conversation (including empty {}) -> 400 invalid_conversation_options
    for (const invalidDetails of [
      { conversation: { provider: "example/model" } },
      { conversation: {} },
    ]) {
      const rejected = await call("POST", path, ownerToken, { ...event, ...invalidDetails });
      assert.equal(rejected.status, 400);
      assert.equal(rejected.body.code, "invalid_conversation_options");
      assert.equal(sent.length, 0);
    }

    // Attachments disabled for `other` -> 403 BEFORE base64 validation/decoding (malformed base64 still gets 403!)
    const forbiddenAttachment = await call("POST", path, otherToken, {
      ...event,
      attachments: [{ name: "report.pdf", mime: "application/pdf", base64: "!!!not-valid-base64!!!" }],
    });
    assert.equal(forbiddenAttachment.status, 403);
    assert.equal(forbiddenAttachment.body.code, "forbidden_attachment");

    // Attachments allowed for `example` -> invalid magic bytes returns 400
    const invalidAttachment = await call("POST", path, ownerToken, {
      ...event,
      attachments: [{ name: "report.pdf", mime: "application/pdf", base64: Buffer.from("Not a PDF").toString("base64") }],
    });
    assert.equal(invalidAttachment.status, 400);
    assert.equal(invalidAttachment.body.code, "invalid_attachment");
    assert.equal(sent.length, 0);

    // Concurrent replay across two rotated keys for the same caller
    const [first, concurrentReplay] = await Promise.all([
      call("POST", path, ownerToken, event),
      call("POST", path, ownerTokenRotated, event),
    ]);
    assert.deepEqual(concurrentReplay, first);
    assert.equal(first.status, 201);
    assert.deepEqual(first.body.rateLimit, { scope: "plugin", remaining: 2 });
    assert.equal((await call("POST", path, ownerToken, { ...event, clickBehavior: "conversation" })).status, 403);
    assert.equal(first.body.status, "accepted");
    const id = String(first.body.id);
    assert.equal(sent[0]?.body, event.body);
    assert.equal(sent[0]?.data?.notificationId, id);
    assert.equal((await call("POST", path, ownerTokenRotated, event)).body.id, id);
    assert.equal(sent.length, 1);
    assert.equal((await call("GET", `${path}/${id}`, otherToken)).status, 404);
    const otherOwner = await call("POST", path, otherToken, { ...event, body: "Another caller's text" });
    assert.equal(otherOwner.status, 201);
    assert.notEqual(otherOwner.body.id, id);
    assert.equal((await call("GET", `${path}/${otherOwner.body.id}`, ownerToken)).status, 404);
    assert.equal(runtime.opened(id)?.body, event.body);

    // Historical occurredAt is accepted
    const historical = await call("POST", path, ownerToken, {
      ...event, eventKey: "historical", occurredAt: "2020-01-01T00:00:00Z",
    });
    assert.equal(historical.status, 201);

    // Failed event with attachment + sensitive: false
    accepting = false;
    const failed = await call("POST", path, ownerToken, {
      ...event, eventKey: "attachment", sensitive: false, clickBehavior: "details",
      attachments: [{ name: "test.pdf", mime: "application/pdf", base64: Buffer.from("%PDF-1.0").toString("base64") }],
    });
    assert.equal(failed.status, 429);
    assert.equal(failed.body.code, "paseo_rate_limited");
    assert.deepEqual(failed.body.rateLimit, { scope: "plugin", remaining: 0 });
    const blocked = await call("POST", path, ownerTokenRotated, { ...event, eventKey: "blocked" });
    assert.equal(blocked.status, 429);
    assert.deepEqual(blocked.body, {
      error: "Request could not be completed", code: "caller_rate_limited",
      rateLimit: { scope: "plugin", remaining: 0 },
    });
    assert.equal((await call("POST", path, ownerToken, event)).status, 201);
    assert.deepEqual((await call("GET", path + "/" + id, ownerToken)).body.rateLimit,
      { scope: "plugin", remaining: 0 });
    assert.deepEqual((await call("POST", path, otherToken, event)).body.rateLimit,
      { scope: "plugin", remaining: 2 });
    assert.equal(sent.length, 3);

    const database = new DatabaseSync(join(directory, "events.sqlite"));
    let failedId: string;
    try {
      assert.equal(database.prepare("SELECT id FROM events WHERE idempotency_key = 'blocked'").get(), undefined);
      const row = database.prepare(`
        SELECT id, status FROM events WHERE owner_id = 'example' AND idempotency_key = 'attachment'
      `).get();
      failedId = String(row?.id);
      assert.equal(row?.status, "failed");
    } finally {
      database.close();
    }
    assert.equal((await call("GET", `${path}/${failedId}`, ownerToken)).body.status, "failed");

    // Tighten policy: disable attachments -> retry of stored failed event MUST be rejected with 403
    await runtime.close();
    runtime = undefined;
    accepting = true;
    const tightenedConfig: NotifyConfig = {
      ...config,
      callers: {
        ...config.callers,
        example: {
          ...config.callers.example!,
          policy: { allowedSources: ["example", "fixture"], allowAttachments: false },
        },
      },
    };
    runtime = await startRuntime(directory, tightenedConfig, notifications, { portOverride: 0 });
    const deniedRetry = await call("POST", path, ownerToken, {
      ...event, eventKey: "attachment", title: "Retry without attachment", body: "Retry body",
    });
    assert.equal(deniedRetry.status, 403);
    assert.equal(deniedRetry.body.code, "forbidden_attachment");
    assert.equal(sent.length, 3);

    // Re-enable attachments + enable requireSensitive -> upgrade persists even if retry fails again,
    // and stays sensitive even after requireSensitive is turned back off.
    await runtime.close();
    runtime = undefined;
    accepting = false;
    const sensitiveConfig: NotifyConfig = {
      ...config,
      callers: {
        ...config.callers,
        example: {
          ...config.callers.example!,
          policy: { allowedSources: ["example", "fixture"], allowAttachments: true, requireSensitive: true },
        },
      },
    };
    runtime = await startRuntime(directory, sensitiveConfig, notifications, { portOverride: 0 });
    const failedUpgradedRetry = await call("POST", path, ownerToken, {
      ...event, eventKey: "attachment", sensitive: false, title: "Changed retry title", body: "Changed retry body",
    });
    assert.equal(failedUpgradedRetry.status, 429);
    assert.equal(runtime.detail(failedId)?.sensitive, true);

    // Relax requireSensitive back to false and allow delivery -> stored event MUST stay sensitive: true
    await runtime.close();
    runtime = undefined;
    accepting = true;
    runtime = await startRuntime(directory, config, notifications, { portOverride: 0 });
    await delay(100);
    assert.equal((await call("GET", `${path}/${id}`, ownerToken)).body.status, "opened");
    assert.equal((await call("GET", `${path}/${failedId}`, ownerToken)).body.status, "failed");

    const retry = await call("POST", path, ownerToken, {
      ...event, eventKey: "attachment", sensitive: false, title: "Changed retry title", body: "Changed retry body",
    });
    assert.equal(retry.status, 201);
    assert.equal(retry.body.id, failedId);
    assert.equal(retry.body.status, "accepted");
    assert.equal(sent.length, 4);
    assert.equal(sent[3]?.key, failedId);
    assert.equal(sent[3]?.title, "Paseo Notify");
    assert.equal(sent[3]?.body, "Open Paseo to view this notification.");
    assert.equal(runtime.detail(failedId)?.sensitive, true);
    assert.equal(runtime.detail(failedId)?.body, "A text notification");
    assert.equal(runtime.detail(failedId)?.clickBehavior, "details");
    const chunk = runtime.attachment(failedId, 0, 0, 1024);
    assert.equal(Buffer.from(chunk?.base64 ?? "", "base64").toString(), "%PDF-1.0");
    assert.equal(chunk?.done, true);

    const acceptedReplay = await call("POST", path, ownerToken, {
      ...event, eventKey: "attachment", title: "Third payload", body: "Third payload body",
    });
    assert.equal(acceptedReplay.body.id, failedId);
    assert.equal(acceptedReplay.body.status, "accepted");
    assert.equal(sent.length, 4);

    // Restart with empty callers: RPC history remains accessible
    await runtime.close();
    runtime = undefined;
    runtime = await startRuntime(directory, parseNotifyConfig({ schemaVersion: 2 }), notifications, { portOverride: 0 });
    assert.equal(runtime.address, undefined);
    assert.equal(runtime.detail(id)?.status, "opened");
    assert.equal(runtime.detail(failedId)?.status, "accepted");
    assert.equal(sent.length, 4);
  } finally {
    await runtime?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an opened legacy record without acceptedAt is not repushed on replay", async () => {
  const directory = await mkdtemp(join(tmpdir(), "notify-opened-replay-"));
  const fixtureToken = "pn_fix001.ddddddddddddddddddddddddddddddddddddddddddd";
  let attempts = 0;
  let runtime: Awaited<ReturnType<typeof startRuntime>> | undefined;

  function call(data: unknown) {
    return new Promise<{ status: number | undefined; body: Record<string, unknown> }>((resolve, reject) => {
      const address = runtime?.address;
      if (!address) return reject(new Error("Runtime listener is not started"));
      const body = JSON.stringify(data);
      const requestValue = request({ host: address.host, port: address.port, path: "/v1/notifications", method: "POST", headers: {
        authorization: `Bearer ${fixtureToken}`,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
      } }, (response) => {
        let responseBody = "";
        response.setEncoding("utf8").on("data", (chunk: string) => { responseBody += chunk; });
        response.on("end", () => resolve({ status: response.statusCode, body: JSON.parse(responseBody) }));
      });
      requestValue.on("error", reject);
      requestValue.end(body);
    });
  }

  try {
    const store = new EventStore(join(directory, "events.sqlite"));
    let eventId: string;
    try {
      const opened = store.submit({
        ownerId: "fixture", idempotencyKey: "opened-without-acceptance", source: "fixture",
        title: "Original", body: "Original body", severity: "info", occurredAt: "2026-01-01T00:00:00Z",
      });
      eventId = opened.id;
      store.markOpened(opened.ownerId, opened.id);
    } finally {
      store.close();
    }

    runtime = await startRuntime(directory, parseNotifyConfig(
      { schemaVersion: 2 },
      {
        fixture: { schemaVersion: 2, keys: [{ id: "fix001", tokenHash: hashToken(fixtureToken) }] },
      },
    ), {
      async send() {
        attempts++;
        return { status: "sent", notificationId: "unexpected" };
      },
    }, { portOverride: 0 });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const replay = await call({
      eventKey: "opened-without-acceptance", source: "fixture", title: "Changed", body: "Changed body",
    });
    assert.equal(replay.status, 201);
    assert.equal(replay.body.id, eventId);
    assert.equal(replay.body.status, "opened");
    assert.equal(replay.body.acceptedAt, null);
    assert.equal(attempts, 0);
  } finally {
    await runtime?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("supports minimal standard JSON, third-party webhook mapping, and failed-event storage admission cap", async () => {
  const directory = await mkdtemp(join(tmpdir(), "notify-mapping-e2e-"));
  const minimalToken = "pn_min001.1111111111111111111111111111111111111111111";
  const webhookToken = "pn_whk001.2222222222222222222222222222222222222222222";
  let deliverMode: "ok" | "rate_limited" | "failed" = "ok";
  let runtime: Awaited<ReturnType<typeof startRuntime>> | undefined;

  const config = parseNotifyConfig(
    { schemaVersion: 2 },
    {
      minimal: {
        schemaVersion: 2,
        keys: [{ id: "min001", tokenHash: hashToken(minimalToken) }],
        policy: { allowedSources: ["backup-script"], requireSensitive: true },
        defaults: { source: "backup-script", severity: "warning", tags: ["prod", "nightly"] },
      },
      uptime: {
        schemaVersion: 2,
        keys: [{ id: "whk001", tokenHash: hashToken(webhookToken) }],
        policy: { requireSensitive: true },
        defaults: { tags: ["monitoring"] },
        mapping: {
          title: { path: ["monitor.name", "msg"], truncate: true },
          body: { path: ["msg", "heartbeat.msg"], truncate: true },
          severity: {
            path: "heartbeat.status",
            valueMap: { "0": "error", "1": "info" },
            default: "warning",
          },
          tags: [{ path: "labels", format: "key-value", keys: ["env"] }],
        },
      },
    },
  );

  function post(token: string, payload: unknown) {
    return new Promise<{ status: number | undefined; body: Record<string, unknown> }>((resolve, reject) => {
      const address = runtime?.address;
      if (!address) return reject(new Error("Runtime listener is not started"));
      const body = JSON.stringify(payload);
      const req = request({
        host: address.host,
        port: address.port,
        path: "/v1/notifications",
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      }, (res) => {
        let raw = "";
        res.setEncoding("utf8").on("data", (chunk: string) => { raw += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(raw) }));
      });
      req.on("error", reject);
      req.end(body);
    });
  }

  try {
    runtime = await startRuntime(directory, config, {
      async send() {
        if (deliverMode === "rate_limited") return { status: "rate_limited" };
        if (deliverMode === "failed") throw new Error("Synthetic transport failure");
        return { status: "sent", notificationId: "ok" };
      },
    }, { portOverride: 0, maxFailedEventsPerCaller: 1, maxFailedEventsGlobal: 5 });

    // Minimal standard JSON omits eventKey, source, severity
    const minRes = await post(minimalToken, { title: "Backup done", body: "Completed in 12s", tags: ["db"] });
    assert.equal(minRes.status, 201);
    const minDetail = runtime.detail(String(minRes.body.id));
    assert.equal(minDetail?.source, "backup-script");
    assert.equal(minDetail?.severity, "warning");
    assert.equal(minDetail?.sensitive, true);
    assert.deepEqual(minDetail?.tags, ["prod", "nightly", "db"]);

    // Third-party Uptime Kuma webhook mapping
    const hookRes = await post(webhookToken, {
      heartbeat: { status: 0, msg: "timeout" },
      monitor: { name: "API Gateway" },
      msg: "[API Gateway] [Down] timeout",
      labels: { env: "prod", ignored: "secret" },
    });
    assert.equal(hookRes.status, 201);
    const hookDetail = runtime.detail(String(hookRes.body.id));
    assert.equal(hookDetail?.source, "uptime");
    assert.equal(hookDetail?.title, "API Gateway");
    assert.equal(hookDetail?.severity, "error");
    assert.equal(hookDetail?.sensitive, true);
    assert.deepEqual(hookDetail?.tags, ["monitoring", "env=prod"]);

    // Invalid mapping payload returns 400 invalid_mapping_input
    const badHook = await post(webhookToken, { unrelated: true });
    assert.equal(badHook.status, 400);
    assert.equal(badHook.body.code, "invalid_mapping_input");

    // One-shot submission (omitting eventKey) that hits Paseo 429 must NOT permanently occupy failed-event capacity
    deliverMode = "rate_limited";
    const failedOneShot = await post(webhookToken, {
      heartbeat: { status: 0, msg: "timeout" },
      monitor: { name: "API Gateway" },
      msg: "Down",
    });
    assert.equal(failedOneShot.status, 429);
    assert.equal(failedOneShot.body.code, "paseo_rate_limited");

    deliverMode = "ok";
    const recoveredOneShot = await post(webhookToken, {
      heartbeat: { status: 1, msg: "ok" },
      monitor: { name: "API Gateway" },
      msg: "Recovered",
    });
    assert.equal(recoveredOneShot.status, 201);
    assert.equal(recoveredOneShot.body.status, "accepted");

    // Failed-event storage admission cap blocks new events when full (for explicit keys), while allowing explicit retry
    deliverMode = "failed";
    const firstFailed = await post(minimalToken, { eventKey: "retry-1", title: "Outage 1", body: "Down" });
    assert.equal(firstFailed.status, 503);
    assert.equal(firstFailed.body.code, "delivery_failed");

    const secondBlocked = await post(minimalToken, { eventKey: "retry-2", title: "Outage 2", body: "Down" });
    assert.equal(secondBlocked.status, 503);
    assert.equal(secondBlocked.body.code, "storage_capacity_reached");

    // Explicit retry of the existing failed event still succeeds once delivery recovers
    deliverMode = "ok";
    const retried = await post(minimalToken, { eventKey: "retry-1", title: "Outage 1", body: "Down" });
    assert.equal(retried.status, 201);
    assert.equal(retried.body.status, "accepted");
  } finally {
    await runtime?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("in-flight one-shot delivery survives retention sweep and unknown-outcome transport failure stays openable until TTL", async () => {
  const directory = await mkdtemp(join(tmpdir(), "notify-oneshot-safety-"));
  const token = "pn_os0001.3333333333333333333333333333333333333333333";
  const config = parseNotifyConfig(
    { schemaVersion: 2 },
    {
      oneshot: {
        schemaVersion: 2,
        keys: [{ id: "os0001", tokenHash: hashToken(token) }],
        policy: { allowAttachments: true },
      },
    },
  );
  const pdfBase64 = Buffer.from("%PDF-1.0\nhello").toString("base64");
  let runtime: Awaited<ReturnType<typeof startRuntime>> | undefined;
  let releaseSend: (() => void) | undefined;
  let sendStarted: (() => void) | undefined;
  let mode: "pause-then-sent" | "throw-after-capture" = "pause-then-sent";
  const capturedKeys: string[] = [];

  function post(payload: unknown) {
    return new Promise<{ status: number | undefined; body: Record<string, unknown> }>((resolve, reject) => {
      const address = runtime?.address;
      if (!address) return reject(new Error("Runtime listener is not started"));
      const body = JSON.stringify(payload);
      const req = request({
        host: address.host,
        port: address.port,
        path: "/v1/notifications",
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      }, (res) => {
        let raw = "";
        res.setEncoding("utf8").on("data", (chunk: string) => { raw += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(raw) }));
      });
      req.on("error", reject);
      req.end(body);
    });
  }

  try {
    runtime = await startRuntime(directory, config, {
      async send(payload) {
        if (payload.key) capturedKeys.push(payload.key);
        if (mode === "pause-then-sent") {
          sendStarted?.();
          await new Promise<void>((resolve) => { releaseSend = resolve; });
          return { status: "sent", notificationId: "ok" };
        }
        throw new Error("Ack lost after downstream accepted");
      },
    }, { portOverride: 0, maxFailedEventsPerCaller: 1, maxOneShotFailedPerCaller: 1 });

    // 1. In-flight one-shot delivery MUST survive a retention sweep past the 5-minute threshold
    const startedPromise = new Promise<void>((resolve) => { sendStarted = resolve; });
    const inFlightResponse = post({
      title: "Slow push",
      body: "Still delivering",
      attachments: [{ name: "a.pdf", mime: "application/pdf", base64: pdfBase64 }],
    });
    await startedPromise;
    runtime.sweepNow(new Date(Date.now() + 10 * 60_000));
    releaseSend?.();

    const accepted = await inFlightResponse;
    assert.equal(accepted.status, 201);
    const acceptedId = String(accepted.body.id);
    assert.equal(runtime.detail(acceptedId)?.status, "accepted");
    assert.equal(Buffer.from(runtime.attachment(acceptedId, 0, 0, 1024)?.base64 ?? "", "base64").toString(), "%PDF-1.0\nhello");

    // 2. Transport failure (unknown outcome) keeps the one-shot event openable, does not block explicit-key events, and cleans up after TTL
    mode = "throw-after-capture";
    const unknownOutcome = await post({
      title: "Ambiguous push",
      body: "May have arrived",
      attachments: [{ name: "b.pdf", mime: "application/pdf", base64: pdfBase64 }],
    });
    assert.equal(unknownOutcome.status, 503);
    assert.equal(unknownOutcome.body.code, "delivery_failed");
    const unknownId = capturedKeys[1]!;
    assert.equal(runtime.detail(unknownId)?.title, "Ambiguous push");
    assert.ok(runtime.attachment(unknownId, 0, 0, 1024));

    // Explicit-key event still has its own separate failed-event budget (not blocked by one-shot unknown-outcome)
    const explicitAttempt = await post({ eventKey: "explicit-1", title: "Explicit", body: "Retryable" });
    assert.equal(explicitAttempt.status, 503);
    assert.equal(explicitAttempt.body.code, "delivery_failed");

    // After 6 minutes, sweepNow removes the unaccepted one-shot row while preserving the explicit-key failed row
    runtime.sweepNow(new Date(Date.now() + 6 * 60_000));
    assert.equal(runtime.detail(unknownId), undefined);
    assert.equal(runtime.detail(capturedKeys[2]!)?.status, "failed");
  } finally {
    await runtime?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("silent delivery shares quota, publishes unread updates and preserves the original mode across retries", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "notify-silent-"));
  let runtime: Awaited<ReturnType<typeof startRuntime>> | undefined;
  t.after(async () => {
    await runtime?.close();
    await rm(directory, { recursive: true, force: true });
  });

  const event = { title: "Fixture", body: "Synthetic report" };
  // Simulate interruption between persistence and acceptance.
  const store = new EventStore(join(directory, "events.sqlite"));
  const pending = store.submit({
    ...event, ownerId: "example", source: "example", idempotencyKey: "pending",
    severity: "critical", occurredAt: new Date().toISOString(), silent: true,
  });
  store.close();

  const sends: string[] = [];
  async function start(silent: boolean, allowSilentCritical?: boolean) {
    const config = parseNotifyConfig({ schemaVersion: 2 }, {
      example: {
        schemaVersion: 2,
        keys: [{ id: "ex0001", tokenHash: hashToken(ownerToken) }],
        defaults: { silent },
        policy: { allowSilentCritical },
      },
    });
    runtime = await startRuntime(directory, config, {
      async send(payload) {
        sends.push(payload.title);
        if (sends.length === 1) return { status: "rate_limited" };
        return { status: "sent", notificationId: "fixture" };
      },
    }, { portOverride: 0 });
    return runtime;
  }

  async function post(eventKey: string, changes: Record<string, unknown> = {}) {
    const address = runtime?.address;
    assert.ok(address);
    const response = await fetch(`http://${address.host}:${address.port}/v1/notifications`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ ...event, eventKey, ...changes }),
    });
    return { status: response.status, data: await response.json() };
  }

  const first = await start(true);
  const counts: number[] = [];
  const controller = new AbortController();
  const subscription = first.serveInboxSubscription({
    signal: controller.signal,
    async push(snapshot) { counts.push(snapshot.unreadCount); },
  });
  assert.equal((await post("invalid", { silent: "false" })).status, 400);
  const denied = await post("blocked", { severity: "critical" });
  assert.equal(denied.status, 403);
  assert.equal(denied.data.code, "forbidden_silent_critical");
  assert.equal((await post("pending", { silent: false })).status, 403);
  const quiet = await post("quiet");
  assert.equal(quiet.status, 201);
  assert.equal(quiet.data.status, "accepted");
  assert.ok(quiet.data.acceptedAt);
  assert.equal(quiet.data.rateLimit.remaining, 2);
  assert.deepEqual(counts, [0, 1]);
  assert.deepEqual(sends, []);
  controller.abort();
  await subscription;
  assert.equal((await post("push", { silent: false })).status, 429);
  assert.deepEqual(sends, [event.title]);
  await first.close();

  const second = await start(false, true);
  assert.equal(second.detail(quiet.data.id)?.unread, true);
  const replay = await post("quiet", { silent: false });
  assert.equal(replay.data.id, quiet.data.id);
  assert.equal(replay.data.rateLimit.remaining, 3);
  const retry = await post("pending", { silent: false });
  assert.equal(retry.data.id, pending.id);
  assert.equal(retry.data.status, "accepted");
  assert.equal(second.inboxSummary().hasCriticalUnread, true);
  assert.deepEqual(sends, [event.title]);
  assert.equal((await post("push", { silent: true, title: "Changed" })).status, 201);
  assert.deepEqual(sends, [event.title, event.title]);
  assert.equal((await post("allowed", { silent: true, severity: "critical" })).status, 201);
  assert.equal((await post("limited", { silent: true })).status, 429);
  assert.equal(sends.length, 2);
  assert.equal(second.inboxSummary().unreadCount, 4);
  second.sweepNow(new Date(Date.now() + 31 * 86_400_000));
  assert.equal(second.inboxSummary().unreadCount, 0);
});
