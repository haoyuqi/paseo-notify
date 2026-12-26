// Run with the extracted v0.1.1 server directory as the first argument.
import { encodeRgbPng } from "../server/png.ts";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadConfig } from "../server/config.ts";
import { startRuntime } from "../server/runtime.ts";

const old = await import(resolve(process.argv[2], "runtime.ts"));
const legacy = await import(resolve(process.argv[2], "config.ts"));
const directory = mkdtempSync(join(tmpdir(), "upgrade-"));
const socketPath = join(directory, "submit.sock");
const tokens = { job: randomBytes(32).toString("hex"), other: randomBytes(32).toString("hex") };
let deliveries = 0;
const notifications = { async send() {
  deliveries++;
  return { status: "sent", notificationId: "fixture" };
} };
const path = "/v1/notifications";
const base64 = encodeRgbPng(Buffer.from([12, 34, 56, 255]), 1, 1).toString("base64");
const event = {
  source: "job", eventKey: "before", title: "Test", body: "Fixture",
  attachments: [{ name: "test.png", mime: "image/png", base64 }],
};
let runtime;
try {
  writeFileSync(join(directory, "config.json"), JSON.stringify({ tokens, socketPath }), { mode: 0o600 });
  runtime = await old.startRuntime(directory, legacy.loadConfig(directory), notifications);
  const id = await new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: "POST", headers: {
      authorization: "Bearer " + tokens.job, "content-type": "application/json",
    } }, (res) => {
      let body = "";
      res.setEncoding("utf8").on("data", chunk => body += chunk);
      res.on("end", () => res.statusCode === 201 ? resolve(JSON.parse(body).id) : reject(Error("Old POST failed")));
    });
    req.on("error", reject);
    req.end(JSON.stringify(event));
  });
  runtime.opened(id);
  runtime.saveConversation(runtime.detail(id), "fixture-agent");
  await runtime.close();
  runtime = undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    runtime = await startRuntime(directory, loadConfig(directory), notifications, { portOverride: 0 });
    assert.equal(existsSync(socketPath), false);
    // A migrated opened event starts read. A manual change must survive the second boot.
    assert.equal(runtime.detail(id).unread, attempt === 1);
    if (attempt === 0) assert.ok(runtime.markUnread(id));
    assert.equal(runtime.detail(id).conversationId, "fixture-agent");
    assert.equal(runtime.detail(id).status, "opened");
    assert.equal(runtime.attachment(id, 0, 0, 100).base64, base64);
    const url = "http://127.0.0.1:" + runtime.address.port + path;
    for (const [token, expected] of [[tokens.job, 200], [tokens.other, 404], ["x".repeat(32), 401]]) {
      const result = await fetch(url + "/" + id, { headers: { authorization: "Bearer " + token } });
      assert.equal(result.status, expected);
      await result.arrayBuffer();
    }
    const result = await fetch(url, {
      method: "POST", headers: { authorization: "Bearer " + tokens.job, "content-type": "application/json" },
      body: JSON.stringify({ ...event, eventKey: "after" }),
    });
    assert.equal(result.status, 201);
    await result.arrayBuffer();
    await runtime.close();
    runtime = undefined;
  }
  assert.equal(deliveries, 2);
  console.log("v0.1.1 upgrade and HTTP restart passed");
} finally {
  await runtime?.close();
  rmSync(directory, { recursive: true, force: true });
}
