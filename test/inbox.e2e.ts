import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server.ts";
import { hashToken } from "../server/auth.ts";
import {
  eventDetailRpc,
  eventDetailV2Rpc,
  eventListRpc,
  inboxSummaryRpc,
  inboxUpdatesSubscription,
  markAllReadRpc,
  markMatchesReadRpc,
  markUnreadRpc,
  setUnreadRpc,
  notificationOpenedV2Rpc,
} from "../shared/rpc.ts";

type RpcContract = { name: string; input: { parse(value: unknown): unknown }; output: { parse(value: unknown): unknown } };
type SubContract = { name: string; input: { parse(value: unknown): unknown }; event: { parse(value: unknown): unknown } };
type Handler = (input: unknown, context: unknown) => unknown;

async function allocatePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = srv.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

async function postEvent(port: number, token: string, payload: Record<string, unknown>) {
  const body = JSON.stringify(payload);
  return await new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path: "/v1/notifications",
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
          });
        });
      },
    );
    req.once("error", reject);
    req.end(body);
  });
}

test("inbox RPCs, subscription updates, detail-v2, opened-v2, and mark-unread work end to end", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "notify-inbox-e2e-"));
  const directory = join(home, "paseo-notify");
  const callersDir = join(directory, "callers");
  const port = await allocatePort();
  const token = "pn_inb001.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const tokenHash = hashToken(token);
  const previousHome = process.env.PASEO_HOME;
  let cleanup: ReturnType<typeof contribute> | undefined;

  t.after(async () => {
    await cleanup?.();
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  await mkdir(callersDir, { recursive: true, mode: 0o700 });
  await writeFile(
    join(directory, "config.json"),
    JSON.stringify({ schemaVersion: 2, listen: { host: "127.0.0.1", port } }),
    { mode: 0o600 },
  );
  await writeFile(
    join(callersDir, "ops.json"),
    JSON.stringify({
      schemaVersion: 2,
      keys: [{ id: "inb001", tokenHash }],
      policy: { maxSeverity: "critical", allowedSources: ["ops", "database", "backup"] },
    }),
    { mode: 0o600 },
  );

  process.env.PASEO_HOME = home;
  const handlers = new Map<string, Handler>();
  const serverContext = {
    notifications: {
      send: async () => ({ status: "sent" as const }),
    },
    handle: (contract: RpcContract | SubContract, handler: Handler) => {
      handlers.set(contract.name, handler);
    },
  } as unknown as PluginServerContext;

  cleanup = contribute(serverContext);

  const invoke = async <T extends RpcContract>(contract: T, input: unknown) => {
    const handler = handlers.get(contract.name);
    assert.ok(handler, `Missing handler for ${contract.name}`);
    const parsedInput = contract.input.parse(input);
    const result = await handler(parsedInput, {});
    return contract.output.parse(result);
  };

  // Start live subscription before any submissions
  const pushed: Array<{ epoch: string; revision: number; unreadCount: number; hasCriticalUnread: boolean }> = [];
  const abortController = new AbortController();
  const subHandler = handlers.get(inboxUpdatesSubscription.name);
  assert.ok(subHandler);
  const subPromise = Promise.resolve(
    subHandler(
      {},
      {
        signal: abortController.signal,
        push: async (event: unknown) => {
          pushed.push(inboxUpdatesSubscription.event.parse(event));
        },
      },
    ),
  );

  // Wait for runtime + initial snapshot
  await t.waitFor(() => assert.ok(pushed.length > 0), { timeout: 5000 });
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0]?.unreadCount, 0);
  assert.equal(pushed[0]?.hasCriticalUnread, false);

  // Submit a critical notification and an info notification
  const critRes = await postEvent(port, token, {
    eventKey: "crit-1",
    source: "database",
    title: "Database read-only",
    body: "Disk full on primary.",
    severity: "critical",
  });
  assert.equal(critRes.status, 201);
  const critId = critRes.json.id as string;

  const infoRes = await postEvent(port, token, {
    eventKey: "info-1",
    source: "backup",
    title: "Backup done",
    body: "All green.",
    severity: "info",
  });
  assert.equal(infoRes.status, 201);
  const infoId = infoRes.json.id as string;

  await t.waitFor(() => assert.equal(pushed.at(-1)?.unreadCount, 2), { timeout: 5000 });
  const latestPush = pushed.at(-1);
  assert.equal(latestPush?.unreadCount, 2);
  assert.equal(latestPush?.hasCriticalUnread, true);

  // List unread + critical filter
  const critList = (await invoke(eventListRpc, { filter: "unread", severity: "critical" })) as {
    items: Array<{ id: string; unread: boolean }>;
    summary: { unreadCount: number; hasCriticalUnread: boolean };
  };
  assert.equal(critList.items.length, 1);
  assert.equal(critList.items[0]?.id, critId);
  assert.equal(critList.items[0]?.unread, true);
  assert.equal(critList.summary.unreadCount, 2);
  assert.equal(critList.summary.hasCriticalUnread, true);

  const search = await invoke(eventListRpc, {
    source: "database", query: "  FULL on  ", includeSources: true,
  }) as { items: Array<{ id: string }>; sources: string[] };
  assert.deepEqual(search.sources, ["backup", "database"]);
  assert.deepEqual(search.items.map(({ id }) => id), [critId]);
  for (const invalid of ["", " ", "a\u0000b", "x".repeat(129), 42]) {
    assert.equal(eventListRpc.input.safeParse({ query: invalid }).success, false);
    assert.equal(eventListRpc.input.safeParse({ source: invalid }).success, false);
  }

  // detail-v2 returns typed not_found for missing UUID
  const missing = await invoke(eventDetailV2Rpc, { eventId: "00000000-0000-4000-8000-000000000099" });
  assert.deepEqual(missing, { ok: false, reason: "not_found" });

  // detail-v2 + opened-v2 + mark-unread + stale opened-v2 race protection
  const detail = (await invoke(eventDetailV2Rpc, { eventId: critId })) as {
    ok: true;
    event: { id: string; unread: boolean; inboxVersion: number };
  };
  assert.equal(detail.ok, true);
  assert.equal(detail.event.unread, true);
  assert.equal(detail.event.inboxVersion, 0);

  // Legacy event.detail still works unchanged
  const legacyDetail = (await invoke(eventDetailRpc, { eventId: critId })) as { id: string };
  assert.equal(legacyDetail.id, critId);

  const opened = (await invoke(notificationOpenedV2Rpc, {
    eventId: critId,
    expectedInboxVersion: detail.event.inboxVersion,
  })) as { opened: boolean; unread?: boolean };
  assert.equal(opened.opened, true);
  assert.equal(opened.unread, false);

  // Manually mark unread again
  const markedUnread = (await invoke(markUnreadRpc, { eventId: critId })) as {
    ok: true;
    unread: true;
    inboxVersion: number;
    summary: { unreadCount: number; hasCriticalUnread: boolean };
  };
  assert.equal(markedUnread.ok, true);
  assert.equal(markedUnread.inboxVersion, 1);
  assert.equal(markedUnread.summary.unreadCount, 2);
  assert.equal(markedUnread.summary.hasCriticalUnread, true);

  // Delayed stale opened-v2 (expectedInboxVersion=0) must NOT clear unread
  const staleOpened = (await invoke(notificationOpenedV2Rpc, {
    eventId: critId,
    expectedInboxVersion: 0,
  })) as { opened: boolean; unread?: boolean };
  assert.equal(staleOpened.opened, true);
  assert.equal(staleOpened.unread, true);

  // Mark all read clears both
  const bulk = (await invoke(markAllReadRpc, {})) as {
    markedCount: number;
    summary: { unreadCount: number; hasCriticalUnread: boolean };
  };
  assert.equal(bulk.markedCount, 2);
  assert.equal(bulk.summary.unreadCount, 0);
  assert.equal(bulk.summary.hasCriticalUnread, false);

  const summaryAfter = (await invoke(inboxSummaryRpc, {})) as {
    unreadCount: number;
    hasCriticalUnread: boolean;
  };
  assert.equal(summaryAfter.unreadCount, 0);
  assert.equal(summaryAfter.hasCriticalUnread, false);

  // Confirm infoId is still in "all" list as read
  const allList = (await invoke(eventListRpc, { filter: "all" })) as { items: Array<{ id: string; unread: boolean }> };
  assert.equal(allList.items.length, 2);
  assert.ok(allList.items.some((item) => item.id === infoId && item.unread === false));

  const info = eventListRpc.output.parse(allList).items.find((item) => item.id === infoId);
  assert.ok(info);
  assert.equal(info.inboxVersion, 1);
  const inlineInput = { eventId: infoId, unread: true, expectedInboxVersion: info.inboxVersion };
  const inline = setUnreadRpc.output.parse(await invoke(setUnreadRpc, inlineInput));
  assert.equal(inline.updated, true);
  assert.equal(inline.summary.unreadCount, 1);
  const stale = await invoke(setUnreadRpc, { ...inlineInput, unread: false });
  assert.deepEqual(stale, { updated: false, summary: inline.summary });
  const expected = { epoch: inline.summary.epoch, revision: inline.summary.revision };
  const scope = { source: info.source, severity: info.severity, query: "green" };
  assert.equal(markMatchesReadRpc.input.safeParse({ expected, scope: { limit: 30 } }).success, false);
  for (const outdated of [{ ...expected, revision: expected.revision - 1 }, { ...expected, epoch: "old" }]) {
    const rejected = await invoke(markMatchesReadRpc, { expected: outdated, scope });
    assert.deepEqual(rejected, { stale: true, markedCount: 0, summary: inline.summary });
  }
  const missed = await invoke(markMatchesReadRpc, { expected, scope: { ...scope, severity: "error" } });
  assert.deepEqual(missed, { stale: false, markedCount: 0, summary: inline.summary });
  const marked = markMatchesReadRpc.output.parse(await invoke(markMatchesReadRpc, { expected, scope }));
  assert.equal(marked.stale, false);
  assert.equal(marked.markedCount, 1);
  assert.equal(marked.summary.unreadCount, 0);
  assert.equal(marked.summary.revision, expected.revision + 1);

  await invoke(setUnreadRpc, { ...inlineInput, expectedInboxVersion: 3 });
  const read = setUnreadRpc.output.parse(await invoke(setUnreadRpc, {
    eventId: infoId, unread: false, expectedInboxVersion: 4,
  }));
  assert.equal(read.updated, true);
  assert.equal(read.summary.unreadCount, 0);
  const after = eventDetailV2Rpc.output.parse(await invoke(eventDetailV2Rpc, { eventId: infoId }));
  assert.ok(after.ok);
  assert.equal(after.event.status, "accepted");
  assert.equal(after.event.inboxVersion, 5);

  abortController.abort();
  await subPromise;
});
