import assert from "node:assert/strict";
import test from "node:test";
import { refreshInboxPages } from "../client/inbox-pages.ts";
import { dayBucketKey, mergeRetainedReadItems, relativeTimeParts } from "../client/inbox-state.ts";
import { eventListRpc } from "../shared/rpc.ts";

const summary = { epoch: "a", revision: 1, unreadCount: 0, hasCriticalUnread: false };
const inboxAt = "2026-01-01T12:00:00.000Z";
function row(n: number) {
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    title: "Test", bodyPreview: "Example", source: "fixture", inboxAt,
    severity: "info", occurredAt: inboxAt, createdAt: inboxAt, status: "accepted",
    unread: false, inboxVersion: 0, sensitive: false, conversationId: null, clickBehavior: "details", attachmentCount: 0,
  } as const;
}

test("list RPC redacts sensitive previews even if the store returned text", () => {
  const page = eventListRpc.output.parse({
    items: [{ ...row(1), sensitive: true }, row(2)], nextCursor: null, summary,
  });
  assert.equal(page.items[0].bodyPreview, "");
  assert.equal(page.items[0].title, "Test");
  assert.equal(page.items[1].bodyPreview, "Example");
});

test("refresh preserves the previous tail across insertions, removal and equal timestamps", async () => {
  const previous = Array.from({ length: 120 }, (_, i) => row(140 - i));
  const current = Array.from({ length: 155 }, (_, i) => row(155 - i)).filter(item => item.id !== row(90).id);
  const page = await refreshInboxPages(previous, async (limit, cursor) => {
    assert.ok(limit <= 100);
    const start = cursor ? current.findIndex(item => item.id === cursor.id) + 1 : 0;
    const items = current.slice(start, start + limit);
    const nextCursor = start + limit < current.length ? { inboxAt, id: items.at(-1)!.id } : null;
    return { items, nextCursor, summary, sources: cursor ? undefined : ["fixture"] };
  }, () => true);
  assert.deepEqual(page?.sources, ["fixture"]);
  assert.deepEqual(page?.items, current.slice(0, -20));
  assert.deepEqual(page?.nextCursor, { inboxAt, id: row(21).id });
});

test("discard stale results and never join pages across daemon restarts", async () => {
  let active = true;
  const first = { items: [row(3)], nextCursor: { id: row(3).id, inboxAt }, summary };
  assert.equal(await refreshInboxPages([], async () => {
    active = false;
    return first;
  }, () => active), null);
  await assert.rejects(refreshInboxPages([], async (_, cursor) => cursor
    ? { items: [], nextCursor: null, summary: { ...summary, epoch: "b" } }
    : first, () => true), /Inbox changed/);
});

test("a clock tick updates both relative time and the local calendar day", () => {
  const start = new Date(2026, 0, 1, 23, 59);
  const iso = start.toISOString();
  const next = start.getTime() + 60_000;
  assert.equal(dayBucketKey(iso, start.getTime()), "today");
  assert.equal(dayBucketKey(iso, next), "yesterday");
  assert.deepEqual(relativeTimeParts(iso, next), { kind: "minutes", count: 1 });
});

test("refresh drops mixed revisions and preserves source choices when a window shrinks", async () => {
  const previous = Array.from({ length: 101 }, (_, i) => row(101 - i));
  const first = {
    items: previous.slice(0, 100), nextCursor: { id: row(2).id, inboxAt }, sources: ["fixture"], summary,
  };
  const last = { items: [], nextCursor: null, summary };
  await assert.rejects(refreshInboxPages(previous, async (_, cursor) => cursor
    ? { ...last, summary: { ...summary, revision: 2 } }
    : first, () => true), /Inbox changed/);

  const page = await refreshInboxPages(previous, async (_, cursor) => cursor ? last : first, () => true);
  assert.deepEqual(page, { ...first, nextCursor: null });
});

test("relative time handles future dates, invalid timestamps and full-day boundaries", () => {
  const now = Date.parse(inboxAt);
  assert.equal(dayBucketKey("invalid", now), "earlier");
  assert.deepEqual(relativeTimeParts("invalid", now), { kind: "justNow" });
  assert.deepEqual(relativeTimeParts(inboxAt, now - 60_000), { kind: "justNow" });
  assert.deepEqual(relativeTimeParts(inboxAt, now + 86_399_999), { kind: "hours", count: 23 });
  assert.deepEqual(relativeTimeParts(inboxAt, now + 86_400_000), { kind: "days", count: 1 });
});

test("mergeRetainedReadItems keeps opened rows in order and yields to newer server versions", () => {
  type Item = Omit<ReturnType<typeof row>, "inboxAt" | "unread" | "status" | "inboxVersion"> & {
    inboxAt: string;
    unread: boolean;
    status: "accepted" | "opened";
    inboxVersion: number;
  };
  const older: Item = { ...row(1), inboxAt: "2026-01-01T11:00:00.000Z", unread: true, status: "accepted", inboxVersion: 2 };
  const middleRead: Item = { ...row(2), inboxAt: "2026-01-01T11:30:00.000Z", unread: false, status: "opened", inboxVersion: 3 };
  const newest: Item = { ...row(3), inboxAt: "2026-01-01T12:00:00.000Z", unread: true, status: "accepted", inboxVersion: 1 };

  // Retained read item absent from server list is merged back in inboxAt descending order.
  const retained = new Map<string, Item>([[middleRead.id, middleRead]]);
  assert.deepEqual(
    mergeRetainedReadItems([newest, older], retained).map((item) => [item.id, item.unread]),
    [[newest.id, true], [middleRead.id, false], [older.id, true]],
  );

  // When server still returns an older version of the item, retained read copy wins.
  const staleServerMiddle: Item = { ...middleRead, unread: true, status: "accepted", inboxVersion: 2 };
  assert.equal(mergeRetainedReadItems([newest, staleServerMiddle], retained)[1].unread, false);

  // When server returns a newer inboxVersion (e.g. re-marked unread), server wins.
  const remarkUnreadMiddle: Item = { ...middleRead, unread: true, status: "opened", inboxVersion: 4 };
  assert.equal(mergeRetainedReadItems([newest, remarkUnreadMiddle], retained)[1].unread, true);
});
