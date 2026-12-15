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
import type { NotifyConfig } from "../server/config.ts";
import { EventStore } from "../server/event-store.ts";
import { startRuntime } from "../server/runtime.ts";

const ownerToken = "pn_ex0001.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ownerTokenRotated = "pn_ex0002.ccccccccccccccccccccccccccccccccccccccccccc";
const otherToken = "pn_ot0001.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

test("submission enforces caller auth, policy, retry re-authorization, and survives restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "notify-e2e-"));
  const socketPath = join(directory, "submit.sock");
  const config: NotifyConfig = {
    schemaVersion: 1,
    socketPath,
    callers: {
      example: {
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
        keys: [{ id: "ot0001", tokenHash: hashToken(otherToken) }],
        policy: {
          allowedSources: ["other", "fixture"],
        },
      },
    },
  };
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
      const body = data === undefined ? undefined : JSON.stringify(data);
      const req = request({ socketPath, path, method, headers: {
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
    runtime = await startRuntime(directory, config, notifications);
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
    runtime = await startRuntime(directory, tightenedConfig, notifications);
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
    runtime = await startRuntime(directory, sensitiveConfig, notifications);
    const failedUpgradedRetry = await call("POST", path, ownerToken, {
      ...event, eventKey: "attachment", sensitive: false, title: "Changed retry title", body: "Changed retry body",
    });
    assert.equal(failedUpgradedRetry.status, 429);
    assert.equal(runtime.detail(failedId)?.sensitive, true);

    // Relax requireSensitive back to false and allow delivery -> stored event MUST stay sensitive: true
    await runtime.close();
    runtime = undefined;
    accepting = true;
    runtime = await startRuntime(directory, config, notifications);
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
    runtime = await startRuntime(directory, { schemaVersion: 1, socketPath, callers: {} }, notifications);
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
  const socketPath = join(directory, "submit.sock");
  const fixtureToken = "pn_fix001.ddddddddddddddddddddddddddddddddddddddddddd";
  let attempts = 0;
  let runtime: Awaited<ReturnType<typeof startRuntime>> | undefined;

  function call(data: unknown) {
    return new Promise<{ status: number | undefined; body: Record<string, unknown> }>((resolve, reject) => {
      const body = JSON.stringify(data);
      const requestValue = request({ socketPath, path: "/v1/notifications", method: "POST", headers: {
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

    runtime = await startRuntime(directory, {
      schemaVersion: 1,
      socketPath,
      callers: {
        fixture: { keys: [{ id: "fix001", tokenHash: hashToken(fixtureToken) }] },
      },
    }, {
      async send() {
        attempts++;
        return { status: "sent", notificationId: "unexpected" };
      },
    });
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
