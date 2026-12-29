import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { dayBucketKey, mergeInboxPages, reconcileInboxSnapshot, relativeTimeParts } from "../client/inbox-state.ts";
import { buildInboxPredicate, EventStore, type NewEvent } from "../server/event-store.ts";
import { InboxCoordinator, type InboxSnapshot } from "../server/inbox.ts";

function makeEvent(key: string, overrides: Partial<NewEvent> = {}): NewEvent {
  return {
    ownerId: "ops",
    idempotencyKey: key,
    source: "monitor",
    title: `Alert ${key}`,
    body: `Body for ${key}`,
    severity: "info",
    occurredAt: "2026-12-18T10:00:00.000Z",
    ...overrides,
  };
}

function withStore(run: (store: EventStore, dbPath: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "paseo-inbox-test-"));
  const dbPath = join(dir, "events.sqlite");
  const store = new EventStore(dbPath);
  try {
    run(store, dbPath);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("inbox excludes failed rows, filters by read status and severity, and paginates stably on equal timestamps", () => {
  withStore((store, dbPath) => {
    const failed = store.submit(makeEvent("failed-1", { severity: "critical" }));
    const e1 = store.submit(makeEvent("e1", { severity: "critical", body: "x".repeat(200) }));
    const e2 = store.submit(makeEvent("e2", { severity: "error" }));
    const e3 = store.submit(makeEvent("e3", { severity: "warning" }));
    const e4 = store.submit(makeEvent("e4", { severity: "info" }));

    store.markAccepted("ops", e1.id);
    store.markAccepted("ops", e2.id);
    store.markAccepted("ops", e3.id);
    store.markAccepted("ops", e4.id);
    store.markOpened("ops", e4.id);

    // Force identical inbox_at on e1/e2/e3 to verify UUID tie-breaking in keyset pagination.
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("UPDATE events SET inbox_at = ? WHERE id IN (?, ?, ?)").run(
        "2026-12-18T12:00:00.000Z",
        e1.id,
        e2.id,
        e3.id,
      );
      db.prepare("UPDATE events SET inbox_at = ? WHERE id = ?").run("2026-12-18T11:00:00.000Z", e4.id);
    } finally {
      db.close();
    }

    assert.deepEqual(store.inboxCounts(), { unreadCount: 3, hasCriticalUnread: true });

    const page1 = store.listInbox({ filter: "unread", limit: 2 });
    assert.equal(page1.items.length, 2);
    assert.ok(page1.nextCursor);

    const page2 = store.listInbox({ filter: "unread", limit: 2, cursor: page1.nextCursor });
    assert.equal(page2.items.length, 1);
    assert.equal(page2.nextCursor, null);

    const unreadIds = [...page1.items, ...page2.items].map((i) => i.id).sort();
    assert.deepEqual(unreadIds, [e1.id, e2.id, e3.id].sort());
    assert.ok(!unreadIds.includes(failed.id));

    const critOnly = store.listInbox({ filter: "all", severity: "critical", limit: 10 });
    assert.equal(critOnly.items.length, 1);
    assert.equal(critOnly.items[0]?.id, e1.id);
    assert.equal(critOnly.items[0]?.bodyPreview.length, 160);
  });
});

test("batch read uses the listing predicate across pages and leaves other rows untouched", () => {
  withStore((store) => {
    const scope = { source: "monitor", severity: "warning", query: "needle" } as const;
    const matches = { severity: scope.severity, title: "Report", body: "a needle" };
    const accepted = (key: string, overrides: Partial<NewEvent>) => {
      const row = store.submit(makeEvent(key, { ...matches, ...overrides }));
      return store.markAccepted("ops", row.id)!;
    };
    const others = [
      accepted("other-source", { source: "backup" }),
      accepted("other-level", { severity: "error" }),
      accepted("other-text", { body: "unrelated" }),
      store.submit(makeEvent("failed", matches)),
    ];
    const expected = Array.from({ length: 31 }, (_, i) => accepted(String(i), {}));
    const page = store.listInbox({ ...scope, filter: "unread", limit: 30 });
    assert.ok(page.nextCursor);
    assert.equal(store.markAllRead(scope), expected.length);
    assert.equal(store.markAllRead(scope), 0);
    for (const event of expected) {
      assert.deepEqual(store.getById(event.id), { ...event, unread: false, inboxVersion: 1 });
    }
    for (const event of others) assert.deepEqual(store.getById(event.id), event);
    assert.equal(store.markAllRead({ source: scope.source }), 2);
    assert.equal(store.markAllRead({ query: scope.query }), 1);
    assert.equal(store.markAllRead(), 0);
  });
});

test("inline changes guard versions without opening events or overwriting newer decisions", () => {
  withStore((store) => {
    const event = store.submit(makeEvent("linked", { clickBehavior: "conversation" }));
    assert.equal(store.setUnread(event.id, false, 0), false);
    store.markAccepted("ops", event.id);
    const before = store.associateConversation("ops", event.id, "existing-agent");
    const [row] = store.listInbox({ filter: "all", limit: 1 }).items;
    assert.ok(row);
    assert.equal(row.inboxVersion, 0);
    assert.equal(store.setUnread(row.id, false, row.inboxVersion), true);
    assert.deepEqual(store.getById(row.id), { ...before, unread: false, inboxVersion: 1 });
    assert.equal(store.setUnread(row.id, true, 1), true);
    assert.equal(store.setUnread(row.id, false, row.inboxVersion), false);
    assert.deepEqual(store.getById(row.id), { ...before, inboxVersion: 2 });

    // A delayed conversation open records the actual open, preserving manual unread.
    const opened = store.markOpened("ops", row.id, row.inboxVersion);
    assert.equal(opened?.status, "opened");
    assert.equal(opened?.unread, true);
    assert.equal(store.markOpened("ops", row.id)?.unread, true);
    assert.equal(store.markOpened("ops", row.id, 2)?.unread, false);
    assert.equal(store.setUnread(row.id, true, 2), true);
    assert.equal(store.markAllRead(), 1);
    assert.equal(store.setUnread(row.id, true, 3), false);
    assert.deepEqual(store.getById(row.id), { ...opened, unread: false, inboxVersion: 4 });
  });
});

test("source choices include only visible events and literal search combines with pagination", () => {
  withStore((store) => {
    const source = "Monitor_%!";
    const title = "Café 100%_!";
    const body = "x".repeat(200) + " CAFÉ 100%_!";
    store.submit(makeEvent("hidden", { source: "hidden", title }));
    const opened = store.submit(makeEvent("opened", { source: "archive", title }));
    store.markOpened("ops", opened.id);
    const matches = ["title", "body"].map((key) => {
      const row = store.submit(makeEvent(key, { source, ...(key === "title" ? { title } : { body }) }));
      store.markAccepted("ops", row.id);
      return row.id;
    });
    for (const [key, overrides] of Object.entries({
      wildcard: { title: "Café 100abc!" },
      severity: { severity: "critical" },
      other: { source: source.toLowerCase() },
      read: {},
    })) {
      const row = store.submit(makeEvent(key, { source, title, ...overrides }));
      store.markAccepted("ops", row.id);
      if (key === "read") store.markOpened("ops", row.id);
    }
    const filters = { filter: "unread", source, query: "café 100%_!", severity: "info", limit: 1 } as const;
    const first = store.listInbox({ ...filters, includeSources: true });
    assert.deepEqual(first.sources, [source, "archive", source.toLowerCase()]);
    assert.ok(first.nextCursor);
    const second = store.listInbox({ ...filters, cursor: first.nextCursor });
    assert.equal(second.nextCursor, null);
    assert.ok(!("sources" in second));
    assert.deepEqual([...first.items, ...second.items].map(({ id }) => id).sort(), matches.sort());
    assert.deepEqual(store.listInbox({ ...filters, query: "' OR 1=1 --" }).items, []);
    assert.deepEqual(store.listInbox({ ...filters, source: "hidden", filter: "all" }).items, []);
  });
});

test("inbox search walks ordered partial indexes without a temporary sort", () => {
  withStore((_store, dbPath) => {
    const db = new DatabaseSync(dbPath);
    try {
      db.function("inbox_lower", (value) => String(value).toLowerCase());
      for (const source of [undefined, "monitor"]) {
        const { conditions, params } = buildInboxPredicate({ filter: "all", source, query: "alert" });
        const plan = db.prepare(`
          EXPLAIN QUERY PLAN SELECT id, COALESCE(inbox_at, accepted_at, opened_at, created_at) AS inbox_at
          FROM events WHERE ${conditions.join(" AND ")}
          ORDER BY events.inbox_at DESC, id DESC LIMIT 31
        `).all(...params).map((row) => row.detail).join(" ");
        assert.match(plan, source ? /events_inbox_source_order/ : /events_inbox_order/);
        assert.doesNotMatch(plan, /TEMP B-TREE/);
      }
    } finally {
      db.close();
    }
  });
});

test("sensitive inbox rows retain titles and keep bodies in details only", () => {
  withStore((store) => {
    const event = store.submit(makeEvent("redacted", { sensitive: true }));
    store.markAccepted("ops", event.id);
    const [item] = store.listInbox({ filter: "all", query: "Body for redacted", limit: 1 }).items;
    assert.equal(item.sensitive, true);
    assert.equal(item.title, event.title);
    assert.equal(item.bodyPreview, "");
    assert.equal(store.getById(item.id)?.body, event.body);
  });
});

test("markAllRead does not fabricate opened_at and markUnread preserves lifecycle and retention semantics", () => {
  withStore((store, dbPath) => {
    const accepted = store.submit(makeEvent("acc-1", { severity: "critical" }));
    store.markAccepted("ops", accepted.id);

    const lostAckOneShot = store.submit(makeEvent("oneshot-1", { explicitEventKey: false }));
    store.markOpened("ops", lostAckOneShot.id);

    assert.deepEqual(store.inboxCounts(), { unreadCount: 1, hasCriticalUnread: true });

    // Mark all read clears unread without mutating status or opened_at
    assert.equal(store.markAllRead(), 1);
    assert.deepEqual(store.inboxCounts(), { unreadCount: 0, hasCriticalUnread: false });
    const afterBulk = store.getById(accepted.id);
    assert.equal(afterBulk?.status, "accepted");
    assert.equal(afterBulk?.openedAt, null);
    assert.equal(afterBulk?.unread, false);

    // Mark unread on opened one-shot with null accepted_at preserves status='opened' and bumps inbox_version
    const marked = store.markUnread(lostAckOneShot.id);
    assert.equal(marked?.status, "opened");
    assert.equal(marked?.acceptedAt, null);
    assert.ok(marked?.openedAt);
    assert.equal(marked?.unread, true);
    assert.equal(marked?.inboxVersion, 1);

    // Stale automatic markOpened with expectedInboxVersion=0 must NOT clear manual unread
    const staleOpen = store.markOpened("ops", lostAckOneShot.id, 0);
    assert.equal(staleOpen?.unread, true);

    // Fresh markOpened with matching expectedInboxVersion=1 clears unread
    const freshOpen = store.markOpened("ops", lostAckOneShot.id, 1);
    assert.equal(freshOpen?.unread, false);

    // Re-marking unread still allows purgeExpired to clean old opened one-shot row
    store.markUnread(lostAckOneShot.id);
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("UPDATE events SET opened_at = ? WHERE id = ?").run("2020-01-01T00:00:00.000Z", lostAckOneShot.id);
    } finally {
      db.close();
    }
    const purged = store.purgeExpired("2025-01-01T00:00:00.000Z");
    assert.equal(purged, 1);
    assert.equal(store.getById(lostAckOneShot.id), undefined);
  });
});

test("migration backfills inbox_unread once and preserves manual unread across restarts", () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-inbox-migrate-"));
  const dbPath = join(dir, "events.sqlite");
  try {
    // Seed a v0.2.1-style table without inbox_unread / inbox_version / inbox_at
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE events (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        source TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        severity TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('failed', 'accepted', 'opened')),
        created_at TEXT NOT NULL,
        accepted_at TEXT,
        opened_at TEXT,
        conversation_id TEXT,
        sensitive INTEGER NOT NULL DEFAULT 0,
        tags TEXT NOT NULL DEFAULT '[]',
        click_behavior TEXT NOT NULL DEFAULT 'details',
        attachments TEXT NOT NULL DEFAULT '[]',
        conversation_options TEXT NOT NULL DEFAULT '{}',
        resolved_conversation_target TEXT,
        conversation_prompt TEXT,
        explicit_event_key INTEGER NOT NULL DEFAULT 1,
        UNIQUE (owner_id, idempotency_key)
      );
      INSERT INTO events (id, owner_id, idempotency_key, source, title, body, severity, occurred_at, status, created_at, accepted_at, opened_at)
      VALUES
        ('00000000-0000-4000-8000-000000000001', 'ops', 'k1', 's', 'Accepted', 'b', 'info', '2026-12-01T00:00:00.000Z', 'accepted', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:01.000Z', NULL),
        ('00000000-0000-4000-8000-000000000002', 'ops', 'k2', 's', 'Opened', 'b', 'info', '2026-12-01T00:00:00.000Z', 'opened', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:01.000Z', '2026-12-01T00:05:00.000Z');
    `);
    raw.close();

    const first = new EventStore(dbPath);
    assert.equal(first.getById("00000000-0000-4000-8000-000000000001")?.unread, true);
    assert.equal(first.getById("00000000-0000-4000-8000-000000000002")?.unread, false);

    // Flip both states manually
    first.markAllRead();
    first.markUnread("00000000-0000-4000-8000-000000000002");
    first.close();

    // Restarting must NOT re-run backfill
    const second = new EventStore(dbPath);
    try {
      assert.equal(second.getById("00000000-0000-4000-8000-000000000001")?.unread, false);
      assert.equal(second.getById("00000000-0000-4000-8000-000000000002")?.unread, true);
    } finally {
      second.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("InboxCoordinator delivers initial snapshot, coalesces bursts, and handles aborts cleanly", async () => {
  let counts = { unreadCount: 1, hasCriticalUnread: false };
  const coordinator = new InboxCoordinator(() => counts);

  const received: InboxSnapshot[] = [];
  let releaseFirstPush!: () => void;
  const firstPushBlocked = new Promise<void>((resolve) => {
    releaseFirstPush = resolve;
  });

  const controller = new AbortController();
  const subPromise = coordinator.serveSubscription({
    signal: controller.signal,
    push: async (snap) => {
      received.push(snap);
      if (received.length === 1) await firstPushBlocked;
    },
  });

  // Burst 3 updates while initial push is in flight: subscriber should receive coalesced latest revision.
  counts = { unreadCount: 2, hasCriticalUnread: false };
  coordinator.notifyChanged();
  counts = { unreadCount: 3, hasCriticalUnread: true };
  coordinator.notifyChanged();

  releaseFirstPush();
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(received.length, 2);
  assert.equal(received[0]?.revision, 0);
  assert.equal(received[1]?.revision, 2);
  assert.equal(received[1]?.unreadCount, 3);
  assert.equal(received[1]?.hasCriticalUnread, true);

  controller.abort();
  await subPromise;
  coordinator.close();
});

test("client inbox-state helpers reconcile epochs/revisions, merge pages, and format buckets", () => {
  const s1 = { epoch: "e1", revision: 5, unreadCount: 2, hasCriticalUnread: false };
  assert.equal(reconcileInboxSnapshot(s1, { ...s1, revision: 4 }).changed, false);
  assert.equal(reconcileInboxSnapshot(s1, { ...s1, revision: 6, unreadCount: 3 }).changed, true);
  assert.equal(reconcileInboxSnapshot(s1, { epoch: "e2", revision: 0, unreadCount: 1, hasCriticalUnread: false }).epochChanged, true);

  const merged = mergeInboxPages([{ id: "a" }, { id: "b" }], [{ id: "b" }, { id: "c" }]);
  assert.deepEqual(merged.map((i) => i.id), ["a", "b", "c"]);

  const now = Date.parse("2026-12-19T15:00:00.000Z");
  assert.equal(dayBucketKey("2026-12-19T14:00:00.000Z", now), "today");
  assert.equal(dayBucketKey("2026-12-18T14:00:00.000Z", now), "yesterday");
  assert.equal(dayBucketKey("2026-12-15T14:00:00.000Z", now), "earlier");

  assert.deepEqual(relativeTimeParts("2026-12-19T14:59:30.000Z", now), { kind: "justNow" });
  assert.deepEqual(relativeTimeParts("2026-12-19T14:45:00.000Z", now), { kind: "minutes", count: 15 });
  assert.deepEqual(relativeTimeParts("2026-12-19T12:00:00.000Z", now), { kind: "hours", count: 3 });
  assert.deepEqual(relativeTimeParts("2026-12-17T15:00:00.000Z", now), { kind: "days", count: 2 });
});

test("failed Inbox subscribers detach without interrupting healthy clients", async () => {
  const coordinator = new InboxCoordinator(() => ({ unreadCount: 0, hasCriticalUnread: false }));
  const signal = new AbortController().signal;
  const seen: number[] = [];
  const healthy = coordinator.serveSubscription({ signal, async push(value) { seen.push(value.revision); } });
  let attempts = 0;
  await coordinator.serveSubscription({ signal, async push() {
    attempts++;
    throw new Error("disconnected");
  } });
  coordinator.notifyChanged();
  coordinator.close();
  await healthy;
  await coordinator.serveSubscription({ signal, async push() { attempts++; } });
  assert.equal(attempts, 1);
  assert.deepEqual(seen, [0, 1]);
});

test("legacy unknown click_behavior and severity values normalize safely in listInbox and getById", () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-inbox-legacy-values-"));
  const dbPath = join(dir, "events.sqlite");
  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE events (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        source TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        severity TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('failed', 'accepted', 'opened')),
        created_at TEXT NOT NULL,
        accepted_at TEXT,
        opened_at TEXT,
        conversation_id TEXT,
        sensitive INTEGER NOT NULL DEFAULT 0,
        tags TEXT NOT NULL DEFAULT '[]',
        click_behavior TEXT NOT NULL DEFAULT 'details',
        attachments TEXT NOT NULL DEFAULT '[]',
        conversation_options TEXT NOT NULL DEFAULT '{}',
        resolved_conversation_target TEXT,
        conversation_prompt TEXT,
        explicit_event_key INTEGER NOT NULL DEFAULT 1,
        UNIQUE (owner_id, idempotency_key)
      );
      INSERT INTO events (id, owner_id, idempotency_key, source, title, body, severity, occurred_at, status, created_at, accepted_at, opened_at, click_behavior)
      VALUES (
        '00000000-0000-4000-8000-000000000099',
        'ops',
        'legacy-timeline',
        'monitor',
        'Legacy timeline row',
        'Stored with historical click_behavior.',
        'legacy',
        '2026-12-14T10:51:39.672Z',
        'opened',
        '2026-12-14T10:51:39.672Z',
        '2026-12-14T10:51:39.672Z',
        '2026-12-14T10:52:00.000Z',
        'timeline'
      );
    `);
    raw.close();

    const store = new EventStore(dbPath);
    try {
      const page = store.listInbox({ filter: "all", limit: 10 });
      assert.equal(page.items.length, 1);
      assert.equal(page.items[0]?.clickBehavior, "details");
      assert.equal(page.items[0]?.severity, "info");

      const detail = store.getById("00000000-0000-4000-8000-000000000099");
      assert.equal(detail?.clickBehavior, "details");
      assert.equal(detail?.severity, "info");
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("partial indexes cover severity, unread-source, failed counts, retention, and attachments without temp sorts", () => {
  withStore((store, dbPath) => {
    const db = new DatabaseSync(dbPath);
    try {
      db.function("inbox_lower", (value) => String(value).toLowerCase());
      const explain = (sql: string, ...params: Array<string | number>) =>
        db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((row) => row.detail).join(" ");

      const allSeverity = buildInboxPredicate({ filter: "all", severity: "critical" });
      const planAllSev = explain(
        `SELECT id FROM events WHERE ${allSeverity.conditions.join(" AND ")} ORDER BY events.inbox_at DESC, id DESC LIMIT 31`,
        ...allSeverity.params,
      );
      assert.match(planAllSev, /events_inbox_severity_order/);
      assert.doesNotMatch(planAllSev, /TEMP B-TREE/);

      const unreadSource = buildInboxPredicate({ filter: "unread", source: "monitor" });
      const planUnreadSrc = explain(
        `SELECT id FROM events WHERE ${unreadSource.conditions.join(" AND ")} ORDER BY events.inbox_at DESC, id DESC LIMIT 31`,
        ...unreadSource.params,
      );
      assert.match(planUnreadSrc, /events_inbox_unread_source_order/);
      assert.doesNotMatch(planUnreadSrc, /TEMP B-TREE/);

      const unreadSeverity = buildInboxPredicate({ filter: "unread", severity: "error" });
      const planUnreadSev = explain(
        `SELECT id FROM events WHERE ${unreadSeverity.conditions.join(" AND ")} ORDER BY events.inbox_at DESC, id DESC LIMIT 31`,
        ...unreadSeverity.params,
      );
      assert.match(planUnreadSev, /events_inbox_unread_severity_order/);
      assert.doesNotMatch(planUnreadSev, /TEMP B-TREE/);

      const planFailed = explain("SELECT COUNT(*) FROM events WHERE status = 'failed'");
      assert.match(planFailed, /events_failed_counts/);

      const planAtt = explain("SELECT attachments FROM events WHERE attachments != '[]'");
      assert.match(planAtt, /events_with_attachments/);
    } finally {
      db.close();
    }

    // Unicode folding edge cases (CJK, Kelvin U+212A, Turkish dotted I U+0130, accented Latin)
    const cjk = store.submit(makeEvent("u-cjk", { title: "主库数据库同步告警", body: "replica lag" }));
    const kelvin = store.submit(makeEvent("u-kelvin", { title: "Thermal 300K threshold", body: "sensor" }));
    const turkish = store.submit(makeEvent("u-turkish", { title: "Service APİ gateway", body: "latency" }));
    for (const row of [cjk, kelvin, turkish]) store.markAccepted("ops", row.id);

    assert.deepEqual(store.listInbox({ filter: "all", query: "数据库", limit: 10 }).items.map((i) => i.id), [cjk.id]);
    assert.deepEqual(store.listInbox({ filter: "all", query: "300k", limit: 10 }).items.map((i) => i.id), [kelvin.id]);
    assert.deepEqual(store.listInbox({ filter: "all", query: "300K", limit: 10 }).items.map((i) => i.id), [kelvin.id]);
    assert.deepEqual(store.listInbox({ filter: "all", query: "api", limit: 10 }).items.map((i) => i.id), [turkish.id]);

    // InboxCoordinator caches snapshot reads within the same revision
    let readCalls = 0;
    const coordinator = new InboxCoordinator(() => {
      readCalls += 1;
      return store.inboxCounts();
    });
    const firstSnap = coordinator.snapshot();
    const secondSnap = coordinator.snapshot();
    assert.equal(readCalls, 1);
    assert.equal(firstSnap, secondSnap);
    coordinator.notifyChanged();
    assert.equal(readCalls, 2);
    coordinator.snapshot();
    assert.equal(readCalls, 2);
  });
});

test("InboxCoordinator.markChanged skips eager readCounts when there are no subscribers, and pushes when subscribed", async () => {
  let unreadCount = 1;
  let readCalls = 0;
  const coordinator = new InboxCoordinator(() => {
    readCalls += 1;
    return { unreadCount, hasCriticalUnread: false };
  });

  // Prime snapshot cache at revision 0.
  assert.equal(coordinator.snapshot().revision, 0);
  assert.equal(readCalls, 1);

  // With 0 subscribers, markChanged() bumps revision and invalidates cache without querying counts.
  unreadCount = 2;
  coordinator.markChanged();
  assert.equal(readCalls, 1);

  const after = coordinator.snapshot();
  assert.equal(readCalls, 2);
  assert.equal(after.revision, 1);
  assert.equal(after.unreadCount, 2);

  // With an active subscriber, markChanged() reads counts and pushes the updated snapshot.
  const received: InboxSnapshot[] = [];
  const controller = new AbortController();
  const sub = coordinator.serveSubscription({
    signal: controller.signal,
    push: async (snap) => { received.push(snap); },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(received.length, 1);

  unreadCount = 3;
  coordinator.markChanged();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(readCalls, 3);
  assert.equal(received.length, 2);
  assert.equal(received[1]?.revision, 2);
  assert.equal(received[1]?.unreadCount, 3);

  controller.abort();
  await sub;
  coordinator.close();
});
