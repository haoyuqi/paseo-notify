import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    const queued = await call("POST", path, ownerToken, {
      ...event, eventKey: "attachment", sensitive: true, clickBehavior: "details",
      attachments: [{ name: "test.pdf", mime: "application/pdf", base64: Buffer.from("%PDF-1.0").toString("base64") }],
    });
    assert.equal(queued.body.status, "queued");
    const queuedId = String(queued.body.id);

    await runtime.close();
    runtime = undefined;
    accepting = true;
    runtime = await startRuntime(directory, config, notifications);
    assert.equal((await call("GET", `${path}/${id}`, ownerToken)).body.status, "opened");
    assert.equal((await call("GET", `${path}/${queuedId}`, ownerToken)).body.status, "accepted");
    assert.equal(sent[2]?.title, "Paseo Notify");
    assert.equal(runtime.detail(queuedId)?.clickBehavior, "details");
    const chunk = runtime.attachment(queuedId, 0, 0, 1024);
    assert.equal(Buffer.from(chunk?.base64 ?? "", "base64").toString(), "%PDF-1.0");
    assert.equal(chunk?.done, true);
    assert.equal(sent.length, 3);
  } finally {
    await runtime?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("restart recovery reaches later events when the first batch remains queued", { timeout: 12_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "notify-delivery-backlog-"));
  let runtime: Awaited<ReturnType<typeof startRuntime>> | undefined;
  t.after(async () => {
    try { await runtime?.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });

  const store = new EventStore(join(directory, "events.sqlite"));
  let target: string;
  try {
    for (let i = 0; i < 101; i++) {
      store.submit({
        ownerId: "fixture", idempotencyKey: `backlog-${i}`, source: "fixture",
        title: "Backlog", body: "Synthetic alert", severity: "info", occurredAt: "2026-01-01T00:00:00Z",
      });
    }
    const ordered = store.listPending(101);
    target = ordered[100]!.id;
  } finally { store.close(); }

  const attempted = new Set<string>();
  runtime = await startRuntime(directory, { tokens: {} }, {
    async send(payload) {
      assert.ok(payload.key);
      attempted.add(payload.key);
      return payload.key === target
        ? { status: "sent", notificationId: "backlog-recovered" }
        : { status: "rate_limited" };
    },
  });
  const deadline = Date.now() + 8_000;
  while (runtime.detail(target)?.status !== "accepted" && Date.now() < deadline) await delay(50);
  assert.equal(runtime.detail(target)?.status, "accepted");
  assert.equal(attempted.size, 101);
});
