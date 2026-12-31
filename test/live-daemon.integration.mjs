import { encodeRgbPng } from "../server/png.ts";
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

    const png = encodeRgbPng(Buffer.from([12, 34, 56, 255]), 1, 1);
    const pdfObjects = [
      { id: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
      { id: 2, body: "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>" },
      { id: 3, body: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>" },
      { id: 4, body: "<< /Length 44 >>\nstream\nBT /F1 18 Tf 72 700 Td (Live Daemon Page 1) Tj ET\nendstream" },
      { id: 5, body: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 6 0 R >>" },
      { id: 6, body: "<< /Length 44 >>\nstream\nBT /F1 18 Tf 72 700 Td (Live Daemon Page 2) Tj ET\nendstream" },
      { id: 7, body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>" },
    ];
    let pdfText = "%PDF-1.4\n";
    const pdfOffsets = [0];
    for (const obj of pdfObjects) {
      pdfOffsets[obj.id] = Buffer.byteLength(pdfText);
      pdfText += `${obj.id} 0 obj\n${obj.body}\nendobj\n`;
    }
    const xrefPos = Buffer.byteLength(pdfText);
    pdfText += `xref\n0 ${pdfObjects.length + 1}\n0000000000 65535 f \n`;
    for (let id = 1; id <= pdfObjects.length; id += 1) {
      pdfText += `${String(pdfOffsets[id]).padStart(10, "0")} 00000 n \n`;
    }
    pdfText += `trailer\n<< /Size ${pdfObjects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
    const pdf = Buffer.from(pdfText, "latin1");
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
    const logMessage = "Test log 测试";
    const quiet = await call("POST", path, {
      attachments: [{ name: "fixture.log", mime: "text/plain", base64: Buffer.from(logMessage).toString("base64") }],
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
    assert.equal(read.event.attachments[0].mime, "text/plain");
    const page = await rpc("event.text-page", { eventId: silentId, attachmentIndex: 0, page: 0 });
    assert.equal(page.text, logMessage);
    await assert.rejects(rpc("event.text-page", { eventId: reportId, attachmentIndex: 1, page: 0 }));
    await assert.rejects(rpc("event.attachment-chunk", { eventId: silentId, attachmentIndex: 0, offset: 0 }));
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
    // Images transfer over attachment-chunk; raw PDF bytes are refused over attachment-chunk.
    {
      const decoded = [];
      let offset = 0;
      for (let i = 0; i < 3; i++) {
        const part = await client.invokePluginRpc("paseo-notify", "event.attachment-chunk", {
          eventId: reportId, attachmentIndex: 0, offset,
        });
        const chunk = Buffer.from(part.base64, "base64");
        decoded.push(chunk);
        if (part.done) break;
        assert.ok(chunk.length > 0);
        offset += chunk.length;
      }
      assert.ok(Buffer.concat(decoded).equals(png), "Image attachment bytes changed during transfer");
    }
    await assert.rejects(
      client.invokePluginRpc("paseo-notify", "event.attachment-chunk", {
        eventId: reportId, attachmentIndex: 1, offset: 0,
      }),
    );

    // Malicious PDF with JavaScript / OpenAction is rejected on ingest (400 invalid_attachment).
    const maliciousPdf = Buffer.from(
      "%PDF-1.4\n" +
      "1 0 obj\n<< /Type /Catalog /Pages 2 0 R /OpenAction << /Type /Action /S /JavaScript /JS (app.alert(1)) >> >>\nendobj\n" +
      "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n" +
      "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n" +
      "xref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000118 00000 n \n0000000175 00000 n \n" +
      "trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n245\n%%EOF\n",
      "latin1",
    );
    const blockedMalicious = await call("POST", path, {
      ...sample,
      eventKey: randomUUID(),
      silent: true,
      attachments: [{ name: "evil.pdf", mime: "application/pdf", base64: maliciousPdf.toString("base64") }],
    });
    assert.equal(blockedMalicious.status, 400);
    assert.equal(blockedMalicious.body.code, "invalid_attachment");

    const pdfInfo = await rpc("event.pdf-info", { eventId: reportId, attachmentIndex: 1 });
    assert.equal(pdfInfo.pageCount, 2);
    assert.equal(pdfInfo.pages.length, 2);
    const pdfPage0 = await rpc("event.pdf-page", { eventId: reportId, attachmentIndex: 1, page: 0, width: 640 });
    const pdfPage1 = await rpc("event.pdf-page", { eventId: reportId, attachmentIndex: 1, page: 1, width: 640 });
    assert.equal(pdfPage0.mime, "image/png");
    assert.equal(Buffer.from(pdfPage0.base64, "base64").subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.notEqual(pdfPage0.base64, pdfPage1.base64);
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
    const page = await reconnected.invokePluginRpc("paseo-notify", "event.text-page", {
      eventId: silentId, attachmentIndex: 0, page: 0,
    });
    assert.equal(page.text, "Test log 测试");
    assert.equal(quiet.event.status, "accepted");
  } finally {
    await reconnected.close();
  }
});
