import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { ConversationOverrides } from './event-input.ts';

export type EventStatus = 'queued' | 'accepted' | 'opened';
export type ClickBehavior = 'details' | 'conversation';

export interface AttachmentMetadata {
  name: string;
  mime: string;
  size: number;
  sha256: string;
}

export interface NewEvent {
  ownerId: string;
  idempotencyKey: string;
  source: string;
  title: string;
  body: string;
  severity: string;
  occurredAt: string;
  sensitive?: boolean;
  clickBehavior?: ClickBehavior;
  attachments?: AttachmentMetadata[];
  conversationOptions?: ConversationOverrides;
}

export interface StoredEvent {
  id: string;
  ownerId: string;
  idempotencyKey: string;
  source: string;
  title: string;
  body: string;
  severity: string;
  occurredAt: string;
  status: EventStatus;
  createdAt: string;
  acceptedAt: string | null;
  openedAt: string | null;
  conversationId: string | null;
  sensitive: boolean;
  clickBehavior: ClickBehavior;
  attachments: AttachmentMetadata[];
  conversationOptions: ConversationOverrides;
}

/** Durable, caller-scoped storage for submitted events and their lifecycle. */
export class EventStore {
  private readonly database: DatabaseSync;

  constructor(dbPath: string) {
    this.database = new DatabaseSync(dbPath);
    this.database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS events (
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
      CREATE INDEX IF NOT EXISTS events_owner_id_id ON events (owner_id, id);
    `);
    this.ensureColumn('sensitive', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('click_behavior', "TEXT NOT NULL DEFAULT 'details'");
    this.ensureColumn('attachments', "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn('conversation_options', "TEXT NOT NULL DEFAULT '{}'");
  }

  /** Insert a queued event, or return the original row for this owner's replayed key. */
  submit(input: NewEvent): StoredEvent {
    const now = new Date().toISOString();
    const id = randomUUID();
    this.database.prepare(`
      INSERT INTO events (
        id, owner_id, idempotency_key, source, title, body, severity,
        occurred_at, status, created_at, sensitive, click_behavior, attachments, conversation_options
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)
      ON CONFLICT (owner_id, idempotency_key) DO NOTHING
    `).run(
      id,
      input.ownerId,
      input.idempotencyKey,
      input.source,
      input.title,
      input.body,
      input.severity,
      input.occurredAt,
      now,
      input.sensitive ? 1 : 0,
      input.clickBehavior ?? 'details',
      JSON.stringify(input.attachments ?? []),
      JSON.stringify(input.conversationOptions ?? {}),
    );

    const row = this.database.prepare(
      'SELECT * FROM events WHERE owner_id = ? AND idempotency_key = ?',
    ).get(input.ownerId, input.idempotencyKey);
    if (!row) throw new Error('Failed to persist event');
    return this.toEvent(row);
  }

  /** Return an event only when it belongs to ownerId. */
  get(ownerId: string, eventId: string): StoredEvent | undefined {
    const row = this.database.prepare(
      'SELECT * FROM events WHERE owner_id = ? AND id = ?',
    ).get(ownerId, eventId);
    return row ? this.toEvent(row) : undefined;
  }

  /** Find a replay by the submitting caller's idempotency key before processing attachments. */
  getByKey(ownerId: string, key: string): StoredEvent | undefined {
    const row = this.database.prepare(
      'SELECT * FROM events WHERE owner_id = ? AND idempotency_key = ?',
    ).get(ownerId, key);
    return row ? this.toEvent(row) : undefined;
  }

  /** Trusted Paseo UI lookup. Callers must authorize access before exposing the result. */
  getById(eventId: string): StoredEvent | undefined {
    const row = this.database.prepare('SELECT * FROM events WHERE id = ?').get(eventId);
    return row ? this.toEvent(row) : undefined;
  }

  /** Return events without daemon acceptance in creation order for delivery recovery. */
  listPending(limit = 100, after?: Pick<StoredEvent, 'createdAt' | 'id'>): StoredEvent[] {
    if (!Number.isInteger(limit) || limit < 0) {
      throw new RangeError('limit must be a non-negative integer');
    }
    const rows = after
      ? this.database.prepare(`
          SELECT * FROM events WHERE accepted_at IS NULL AND (created_at, id) > (?, ?)
          ORDER BY created_at, id LIMIT ?
        `).all(after.createdAt, after.id, limit)
      : this.database.prepare(`
          SELECT * FROM events WHERE accepted_at IS NULL ORDER BY created_at, id LIMIT ?
        `).all(limit);
    return rows.map((row) => this.toEvent(row));
  }

  /** Delete only daemon-accepted events created strictly before the valid cutoff. */
  purgeExpired(before: string): void {
    const cutoff = new Date(before);
    if (!Number.isFinite(cutoff.getTime())) {
      throw new RangeError('before must be a valid date');
    }
    this.database.prepare(`
      DELETE FROM events WHERE accepted_at IS NOT NULL AND created_at < ?
    `).run(cutoff.toISOString());
  }

  /** Content addresses still referenced by retained events, for orphan-file sweeping. */
  attachmentHashes(): Set<string> {
    const hashes = new Set<string>();
    const rows = this.database.prepare('SELECT attachments FROM events').all();
    for (const row of rows) {
      const attachments = JSON.parse(row.attachments as string) as AttachmentMetadata[];
      for (const attachment of attachments) hashes.add(attachment.sha256);
    }
    return hashes;
  }

  /** Record daemon acceptance without moving an already opened event backwards. */
  markAccepted(ownerId: string, eventId: string): StoredEvent | undefined {
    const now = new Date().toISOString();
    this.database.prepare(`
      UPDATE events
      SET accepted_at = COALESCE(accepted_at, ?),
          status = CASE WHEN status = 'queued' THEN 'accepted' ELSE status END
      WHERE owner_id = ? AND id = ?
    `).run(now, ownerId, eventId);
    return this.get(ownerId, eventId);
  }

  /** Record that the owner opened the event. */
  markOpened(ownerId: string, eventId: string): StoredEvent | undefined {
    const now = new Date().toISOString();
    this.database.prepare(`
      UPDATE events
      SET status = 'opened', opened_at = COALESCE(opened_at, ?)
      WHERE owner_id = ? AND id = ?
    `).run(now, ownerId, eventId);
    return this.get(ownerId, eventId);
  }

  /** Persist the conversation selected for an event; repeated association is idempotent. */
  associateConversation(
    ownerId: string,
    eventId: string,
    conversationId: string,
  ): StoredEvent | undefined {
    const row = this.get(ownerId, eventId);
    if (!row) return undefined;
    if (row.conversationId && row.conversationId !== conversationId) {
      throw new Error('Event already has an associated conversation');
    }
    this.database.prepare(`
      UPDATE events SET conversation_id = ?
      WHERE owner_id = ? AND id = ? AND conversation_id IS NULL
    `).run(conversationId, ownerId, eventId);
    return this.get(ownerId, eventId);
  }

  close(): void {
    this.database.close();
  }

  private toEvent(row: Record<string, unknown>): StoredEvent {
    return {
      id: row.id as string,
      ownerId: row.owner_id as string,
      idempotencyKey: row.idempotency_key as string,
      source: row.source as string,
      title: row.title as string,
      body: row.body as string,
      severity: row.severity as string,
      occurredAt: row.occurred_at as string,
      status: row.status as EventStatus,
      createdAt: row.created_at as string,
      acceptedAt: row.accepted_at as string | null,
      openedAt: row.opened_at as string | null,
      conversationId: row.conversation_id as string | null,
      sensitive: row.sensitive === 1,
      clickBehavior: row.click_behavior as ClickBehavior,
      attachments: JSON.parse(row.attachments as string) as AttachmentMetadata[],
      conversationOptions: JSON.parse(row.conversation_options as string) as ConversationOverrides,
    };
  }

  private ensureColumn(name: string, declaration: string): void {
    const columns = this.database.prepare('PRAGMA table_info(events)').all();
    if (!columns.some((column) => column.name === name)) {
      this.database.exec(`ALTER TABLE events ADD COLUMN ${name} ${declaration}`);
    }
  }
}
