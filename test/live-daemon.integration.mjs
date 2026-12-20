import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { resolve, join } from "node:path";
import { test } from "node:test";
import { createHostClient } from "@getpaseo/client/node";

test("the isolated Paseo daemon serves attachments and restores delivery and Inbox state after restart", { timeout: 90_000 }, async () => {
  const home = resolve(process.env.PASEO_NOTIFY_TEST_HOME ?? ".local/paseo-test");
  const directory = join(home, "paseo-notify");
  const { listen = {} } = JSON.parse(readFileSync(join(directory, "config.json"), "utf8"));
  const host = listen.host ?? "127.0.0.1";
  const port = listen.port ?? 6766;
  const token = process.env.PASEO_NOTIFY_FIXTURE_TOKEN;
  assert.ok(typeof token === "string" && token.length > 0, "Pass PASEO_NOTIFY_FIXTURE_TOKEN for the isolated daemon");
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
        host, port, path: url, method, headers: {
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
  const rejected = await call("POST", path, {
    ...sample, clickBehavior: "conversation", conversation: { project: "fixture-not-configured" },
  });
  assert.equal(rejected.status, 403);
  assert.equal(rejected.body.code, "forbidden_conversation");
  const submitted = await call("POST", path, sample);
  assert.equal(submitted.status, 201);
  assert.equal(submitted.body.status, "accepted");
  const eventId = submitted.body.id;
  assert.equal(typeof eventId, "string");
  assert.equal((await call("POST", path, sample)).body.id, eventId);

  const readOptionalFile = (filePath) => (existsSync(filePath) ? readFileSync(filePath, "utf8").trim() : undefined);
  const clientId = readOptionalFile(join(home, "cli-client-id")) ?? `paseo-notify-test-${randomUUID()}`;
  const connectClient = () => createHostClient(process.env.PASEO_NOTIFY_TEST_ENDPOINT ?? "127.0.0.1:16767", {
    clientId,
    clientType: "cli",
    localCredential: () => readOptionalFile(join(home, "local-credential")),
    connectTimeoutMs: 5_000,
  });
  const client = connectClient();
  let expectedAfterRestart;
  let silentId;
  let expected;
  const scope = { source: "fixture", severity: "info", query: "quiet" };
  try {
    await client.connect();
    const id = { eventId };
    const detail = await client.invokePluginRpc("paseo-notify", "event.detail", id);
    assert.equal(detail.body, sample.body);
    assert.equal(detail.clickBehavior, "details");
    assert.deepEqual(detail.tags, ["ci"]);
    await assert.rejects(client.invokePluginRpc("paseo-notify", "event.start-conversation", { ...id, confirmed: false }));
    assert.deepEqual(await client.invokePluginRpc("paseo-notify", "event.opened", id), { opened: true });
    const status = await call("GET", `${path}/${eventId}`);
    assert.equal(status.body.status, "opened");
    assert.ok(status.body.acceptedAt && status.body.openedAt);
    assert.deepEqual(status.body.rateLimit, { scope: "plugin", remaining: 2 });
    expectedAfterRestart = { ...status.body, rateLimit: { scope: "plugin", remaining: 3 } };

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
      clickBehavior: "details",
      attachments: attachments.map(({ name, mime, bytes }) => ({
        name, mime, base64: bytes.toString("base64"),
      })),
    });
    assert.equal(report.status, 201);
    const reportId = report.body.id;
    const quiet = await call("POST", path, {
      ...sample, eventKey: randomUUID(), title: "Quiet update", severity: "info", silent: true,
    });
    assert.equal(quiet.status, 201);
    assert.equal(quiet.body.status, "accepted");
    silentId = quiet.body.id;

    const rpc = (name, input) => client.invokePluginRpc("paseo-notify", name, input);
    const first = await rpc("event.list", { filter: "unread", limit: 1, includeSources: true });
    assert.deepEqual(first.sources, ["fixture"]);
    assert.equal(first.summary.unreadCount, 2);
    assert.ok(first.nextCursor);
    const next = await rpc("event.list", { filter: "unread", limit: 1, cursor: first.nextCursor });
    assert.equal(next.nextCursor, null);
    const rows = [...first.items, ...next.items];
    assert.deepEqual(rows.map(row => row.id).sort(), [reportId, silentId].sort());
    assert.equal(rows.find(row => row.id === reportId).bodyPreview, "");
    const matches = await rpc("event.list", scope);
    assert.deepEqual(matches.items.map(row => row.id), [silentId]);
    const { epoch, revision } = matches.summary;
    const batch = await rpc("event.mark-matches-read", { scope, expected: { epoch, revision } });
    assert.equal(batch.stale, false);
    assert.equal(batch.markedCount, 1);
    assert.equal(batch.summary.unreadCount, 1);
    const read = await rpc("event.detail-v2", { eventId: silentId });
    assert.equal(read.event.unread, false);
    assert.equal(read.event.status, "accepted");
    const restored = await rpc("event.set-unread", {
      eventId: silentId, unread: true, expectedInboxVersion: read.event.inboxVersion,
    });
    assert.equal(restored.updated, true);
    assert.equal(restored.summary.unreadCount, 2);
    expected = { epoch: restored.summary.epoch, revision: restored.summary.revision };

    const reportDetail = await client.invokePluginRpc("paseo-notify", "event.detail", { eventId: reportId });
    assert.equal(reportDetail.body, sample.body);
    assert.equal(reportDetail.clickBehavior, "details");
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
      assert.ok(Buffer.concat(decoded).equals(bytes), "Attachment bytes changed during transfer");
    }
  } finally {
    await client.close();
  }

  const cliVersion = process.env.PASEO_NOTIFY_TEST_CLI_VERSION;
  const command = cliVersion ? "npm" : "paseo";
  const prefix = cliVersion ? ["exec", "--yes", "--package", `@getpaseo/cli@${cliVersion}`, "--", "paseo"] : [];
  await promisify(execFile)(command, [...prefix, "daemon", "restart", "--home", home, "--timeout", "45"], { timeout: 60_000 });

  const reconnected = connectClient();
  try {
    await reconnected.connect();
    assert.deepEqual((await call("GET", `${path}/${eventId}`)).body, expectedAfterRestart);
    assert.deepEqual((await call("POST", path, sample)).body, expectedAfterRestart);
    const detail = await reconnected.invokePluginRpc("paseo-notify", "event.detail", { eventId });
    assert.equal(detail.body, sample.body);
    assert.equal(detail.status, "opened");
    const stale = await reconnected.invokePluginRpc("paseo-notify", "event.mark-matches-read", { scope, expected });
    assert.notEqual(stale.summary.epoch, expected.epoch);
    assert.equal(stale.stale, true);
    assert.equal(stale.markedCount, 0);
    assert.equal(stale.summary.unreadCount, 2);
    const quiet = await reconnected.invokePluginRpc("paseo-notify", "event.detail-v2", { eventId: silentId });
    assert.equal(quiet.event.unread, true);
    assert.equal(quiet.event.status, "accepted");
  } finally {
    await reconnected.close();
  }
});
