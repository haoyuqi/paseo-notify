import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { MAX_TAGS } from './config.ts';
import type { ResolvedConversationTarget } from './conversations.ts';
import type { ConversationOverrides } from './event-input.ts';

export type EventStatus = 'failed' | 'accepted' | 'opened';
export type ClickBehavior = 'details' | 'conversation';

const eventTable = (name: string, ifNotExists = false) => `
  CREATE TABLE ${ifNotExists ? 'IF NOT EXISTS ' : ''}${name} (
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
    click_behavior TEXT NOT NULL DEFAULT 'details'
      CHECK (click_behavior IN ('details', 'conversation')),
    attachments TEXT NOT NULL DEFAULT '[]',
    conversation_options TEXT NOT NULL DEFAULT '{}',
    resolved_conversation_target TEXT,
    conversation_prompt TEXT,
    explicit_event_key INTEGER NOT NULL DEFAULT 1,
    UNIQUE (owner_id, idempotency_key)
  )
`;

const eventColumns = `
  id, owner_id, idempotency_key, source, title, body, severity, occurred_at,
  status, created_at, accepted_at, opened_at, conversation_id, sensitive,
  tags, click_behavior, attachments, conversation_options, resolved_conversation_target,
  conversation_prompt, explicit_event_key
`;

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
  tags?: string[];
  clickBehavior?: ClickBehavior;
  attachments?: AttachmentMetadata[];
  conversationOptions?: ConversationOverrides;
  resolvedConversationTarget?: ResolvedConversationTarget | null;
  conversationPrompt?: string | null;
  explicitEventKey?: boolean;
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
  tags: string[];
  clickBehavior: ClickBehavior;
  attachments: AttachmentMetadata[];
  conversationOptions: ConversationOverrides;
  resolvedConversationTarget: ResolvedConversationTarget | null;
  conversationPrompt: string | null;
  explicitEventKey: boolean;
}

function parseStoredTags(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const tags: string[] = [];
    for (const item of parsed) {
      if (typeof item === 'string' && item.length > 0) {
        tags.push(item);
        if (tags.length >= MAX_TAGS) break;
      }
    }
    return tags;
  } catch {
    return [];
  }
}

/** Durable, caller-scoped storage for submitted events and their lifecycle. */
export class EventStore {
  private readonly database: DatabaseSync;

  constructor(dbPath: string) {
    this.database = new DatabaseSync(dbPath);
    try {
      this.database.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        ${eventTable('events', true)};
        CREATE INDEX IF NOT EXISTS events_owner_id_id ON events (owner_id, id);
      `);
      this.migrateSchema();
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  /** Insert a failed event, or return the original row for this owner's replayed key. */
  submit(input: NewEvent): StoredEvent {
    return this.submitWithStatus(input).event;
  }

  /** Insert a failed event and report whether a new row was created vs an existing row was returned. */
  submitWithStatus(input: NewEvent): { created: boolean; event: StoredEvent } {
    const now = new Date().toISOString();
    const id = randomUUID();
    const result = this.database.prepare(`
      INSERT INTO events (
        id, owner_id, idempotency_key, source, title, body, severity,
        occurred_at, status, created_at, sensitive, tags, click_behavior, attachments,
        conversation_options, resolved_conversation_target, conversation_prompt, explicit_event_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'failed', ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      JSON.stringify(input.tags ?? []),
      input.clickBehavior ?? 'details',
      JSON.stringify(input.attachments ?? []),
      JSON.stringify(input.conversationOptions ?? {}),
      input.resolvedConversationTarget ? JSON.stringify(input.resolvedConversationTarget) : null,
      input.conversationPrompt ?? null,
      input.explicitEventKey === false ? 0 : 1,
    );

    const row = this.database.prepare(
      'SELECT * FROM events WHERE owner_id = ? AND idempotency_key = ?',
    ).get(input.ownerId, input.idempotencyKey);
    if (!row) throw new Error('Failed to persist event');
    return { created: Number(result.changes) === 1, event: this.toEvent(row) };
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

  /** Count retained unaccepted (`failed`) events separately for explicit-key vs one-shot submissions. */
  countFailedEvents(ownerId: string): {
    caller: number;
    global: number;
    oneShotCaller: number;
    oneShotGlobal: number;
  } {
    const row = this.database.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN explicit_event_key = 1 THEN 1 ELSE 0 END), 0) AS global_count,
        COALESCE(SUM(CASE WHEN explicit_event_key = 1 AND owner_id = ? THEN 1 ELSE 0 END), 0) AS caller_count,
        COALESCE(SUM(CASE WHEN explicit_event_key = 0 THEN 1 ELSE 0 END), 0) AS one_shot_global_count,
        COALESCE(SUM(CASE WHEN explicit_event_key = 0 AND owner_id = ? THEN 1 ELSE 0 END), 0) AS one_shot_caller_count
      FROM events
      WHERE status = 'failed'
    `).get(ownerId, ownerId) as {
      global_count: number;
      caller_count: number;
      one_shot_global_count: number;
      one_shot_caller_count: number;
    } | undefined;
    return {
      caller: Number(row?.caller_count ?? 0),
      global: Number(row?.global_count ?? 0),
      oneShotCaller: Number(row?.one_shot_caller_count ?? 0),
      oneShotGlobal: Number(row?.one_shot_global_count ?? 0),
    };
  }

  /** Delete a definitively failed one-shot event (server-generated key) that cannot be retried by the caller. */
  deleteUnacceptedOneShot(ownerId: string, eventId: string): boolean {
    const result = this.database.prepare(`
      DELETE FROM events
      WHERE owner_id = ? AND id = ? AND explicit_event_key = 0
        AND status = 'failed' AND accepted_at IS NULL AND opened_at IS NULL
    `).run(ownerId, eventId);
    return Number(result.changes) === 1;
  }

  /** Delete orphaned unaccepted one-shot events created strictly before the cutoff, excluding in-flight IDs. */
  purgeFailedOneShot(before: string, excludeEventIds?: ReadonlySet<string>): void {
    const cutoff = new Date(before);
    if (!Number.isFinite(cutoff.getTime())) {
      throw new RangeError('before must be a valid date');
    }
    const excluded = excludeEventIds && excludeEventIds.size > 0 ? [...excludeEventIds] : [];
    if (excluded.length === 0) {
      this.database.prepare(`
        DELETE FROM events
        WHERE explicit_event_key = 0 AND status = 'failed'
          AND accepted_at IS NULL AND opened_at IS NULL AND created_at < ?
      `).run(cutoff.toISOString());
      return;
    }
    const placeholders = excluded.map(() => '?').join(', ');
    this.database.prepare(`
      DELETE FROM events
      WHERE explicit_event_key = 0 AND status = 'failed'
        AND accepted_at IS NULL AND opened_at IS NULL AND created_at < ?
        AND id NOT IN (${placeholders})
    `).run(cutoff.toISOString(), ...excluded);
  }

  /**
   * Delete daemon-accepted events accepted strictly before the valid cutoff, plus
   * opened one-shot events without `accepted_at` (e.g. lost ack) opened strictly before the cutoff.
   */
  purgeExpired(before: string, excludeEventIds?: ReadonlySet<string>): void {
    const cutoff = new Date(before);
    if (!Number.isFinite(cutoff.getTime())) {
      throw new RangeError('before must be a valid date');
    }
    const iso = cutoff.toISOString();
    const excluded = excludeEventIds && excludeEventIds.size > 0 ? [...excludeEventIds] : [];
    if (excluded.length === 0) {
      this.database.prepare(`
        DELETE FROM events
        WHERE accepted_at < ?
           OR (explicit_event_key = 0 AND accepted_at IS NULL AND status = 'opened' AND opened_at < ?)
      `).run(iso, iso);
      return;
    }
    const placeholders = excluded.map(() => '?').join(', ');
    this.database.prepare(`
      DELETE FROM events
      WHERE (
        accepted_at < ?
        OR (explicit_event_key = 0 AND accepted_at IS NULL AND status = 'opened' AND opened_at < ?)
      )
        AND id NOT IN (${placeholders})
    `).run(iso, iso, ...excluded);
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

  /** Monotonically upgrade an event to sensitive (false -> true only, never downgrades). */
  upgradeSensitive(ownerId: string, eventId: string): StoredEvent | undefined {
    this.database.prepare(`
      UPDATE events SET sensitive = 1
      WHERE owner_id = ? AND id = ? AND sensitive = 0
    `).run(ownerId, eventId);
    return this.get(ownerId, eventId);
  }

  /** Record daemon acceptance without moving an already opened event backwards. */
  markAccepted(ownerId: string, eventId: string): StoredEvent | undefined {
    const now = new Date().toISOString();
    this.database.prepare(`
      UPDATE events
      SET accepted_at = COALESCE(accepted_at, ?),
          status = CASE WHEN status = 'failed' THEN 'accepted' ELSE status END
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
      tags: parseStoredTags(row.tags),
      clickBehavior: row.click_behavior as ClickBehavior,
      attachments: JSON.parse(row.attachments as string) as AttachmentMetadata[],
      conversationOptions: JSON.parse(row.conversation_options as string) as ConversationOverrides,
      resolvedConversationTarget: row.resolved_conversation_target
        ? (JSON.parse(row.resolved_conversation_target as string) as ResolvedConversationTarget)
        : null,
      conversationPrompt: typeof row.conversation_prompt === 'string' ? row.conversation_prompt : null,
      explicitEventKey: row.explicit_event_key !== 0,
    };
  }

  private ensureColumn(name: string, declaration: string): void {
    const columns = this.database.prepare('PRAGMA table_info(events)').all();
    if (!columns.some((column) => column.name === name)) {
      this.database.exec(`ALTER TABLE events ADD COLUMN ${name} ${declaration}`);
    }
  }

  private migrateSchema(): void {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      this.ensureColumn('sensitive', 'INTEGER NOT NULL DEFAULT 0');
      this.ensureColumn('tags', "TEXT NOT NULL DEFAULT '[]'");
      this.ensureColumn('click_behavior', "TEXT NOT NULL DEFAULT 'details'");
      this.ensureColumn('attachments', "TEXT NOT NULL DEFAULT '[]'");
      this.ensureColumn('conversation_options', "TEXT NOT NULL DEFAULT '{}'");
      this.ensureColumn('resolved_conversation_target', 'TEXT');
      this.ensureColumn('conversation_prompt', 'TEXT');
      this.ensureColumn('explicit_event_key', 'INTEGER NOT NULL DEFAULT 1');

      const row = this.database.prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'events'",
      ).get();
      if (!row || /\bfailed\b/i.test(row.sql as string)) {
        this.database.exec('COMMIT');
        return;
      }

      this.database.exec(`
        ${eventTable('events_migrated')};
        INSERT INTO events_migrated (${eventColumns})
        SELECT
          id, owner_id, idempotency_key, source, title, body, severity, occurred_at,
          CASE
            WHEN status = 'opened' OR opened_at IS NOT NULL THEN 'opened'
            WHEN status = 'accepted' OR accepted_at IS NOT NULL THEN 'accepted'
            ELSE 'failed'
          END,
          created_at, accepted_at, opened_at, conversation_id, sensitive,
          tags, click_behavior, attachments, conversation_options, resolved_conversation_target,
          conversation_prompt, explicit_event_key
        FROM events;
        DROP TABLE events;
        ALTER TABLE events_migrated RENAME TO events;
        CREATE INDEX IF NOT EXISTS events_owner_id_id ON events (owner_id, id);
      `);
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }
}
