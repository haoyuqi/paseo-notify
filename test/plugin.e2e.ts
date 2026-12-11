import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { PluginNotifications } from "@getpaseo/plugin/server";
import { EventStore } from "../server/event-store.ts";
import { startRuntime } from "../server/runtime.ts";

test("submission reaches the notification transport and survives restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "notify-e2e-"));
  const socketPath = join(directory, "submit.sock");
  const ownerToken = "fixture_owner_token_for_test_only";
  const config = { socketPath, tokens: { example: ownerToken, other: "fixture_other_token_for_test_only" } };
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
    for (const invalid of [
      { clickBehavior: "conversation" },
      { clickBehavior: "conversation", conversation: { project: "unknown" } },
      { conversation: { provider: "example/model" } },
    ]) {
      const rejected = await call("POST", path, ownerToken, { ...event, ...invalid });
      assert.equal(rejected.status, 400);
      assert.equal(rejected.body.code, "invalid_conversation_options");
      assert.equal(sent.length, 0);
    }
    const invalidAttachment = await call("POST", path, ownerToken, {
      ...event,
      attachments: [{ name: "report.pdf", mime: "application/pdf", base64: Buffer.from("Not a PDF").toString("base64") }],
    });
    assert.equal(invalidAttachment.status, 400);
    assert.equal(invalidAttachment.body.code, "invalid_attachment");
    assert.equal(sent.length, 0);

    const [first, concurrentReplay] = await Promise.all([
      call("POST", path, ownerToken, event),
      call("POST", path, ownerToken, event),
    ]);
    assert.deepEqual(concurrentReplay, first);
    assert.equal(first.status, 201);
    assert.equal((await call("POST", path, ownerToken, { ...event, clickBehavior: "conversation" })).status, 400);
    assert.equal(first.body.status, "accepted");
    const id = String(first.body.id);
    assert.equal(sent[0]?.body, event.body);
    assert.equal(sent[0]?.data?.notificationId, id);
    assert.equal((await call("POST", path, ownerToken, event)).body.id, id);
    assert.equal(sent.length, 1);
    assert.equal((await call("GET", `${path}/${id}`, config.tokens.other)).status, 404);
    const otherOwner = await call("POST", path, config.tokens.other, { ...event, body: "Another caller's text" });
    assert.equal(otherOwner.status, 201);
    assert.notEqual(otherOwner.body.id, id);
    assert.equal((await call("GET", `${path}/${otherOwner.body.id}`, ownerToken)).status, 404);
    assert.equal(runtime.opened(id)?.body, event.body);

    accepting = false;
    const failed = await call("POST", path, ownerToken, {
      ...event, eventKey: "attachment", sensitive: true, clickBehavior: "details",
      attachments: [{ name: "test.pdf", mime: "application/pdf", base64: Buffer.from("%PDF-1.0").toString("base64") }],
    });
    assert.equal(failed.status, 503);
    assert.equal(failed.body.code, "delivery_failed");
    assert.equal(sent.length, 2);

    const database = new DatabaseSync(join(directory, "events.sqlite"));
    let failedId: string;
    try {
      const row = database.prepare(`
        SELECT id, status FROM events WHERE owner_id = 'example' AND idempotency_key = 'attachment'
      `).get();
      failedId = String(row?.id);
      assert.equal(row?.status, "failed");
    } finally {
      database.close();
    }
    assert.equal((await call("GET", `${path}/${failedId}`, ownerToken)).body.status, "failed");

    await runtime.close();
    runtime = undefined;
    accepting = true;
    runtime = await startRuntime(directory, config, notifications);
    await delay(5_500);
    assert.equal((await call("GET", `${path}/${id}`, ownerToken)).body.status, "opened");
    assert.equal((await call("GET", `${path}/${failedId}`, ownerToken)).body.status, "failed");
    assert.equal(sent.length, 2);

    const retry = await call("POST", path, ownerToken, {
      ...event, eventKey: "attachment", title: "Changed retry title", body: "Changed retry body",
    });
    assert.equal(retry.status, 201);
    assert.equal(retry.body.id, failedId);
    assert.equal(retry.body.status, "accepted");
    assert.equal(sent.length, 3);
    assert.equal(sent[2]?.key, failedId);
    assert.equal(sent[2]?.title, "Paseo Notify");
    assert.equal(sent[2]?.body, "Open Paseo to view this notification.");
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
    assert.equal(sent.length, 3);

    await runtime.close();
    runtime = undefined;
    runtime = await startRuntime(directory, config, notifications);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal((await call("GET", `${path}/${id}`, ownerToken)).body.status, "opened");
    assert.equal((await call("GET", `${path}/${failedId}`, ownerToken)).body.status, "accepted");
    assert.equal(sent.length, 3);
  } finally {
    await runtime?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an opened legacy record without acceptedAt is not repushed on replay", async () => {
  const directory = await mkdtemp(join(tmpdir(), "notify-opened-replay-"));
  const socketPath = join(directory, "submit.sock");
  const ownerToken = "fixture_opened_owner_token_for_test_only";
  let attempts = 0;
  let runtime: Awaited<ReturnType<typeof startRuntime>> | undefined;

  function call(data: unknown) {
    return new Promise<{ status: number | undefined; body: Record<string, unknown> }>((resolve, reject) => {
      const body = JSON.stringify(data);
      const requestValue = request({ socketPath, path: "/v1/notifications", method: "POST", headers: {
        authorization: `Bearer ${ownerToken}`,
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

    runtime = await startRuntime(directory, { socketPath, tokens: { fixture: ownerToken } }, {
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
