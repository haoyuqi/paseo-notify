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
      assert.equal(first.status, 'queued');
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
      assert.equal(store.get('service-a', ownerA.id)?.status, 'queued');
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
      assert.equal(store.getById(pending.id)?.status, 'queued');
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

test('queued state, accepted/opened state, and conversation survive reopening the database', () => {
  withDatabase((path) => {
    let store = new EventStore(path);
    const queued = store.submit(fixture('queued-owner'));
    const persisted = store.submit(fixture('persistent-owner'));
    store.markAccepted('persistent-owner', persisted.id);
    store.associateConversation('persistent-owner', persisted.id, 'conversation-abc');
    store.close();

    store = new EventStore(path);
    try {
      assert.equal(store.get('queued-owner', queued.id)?.status, 'queued');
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

test('trusted lookup, pending listing, and optional metadata defaults are persisted', () => {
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
      assert.deepEqual(store.listPending(), [defaults]);
      assert.deepEqual(store.listPending(0), []);
      assert.throws(() => store.listPending(-1), RangeError);
      assert.throws(() => store.listPending(1.5), RangeError);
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
