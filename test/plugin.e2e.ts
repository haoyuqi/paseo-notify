import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PluginNotifications } from "@getpaseo/plugin/server";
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
    const first = await call("POST", path, ownerToken, event);
    assert.equal(first.status, 201);
    assert.equal((await call("POST", path, ownerToken, { ...event, clickBehavior: "conversation" })).status, 400);
    assert.equal(first.body.status, "accepted");
    const id = String(first.body.id);
    assert.equal(sent[0]?.body, event.body);
    assert.equal(sent[0]?.data?.notificationId, id);
    assert.equal((await call("POST", path, ownerToken, event)).body.id, id);
    assert.equal(sent.length, 1);
    assert.equal((await call("GET", `${path}/${id}`, config.tokens.other)).status, 404);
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
    assert.equal(sent[1]?.title, "Paseo Notify");
    assert.equal(runtime.detail(queuedId)?.clickBehavior, "details");
    const chunk = runtime.attachment(queuedId, 0, 0, 1024);
    assert.equal(Buffer.from(chunk?.base64 ?? "", "base64").toString(), "%PDF-1.0");
    assert.equal(chunk?.done, true);
    assert.equal(sent.length, 2);
  } finally {
    await runtime?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
