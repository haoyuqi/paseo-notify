import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EventStore, type NewEvent } from '../server/event-store.ts';

function fixture(ownerId: string, idempotencyKey = 'run-42'): NewEvent {
  return {
    ownerId,
    idempotencyKey,
    source: 'task-ledger',
    title: 'Backup status',
    body: 'A simulated backup task failed.',
    severity: 'error',
    occurredAt: '2026-12-10T09:00:00.000Z',
  };
}

function withDatabase(run: (path: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), 'paseo-event-store-'));
  try {
    run(join(directory, 'events.sqlite'));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('replay returns the original event and lifecycle state', () => {
  withDatabase((path) => {
    const store = new EventStore(path);
    try {
      const first = store.submit(fixture('service-a'));
      assert.equal(first.status, 'failed');
      const accepted = store.markAccepted('service-a', first.id);
      assert.equal(accepted?.status, 'accepted');

      const replay = store.submit({ ...fixture('service-a'), title: 'Changed retry payload' });
      assert.equal(replay.id, first.id);
      assert.equal(replay.title, first.title);
      assert.equal(replay.status, 'accepted');
    } finally {
      store.close();
    }
  });
});

test('idempotency keys and reads are scoped to the caller', () => {
  withDatabase((path) => {
    const store = new EventStore(path);
    try {
      const ownerA = store.submit(fixture('service-a'));
      const ownerB = store.submit(fixture('service-b'));
      assert.notEqual(ownerA.id, ownerB.id);
      assert.equal(store.getByKey('service-a', ownerA.idempotencyKey)?.id, ownerA.id);
      assert.equal(store.getByKey('service-b', ownerA.idempotencyKey)?.id, ownerB.id);
      assert.equal(store.getByKey('other-service', ownerA.idempotencyKey), undefined);
      assert.equal(store.get('service-b', ownerA.id), undefined);
      assert.equal(store.markAccepted('service-b', ownerA.id), undefined);
      assert.equal(store.markOpened('service-b', ownerA.id), undefined);
      assert.equal(store.associateConversation('service-b', ownerA.id, 'conversation-x'), undefined);
      assert.equal(store.get('service-a', ownerA.id)?.status, 'failed');
    } finally {
      store.close();
    }
  });
});

test('purge removes only accepted events strictly older than cutoff and hashes reflect survivors', () => {
  withDatabase((path) => {
    const store = new EventStore(path);
    const database = new DatabaseSync(path);
    try {
      const withAttachment = (ownerId: string, key: string, sha256: string): NewEvent => ({
        ...fixture(ownerId, key),
        attachments: [{ name: `${key}.txt`, mime: 'text/plain', size: 1, sha256 }],
      });
      const expired = store.submit(withAttachment('owner', 'expired', 'a'.repeat(64)));
      const boundary = store.submit(withAttachment('owner', 'boundary', 'b'.repeat(64)));
      const recent = store.submit(withAttachment('owner', 'recent', 'c'.repeat(64)));
      const pending = store.submit(withAttachment('owner', 'pending', 'd'.repeat(64)));
      store.markAccepted('owner', expired.id);
      store.markAccepted('owner', boundary.id);
      store.markAccepted('owner', recent.id);

      database.prepare('UPDATE events SET created_at = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', expired.id);
      database.prepare('UPDATE events SET created_at = ? WHERE id = ?').run('2010-01-01T00:00:00.000Z', boundary.id);
      database.prepare('UPDATE events SET created_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', recent.id);
      database.prepare('UPDATE events SET created_at = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', pending.id);

      store.purgeExpired('2010-01-01T00:00:00.000Z');
      assert.equal(store.getById(expired.id), undefined);
      assert.ok(store.getById(boundary.id));
      assert.ok(store.getById(recent.id));
      assert.equal(store.getById(pending.id)?.status, 'failed');
      assert.deepEqual(store.attachmentHashes(), new Set(['b'.repeat(64), 'c'.repeat(64), 'd'.repeat(64)]));
      assert.throws(() => store.purgeExpired('not-a-date'), RangeError);
    } finally {
      database.close();
      store.close();
    }
  });
});

test('getByKey returns the persisted replay including attachment metadata', () => {
  withDatabase((path) => {
    const store = new EventStore(path);
    try {
      const original = store.submit({
        ...fixture('owner-a', 'attachment-replay'),
        attachments: [{ name: 'data.bin', mime: 'application/octet-stream', size: 25, sha256: 'e'.repeat(64) }],
      });
      const replay = store.getByKey('owner-a', 'attachment-replay');
      assert.deepEqual(replay, original);
      assert.equal(store.getByKey('owner-b', 'attachment-replay'), undefined);
    } finally {
      store.close();
    }
  });
});

test('failed state, accepted/opened state, and conversation survive reopening the database', () => {
  withDatabase((path) => {
    let store = new EventStore(path);
    const failed = store.submit(fixture('failed-owner'));
    const persisted = store.submit(fixture('persistent-owner'));
    store.markAccepted('persistent-owner', persisted.id);
    store.associateConversation('persistent-owner', persisted.id, 'conversation-abc');
    store.close();

    store = new EventStore(path);
    try {
      assert.equal(store.get('failed-owner', failed.id)?.status, 'failed');
      const afterRestart = store.get('persistent-owner', persisted.id);
      assert.equal(afterRestart?.status, 'accepted');
      assert.equal(afterRestart?.conversationId, 'conversation-abc');
      assert.equal(store.markOpened('persistent-owner', persisted.id)?.status, 'opened');
      assert.equal(store.markAccepted('persistent-owner', persisted.id)?.status, 'opened');
      assert.equal(store.submit(fixture('persistent-owner')).id, persisted.id);
    } finally {
      store.close();
    }

    store = new EventStore(path);
    try {
      const finalState = store.get('persistent-owner', persisted.id);
      assert.equal(finalState?.status, 'opened');
      assert.ok(finalState?.openedAt);
      assert.equal(finalState?.conversationId, 'conversation-abc');
    } finally {
      store.close();
    }
  });
});

test('trusted lookup and optional metadata defaults are persisted', () => {
  withDatabase((path) => {
    const store = new EventStore(path);
    try {
      const defaults = store.submit(fixture('service-a', 'defaults'));
      assert.equal(defaults.sensitive, false);
      assert.equal(defaults.clickBehavior, 'details');
      assert.deepEqual(defaults.attachments, []);
      assert.deepEqual(store.getById(defaults.id), defaults);

      const attachment = {
        name: 'report.pdf',
        mime: 'application/pdf',
        size: 8192,
        sha256: 'a'.repeat(64),
      };
      const configured = store.submit({
        ...fixture('service-b', 'configured'),
        sensitive: true,
        clickBehavior: 'conversation',
        attachments: [attachment],
      });
      assert.equal(configured.sensitive, true);
      assert.equal(configured.clickBehavior, 'conversation');
      assert.deepEqual(configured.attachments, [attachment]);

      store.markAccepted('service-b', configured.id);
      assert.equal(store.getById(defaults.id)?.status, 'failed');
    } finally {
      store.close();
    }
  });
});

test('expanded metadata survives restart and idempotent replay', () => {
  withDatabase((path) => {
    let store = new EventStore(path);
    const metadata = {
      ...fixture('service-a'),
      sensitive: true,
      clickBehavior: 'conversation' as const,
      attachments: [{ name: 'log.txt', mime: 'text/plain', size: 17, sha256: 'b'.repeat(64) }],
    };
    const inserted = store.submit(metadata);
    store.close();

    store = new EventStore(path);
    try {
      const loaded = store.getById(inserted.id);
      assert.deepEqual(loaded, inserted);
      assert.deepEqual(store.submit(metadata), inserted);
    } finally {
      store.close();
    }
  });
});

test('upgrading a database from before per-event options preserves existing notifications', () => {
  withDatabase((path) => {
    const original = new EventStore(path);
    const saved = original.submit({ ...fixture('previous-release'), clickBehavior: 'conversation' });
    original.markAccepted(saved.ownerId, saved.id);
    original.associateConversation(saved.ownerId, saved.id, 'existing-agent');
    original.close();

    const legacy = new DatabaseSync(path);
    try {
      legacy.exec('ALTER TABLE events DROP COLUMN conversation_options');
    } finally {
      legacy.close();
    }

    const upgraded = new EventStore(path);
    try {
      const existing = upgraded.get(saved.ownerId, saved.id);
      assert.equal(existing?.conversationId, 'existing-agent');
      assert.equal(existing?.status, 'accepted');
      assert.equal(existing?.clickBehavior, 'conversation');
      assert.deepEqual(existing?.conversationOptions, {});
      const next = upgraded.submit({
        ...fixture('previous-release', 'next'),
        clickBehavior: 'conversation',
        conversationOptions: { project: 'reports', thinkingOptionId: 'medium' },
      });
      assert.deepEqual(upgraded.getById(next.id)?.conversationOptions, {
        project: 'reports', thinkingOptionId: 'medium',
      });
    } finally {
      upgraded.close();
    }
  });
});

test('legacy queued rows migrate to failed while accepted and opened records survive', () => {
  withDatabase((path) => {
    const legacy = new DatabaseSync(path);
    try {
      legacy.exec(`
        CREATE TABLE events (
          id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          source TEXT NOT NULL,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          severity TEXT NOT NULL,
          occurred_at TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('queued', 'accepted', 'opened')),
          created_at TEXT NOT NULL,
          accepted_at TEXT,
          opened_at TEXT,
          conversation_id TEXT,
          sensitive INTEGER NOT NULL DEFAULT 0,
          click_behavior TEXT NOT NULL DEFAULT 'details'
            CHECK (click_behavior IN ('details', 'conversation')),
          attachments TEXT NOT NULL DEFAULT '[]',
          conversation_options TEXT NOT NULL DEFAULT '{}',
          UNIQUE (owner_id, idempotency_key)
        );
      `);
      const insert = legacy.prepare(`
        INSERT INTO events (
          id, owner_id, idempotency_key, source, title, body, severity, occurred_at,
          status, created_at, accepted_at, opened_at, conversation_id, sensitive,
          click_behavior, attachments, conversation_options
        ) VALUES (?, 'legacy-owner', ?, 'fixture', 'Legacy', 'Original body', 'info',
          '2026-01-01T00:00:00.000Z', ?, '2026-01-01T00:00:00.000Z', ?, ?, ?, 0,
          'details', '[]', '{}')
      `);
      insert.run('00000000-0000-4000-8000-000000000001', 'queued', 'queued',
        null, null, null);
      insert.run('00000000-0000-4000-8000-000000000002', 'accepted', 'accepted',
        '2026-01-02T00:00:00.000Z', null, 'conversation-accepted');
      insert.run('00000000-0000-4000-8000-000000000003', 'opened', 'opened',
        '2026-01-03T00:00:00.000Z', '2026-01-04T00:00:00.000Z', 'conversation-opened');
    } finally {
      legacy.close();
    }

    let store = new EventStore(path);
    try {
      const failed = store.get('legacy-owner', '00000000-0000-4000-8000-000000000001');
      assert.equal(failed?.status, 'failed');
      assert.equal(failed?.createdAt, '2026-01-01T00:00:00.000Z');

      const accepted = store.get('legacy-owner', '00000000-0000-4000-8000-000000000002');
      assert.equal(accepted?.status, 'accepted');
      assert.equal(accepted?.acceptedAt, '2026-01-02T00:00:00.000Z');
      assert.equal(accepted?.conversationId, 'conversation-accepted');

      const opened = store.get('legacy-owner', '00000000-0000-4000-8000-000000000003');
      assert.equal(opened?.status, 'opened');
      assert.equal(opened?.acceptedAt, '2026-01-03T00:00:00.000Z');
      assert.equal(opened?.openedAt, '2026-01-04T00:00:00.000Z');
      assert.equal(opened?.conversationId, 'conversation-opened');
    } finally {
      store.close();
    }

    store = new EventStore(path);
    try {
      assert.equal(store.get('legacy-owner', '00000000-0000-4000-8000-000000000002')?.status, 'accepted');
    } finally {
      store.close();
    }
  });
});
