import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { resolve, join } from "node:path";
import { test } from "node:test";
import { createHostClient } from "@getpaseo/client/node";

test("the configured local Paseo daemon accepts text and returns authenticated attachment bytes", { timeout: 20_000 }, async () => {
  const home = resolve(process.env.PASEO_NOTIFY_TEST_HOME ?? ".local/paseo-test");
  const directory = join(home, "paseo-notify");
  const { tokens, socketPath = join(directory, "submit.sock") } = JSON.parse(readFileSync(join(directory, "config.json"), "utf8"));
  const token = tokens.fixture;
  assert.ok(typeof token === "string" && token.length > 0, "Configure the fixture caller on the isolated daemon");
  const path = "/v1/notifications";
  const sample = {
    eventKey: randomUUID(),
    source: "fixture",
    title: "Paseo Notify integration test",
    body: "Plain text message from the isolated test instance.",
  };

  function call(method, url, data, authorized = true) {
    return new Promise((resolveReply, reject) => {
      const payload = data === undefined ? undefined : JSON.stringify(data);
      const req = request({
        socketPath, path: url, method, headers: {
          ...(authorized ? { authorization: `Bearer ${token}` } : {}),
          ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
        },
      }, (res) => {
        let response = "";
        res.setEncoding("utf8").on("data", (chunk) => { response += chunk; });
        res.on("end", () => {
          try { resolveReply({ status: res.statusCode, body: JSON.parse(response) }); }
          catch { reject(new Error("Invalid response from the test daemon")); }
        });
      });
      req.on("error", reject);
      req.end(payload);
    });
  }

  assert.equal((await call("POST", path, sample, false)).status, 401);
  const submitted = await call("POST", path, sample);
  assert.equal(submitted.status, 201);
  assert.equal(submitted.body.status, "accepted");
  const eventId = submitted.body.id;
  assert.equal(typeof eventId, "string");
  assert.equal((await call("POST", path, sample)).body.id, eventId);

  const client = createHostClient(process.env.PASEO_NOTIFY_TEST_ENDPOINT ?? "127.0.0.1:16767", {
    clientId: readFileSync(join(home, "cli-client-id"), "utf8").trim(),
    clientType: "cli",
    localCredential: () => readFileSync(join(home, "local-credential"), "utf8").trim(),
    connectTimeoutMs: 5_000,
  });
  try {
    await client.connect();
    const id = { eventId };
    const detail = await client.invokePluginRpc("paseo-notify", "event.detail", id);
    assert.equal(detail.body, sample.body);
    assert.equal(detail.clickBehavior, "details");
    await assert.rejects(client.invokePluginRpc("paseo-notify", "event.start-conversation", { ...id, confirmed: false }));
    assert.deepEqual(await client.invokePluginRpc("paseo-notify", "event.opened", id), { opened: true });
    const status = await call("GET", `${path}/${eventId}`);
    assert.equal(status.body.status, "opened");
    assert.ok(status.body.acceptedAt && status.body.openedAt);

    const png = Buffer.from("89504e470d0a1a0a0000000d494844520000000100000001", "hex");
    const pdf = Buffer.concat([Buffer.from("%PDF-1.0\n"), Buffer.alloc(60_000, 32)]);
    const attachments = [
      { name: "fixture.png", mime: "image/png", bytes: png },
      { name: "fixture.pdf", mime: "application/pdf", bytes: pdf },
    ];
    const report = await call("POST", path, {
      ...sample,
      eventKey: randomUUID(),
      sensitive: true,
      clickBehavior: "conversation",
      attachments: attachments.map(({ name, mime, bytes }) => ({
        name, mime, base64: bytes.toString("base64"),
      })),
    });
    assert.equal(report.status, 201);
    const reportId = report.body.id;
    const reportDetail = await client.invokePluginRpc("paseo-notify", "event.detail", { eventId: reportId });
    assert.equal(reportDetail.clickBehavior, "conversation");
    assert.equal(reportDetail.conversationId, null);
    assert.deepEqual(reportDetail.attachments, attachments.map(({ name, mime, bytes }) => ({ name, mime, size: bytes.length })));
    for (const [attachmentIndex, { bytes }] of attachments.entries()) {
      const decoded = [];
      let offset = 0;
      for (let i = 0; i < 3; i++) {
        const part = await client.invokePluginRpc("paseo-notify", "event.attachment-chunk", {
          eventId: reportId, attachmentIndex, offset,
        });
        const chunk = Buffer.from(part.base64, "base64");
        decoded.push(chunk);
        if (part.done) break;
        assert.ok(chunk.length > 0);
        offset += chunk.length;
      }
      assert.deepEqual(Buffer.concat(decoded), bytes);
    }
  } finally {
    await client.close();
  }
});
