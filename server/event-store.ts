import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { MAX_TAGS } from './config.ts';
import type { ResolvedConversationTarget } from './conversations.ts';
import type { ConversationOverrides } from './event-input.ts';

export type EventStatus = 'failed' | 'accepted' | 'opened';
export type ClickBehavior = 'details' | 'conversation';
export type EventSeverity = 'info' | 'warning' | 'error' | 'critical';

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
    silent INTEGER NOT NULL DEFAULT 0,
    tags TEXT NOT NULL DEFAULT '[]',
    click_behavior TEXT NOT NULL DEFAULT 'details'
      CHECK (click_behavior IN ('details', 'conversation')),
    attachments TEXT NOT NULL DEFAULT '[]',
    conversation_options TEXT NOT NULL DEFAULT '{}',
    resolved_conversation_target TEXT,
    conversation_prompt TEXT,
    custom_prompt INTEGER NOT NULL DEFAULT 0,
    explicit_event_key INTEGER NOT NULL DEFAULT 1,
    inbox_unread INTEGER NOT NULL DEFAULT 1 CHECK (inbox_unread IN (0, 1)),
    inbox_version INTEGER NOT NULL DEFAULT 0,
    inbox_at TEXT,
    UNIQUE (owner_id, idempotency_key)
  )
`;

const eventColumns = `
  id, owner_id, idempotency_key, source, title, body, severity, occurred_at,
  status, created_at, accepted_at, opened_at, conversation_id, sensitive, silent,
  tags, click_behavior, attachments, conversation_options, resolved_conversation_target,
  conversation_prompt, custom_prompt, explicit_event_key, inbox_unread, inbox_version, inbox_at
`;

const inboxIndexesSql = `
  DROP INDEX IF EXISTS events_inbox_unread_severity;
  CREATE INDEX IF NOT EXISTS events_inbox_order
    ON events (inbox_at DESC, id DESC)
    WHERE status IN ('accepted', 'opened');
  CREATE INDEX IF NOT EXISTS events_inbox_source_order
    ON events (source, inbox_at DESC, id DESC)
    WHERE status IN ('accepted', 'opened');
  CREATE INDEX IF NOT EXISTS events_inbox_severity_order
    ON events (severity, inbox_at DESC, id DESC)
    WHERE status IN ('accepted', 'opened');
  CREATE INDEX IF NOT EXISTS events_inbox_unread_order
    ON events (inbox_at DESC, id DESC)
    WHERE status IN ('accepted', 'opened') AND inbox_unread = 1;
  CREATE INDEX IF NOT EXISTS events_inbox_unread_source_order
    ON events (source, inbox_at DESC, id DESC)
    WHERE status IN ('accepted', 'opened') AND inbox_unread = 1;
  CREATE INDEX IF NOT EXISTS events_inbox_unread_severity_order
    ON events (severity, inbox_at DESC, id DESC)
    WHERE status IN ('accepted', 'opened') AND inbox_unread = 1;
  CREATE INDEX IF NOT EXISTS events_failed_counts
    ON events (explicit_event_key, owner_id, created_at)
    WHERE status = 'failed';
  CREATE INDEX IF NOT EXISTS events_accepted_at
    ON events (accepted_at)
    WHERE accepted_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS events_oneshot_opened_at
    ON events (opened_at)
    WHERE explicit_event_key = 0 AND accepted_at IS NULL AND status = 'opened';
  CREATE INDEX IF NOT EXISTS events_with_attachments
    ON events (id)
    WHERE attachments != '[]';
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
  silent?: boolean;
  tags?: string[];
  clickBehavior?: ClickBehavior;
  attachments?: AttachmentMetadata[];
  conversationOptions?: ConversationOverrides;
  resolvedConversationTarget?: ResolvedConversationTarget | null;
  conversationPrompt?: string | null;
  customPrompt?: boolean;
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
  silent: boolean;
  tags: string[];
  clickBehavior: ClickBehavior;
  attachments: AttachmentMetadata[];
  conversationOptions: ConversationOverrides;
  resolvedConversationTarget: ResolvedConversationTarget | null;
  conversationPrompt: string | null;
  customPrompt?: boolean;
  explicitEventKey: boolean;
  unread: boolean;
  inboxVersion: number;
  inboxAt: string | null;
}

export interface InboxCursor {
  inboxAt: string;
  id: string;
}

export interface InboxListItem {
  id: string;
  source: string;
  title: string;
  bodyPreview: string;
  severity: EventSeverity;
  occurredAt: string;
  createdAt: string;
  inboxAt: string;
  status: 'accepted' | 'opened';
  unread: boolean;
  inboxVersion: number;
  sensitive: boolean;
  conversationId: string | null;
  clickBehavior: ClickBehavior;
  attachmentCount: number;
}

export interface InboxFilters {
  filter: 'all' | 'unread';
  severity?: EventSeverity;
  source?: string;
  query?: string;
}

const CASED_TARGET_CHAR = /[\p{Lowercase}\u0307]/u;
const NON_ASCII_CASED_TARGET_CHAR = new RegExp(
  '[\\u0080-\\u{10ffff}]',
  'u',
);

function hasNonAsciiCasedTarget(needle: string): boolean {
  if (!NON_ASCII_CASED_TARGET_CHAR.test(needle)) return false;
  for (const ch of needle) {
    if (ch.charCodeAt(0) >= 0x80 && CASED_TARGET_CHAR.test(ch)) {
      return true;
    }
  }
  return false;
}

/** Shared by list and read actions. Pagination deliberately stays outside this predicate. */
export function buildInboxPredicate(filters: InboxFilters) {
  const conditions = ["status IN ('accepted', 'opened')"];
  const params: Array<string | number> = [];
  if (filters.filter === 'unread') conditions.push('inbox_unread = 1');
  if (filters.severity !== undefined) {
    conditions.push('severity = ?');
    params.push(filters.severity);
  }
  if (filters.source !== undefined) {
    conditions.push('source = ?');
    params.push(filters.source);
  }
  if (filters.query !== undefined) {
    const needle = filters.query.toLowerCase();
    if (needle.length > 0) {
      const pattern = '%' + needle.replace(/[!%_]/g, '!$&') + '%';
      if (!hasNonAsciiCasedTarget(needle)) {
        // ASCII & caseless scripts (e.g. CJK, digits, symbols): SQLite LIKE folds ASCII A-Z/a-z
        // and matches UTF-8 literals in a single zero-allocation C pass.
        // Only U+212A ('K' -> 'k') and U+0130 ('İ' -> 'i\u0307') in all of Unicode fold from non-ASCII into ASCII.
        if (!needle.includes('k') && !needle.endsWith('i')) {
          conditions.push("(title LIKE ? ESCAPE '!' OR body LIKE ? ESCAPE '!')");
          params.push(pattern, pattern);
        } else {
          conditions.push(
            "(title LIKE ? ESCAPE '!' OR body LIKE ? ESCAPE '!'"
            + " OR ((instr(title, 'K') > 0 OR instr(title, 'İ') > 0) AND inbox_lower(title) LIKE ? ESCAPE '!')"
            + " OR ((instr(body, 'K') > 0 OR instr(body, 'İ') > 0) AND inbox_lower(body) LIKE ? ESCAPE '!'))",
          );
          params.push(pattern, pattern, pattern, pattern);
        }
      } else {
        // Non-ASCII bicameral query (e.g. accented Latin, Cyrillic, Greek): skip pure-ASCII columns in C.
        conditions.push(
          "((octet_length(title) != length(title) AND inbox_lower(title) LIKE ? ESCAPE '!')"
          + " OR (octet_length(body) != length(body) AND inbox_lower(body) LIKE ? ESCAPE '!'))",
        );
        params.push(pattern, pattern);
      }
    }
  }
  return { conditions, params };
}

export interface InboxListQuery extends InboxFilters {
  includeSources?: boolean;
  limit: number;
  cursor?: InboxCursor;
}

export interface InboxCounts {
  unreadCount: number;
  hasCriticalUnread: boolean;
}

function normalizeClickBehavior(raw: unknown): ClickBehavior {
  return raw === 'conversation' ? 'conversation' : 'details';
}

function normalizeSeverity(raw: unknown): EventSeverity {
  return raw === 'critical' || raw === 'error' || raw === 'warning' || raw === 'info'
    ? raw
    : 'info';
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

type PreparedStatement = ReturnType<DatabaseSync['prepare']>;
const MAX_CACHED_DYNAMIC_STATEMENTS = 64;

/** Durable, caller-scoped storage for submitted events and their lifecycle. */
export class EventStore {
  private readonly database: DatabaseSync;
  private readonly dynamicStatements = new Map<string, PreparedStatement>();
  private readonly insertEventStmt!: PreparedStatement;
  private readonly getByOwnerAndIdStmt!: PreparedStatement;
  private readonly getByOwnerAndKeyStmt!: PreparedStatement;
  private readonly getByIdStmt!: PreparedStatement;
  private readonly getAttachmentsByIdStmt!: PreparedStatement;
  private readonly distinctSourcesStmt!: PreparedStatement;
  private readonly inboxCountsStmt!: PreparedStatement;
  private readonly setUnreadStmt!: PreparedStatement;
  private readonly countFailedEventsStmt!: PreparedStatement;
  private readonly deleteUnacceptedOneShotStmt!: PreparedStatement;
  private readonly purgeFailedOneShotStmt!: PreparedStatement;
  private readonly purgeExpiredStmt!: PreparedStatement;
  private readonly attachmentHashesStmt!: PreparedStatement;
  private readonly upgradeSensitiveStmt!: PreparedStatement;
  private readonly markAcceptedStmt!: PreparedStatement;
  private readonly markOpenedVersionedStmt!: PreparedStatement;
  private readonly markOpenedInitialStmt!: PreparedStatement;
  private readonly associateConversationStmt!: PreparedStatement;

  constructor(dbPath: string) {
    this.database = new DatabaseSync(dbPath);
    try {
      // SQLite's built-in lower() only handles ASCII.
      this.database.function('inbox_lower', { deterministic: true }, (value) => String(value).toLowerCase());
      this.database.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        ${eventTable('events', true)};
        CREATE INDEX IF NOT EXISTS events_owner_id_id ON events (owner_id, id);
      `);
      this.migrateSchema();

      this.insertEventStmt = this.database.prepare(`
        INSERT INTO events (
          id, owner_id, idempotency_key, source, title, body, severity,
          occurred_at, status, created_at, sensitive, silent, tags, click_behavior, attachments,
          conversation_options, resolved_conversation_target, conversation_prompt, custom_prompt, explicit_event_key
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'failed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (owner_id, idempotency_key) DO NOTHING
        RETURNING *
      `);
      this.getByOwnerAndIdStmt = this.database.prepare(
        'SELECT * FROM events WHERE owner_id = ? AND id = ?',
      );
      this.getByOwnerAndKeyStmt = this.database.prepare(
        'SELECT * FROM events WHERE owner_id = ? AND idempotency_key = ?',
      );
      this.getByIdStmt = this.database.prepare('SELECT * FROM events WHERE id = ?');
      this.getAttachmentsByIdStmt = this.database.prepare(
        'SELECT attachments FROM events WHERE id = ?',
      );
      this.distinctSourcesStmt = this.database.prepare(`
        WITH RECURSIVE distinct_sources(source) AS (
          SELECT MIN(source) FROM events WHERE status IN ('accepted', 'opened')
          UNION ALL
          SELECT (
            SELECT MIN(source) FROM events
            WHERE status IN ('accepted', 'opened') AND source > distinct_sources.source
          )
          FROM distinct_sources
          WHERE source IS NOT NULL
        )
        SELECT source FROM distinct_sources WHERE source IS NOT NULL
      `);
      this.inboxCountsStmt = this.database.prepare(`
        SELECT
          (SELECT COUNT(*) FROM events WHERE status IN ('accepted', 'opened') AND inbox_unread = 1) AS unread_count,
          EXISTS (
            SELECT 1 FROM events
            WHERE status IN ('accepted', 'opened') AND inbox_unread = 1 AND severity = 'critical'
          ) AS has_critical
      `);
      this.setUnreadStmt = this.database.prepare(`
        UPDATE events
        SET inbox_unread = ?, inbox_version = inbox_version + 1
        WHERE id = ? AND status IN ('accepted', 'opened') AND inbox_version = ?
      `);
      this.countFailedEventsStmt = this.database.prepare(`
        SELECT
          COALESCE(SUM(CASE WHEN explicit_event_key = 1 THEN 1 ELSE 0 END), 0) AS global_count,
          COALESCE(SUM(CASE WHEN explicit_event_key = 1 AND owner_id = ? THEN 1 ELSE 0 END), 0) AS caller_count,
          COALESCE(SUM(CASE WHEN explicit_event_key = 0 THEN 1 ELSE 0 END), 0) AS one_shot_global_count,
          COALESCE(SUM(CASE WHEN explicit_event_key = 0 AND owner_id = ? THEN 1 ELSE 0 END), 0) AS one_shot_caller_count
        FROM events
        WHERE status = 'failed'
      `);
      this.deleteUnacceptedOneShotStmt = this.database.prepare(`
        DELETE FROM events
        WHERE owner_id = ? AND id = ? AND explicit_event_key = 0
          AND status = 'failed' AND accepted_at IS NULL AND opened_at IS NULL
      `);
      this.purgeFailedOneShotStmt = this.database.prepare(`
        DELETE FROM events
        WHERE explicit_event_key = 0 AND status = 'failed'
          AND accepted_at IS NULL AND opened_at IS NULL AND created_at < ?
      `);
      this.purgeExpiredStmt = this.database.prepare(`
        DELETE FROM events
        WHERE accepted_at < ?
           OR (explicit_event_key = 0 AND accepted_at IS NULL AND status = 'opened' AND opened_at < ?)
      `);
      this.attachmentHashesStmt = this.database.prepare(
        "SELECT attachments FROM events WHERE attachments != '[]'",
      );
      this.upgradeSensitiveStmt = this.database.prepare(`
        UPDATE events SET sensitive = 1
        WHERE owner_id = ? AND id = ?
        RETURNING *
      `);
      this.markAcceptedStmt = this.database.prepare(`
        UPDATE events
        SET accepted_at = COALESCE(accepted_at, ?),
            inbox_at = COALESCE(inbox_at, ?),
            status = CASE WHEN status = 'failed' THEN 'accepted' ELSE status END
        WHERE owner_id = ? AND id = ?
        RETURNING *
      `);
      this.markOpenedVersionedStmt = this.database.prepare(`
        UPDATE events
        SET status = 'opened',
            opened_at = COALESCE(opened_at, ?),
            inbox_at = COALESCE(inbox_at, ?),
            inbox_unread = CASE WHEN inbox_version = ? THEN 0 ELSE inbox_unread END
        WHERE owner_id = ? AND id = ?
        RETURNING *
      `);
      this.markOpenedInitialStmt = this.database.prepare(`
        UPDATE events
        SET status = 'opened',
            opened_at = COALESCE(opened_at, ?),
            inbox_at = COALESCE(inbox_at, ?),
            inbox_unread = CASE WHEN inbox_version = 0 THEN 0 ELSE inbox_unread END
        WHERE owner_id = ? AND id = ?
        RETURNING *
      `);
      this.associateConversationStmt = this.database.prepare(`
        UPDATE events SET conversation_id = ?
        WHERE owner_id = ? AND id = ? AND conversation_id IS NULL
      `);
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  private statement(sql: string): PreparedStatement {
    let cached = this.dynamicStatements.get(sql);
    if (cached) return cached;
    cached = this.database.prepare(sql);
    if (this.dynamicStatements.size < MAX_CACHED_DYNAMIC_STATEMENTS) {
      this.dynamicStatements.set(sql, cached);
    }
    return cached;
  }

  /** Insert a failed event, or return the original row for this owner's replayed key. */
  submit(input: NewEvent): StoredEvent {
    return this.submitWithStatus(input).event;
  }

  /** Insert a failed event and report whether a new row was created vs an existing row was returned. */
  submitWithStatus(input: NewEvent): { created: boolean; event: StoredEvent } {
    const now = new Date().toISOString();
    const id = randomUUID();
    const inserted = this.insertEventStmt.get(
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
      input.silent ? 1 : 0,
      JSON.stringify(input.tags ?? []),
      input.clickBehavior ?? 'details',
      JSON.stringify(input.attachments ?? []),
      JSON.stringify(input.conversationOptions ?? {}),
      input.resolvedConversationTarget ? JSON.stringify(input.resolvedConversationTarget) : null,
      input.conversationPrompt ?? null,
      input.customPrompt ? 1 : 0,
      input.explicitEventKey === false ? 0 : 1,
    ) as Record<string, unknown> | undefined;

    if (inserted) {
      return { created: true, event: this.toEvent(inserted) };
    }
    const existing = this.getByOwnerAndKeyStmt.get(input.ownerId, input.idempotencyKey) as Record<string, unknown> | undefined;
    if (!existing) throw new Error('Failed to persist event');
    return { created: false, event: this.toEvent(existing) };
  }

  /** Return an event only when it belongs to ownerId. */
  get(ownerId: string, eventId: string): StoredEvent | undefined {
    const row = this.getByOwnerAndIdStmt.get(ownerId, eventId) as Record<string, unknown> | undefined;
    return row ? this.toEvent(row) : undefined;
  }

  /** Find a replay by the submitting caller's idempotency key before processing attachments. */
  getByKey(ownerId: string, key: string): StoredEvent | undefined {
    const row = this.getByOwnerAndKeyStmt.get(ownerId, key) as Record<string, unknown> | undefined;
    return row ? this.toEvent(row) : undefined;
  }

  /** Trusted Paseo UI lookup. Callers must authorize access before exposing the result. */
  getById(eventId: string): StoredEvent | undefined {
    const row = this.getByIdStmt.get(eventId) as Record<string, unknown> | undefined;
    return row ? this.toEvent(row) : undefined;
  }

  /** Lightweight attachment metadata lookup for chunk streaming without loading event bodies. */
  getAttachmentsById(eventId: string): AttachmentMetadata[] | undefined {
    const row = this.getAttachmentsByIdStmt.get(eventId) as { attachments: string } | undefined;
    if (!row) return undefined;
    return row.attachments === '[]' ? [] : (JSON.parse(row.attachments) as AttachmentMetadata[]);
  }

  /** List visible Inbox events (`accepted` and `opened`) in reverse `inbox_at` order with keyset pagination. */
  listInbox(query: InboxListQuery): { items: InboxListItem[]; nextCursor: InboxCursor | null; sources?: string[] } {
    const limit = Math.max(1, Math.min(100, Math.trunc(query.limit)));
    const { conditions, params } = buildInboxPredicate(query);
    if (query.cursor) {
      conditions.push('(inbox_at, id) < (?, ?)');
      params.push(query.cursor.inboxAt, query.cursor.id);
    }
    params.push(limit + 1);

    const rows = this.statement(`
      SELECT
        id,
        source,
        title,
        CASE WHEN sensitive = 0 THEN substr(body, 1, 160) ELSE '' END AS body_preview,
        severity,
        occurred_at,
        created_at,
        COALESCE(inbox_at, accepted_at, opened_at, created_at) AS inbox_at,
        status,
        inbox_unread,
        inbox_version,
        sensitive,
        conversation_id,
        click_behavior,
        CASE
          WHEN attachments = '[]' THEN 0
          WHEN json_valid(attachments) THEN json_array_length(attachments)
          ELSE 0
        END AS attachment_count
      FROM events
      WHERE ${conditions.join(' AND ')}
      ORDER BY events.inbox_at DESC, id DESC
      LIMIT ?
    `).all(...params) as Array<Record<string, unknown>>;

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const items: InboxListItem[] = pageRows.map((row) => ({
      id: row.id as string,
      source: row.source as string,
      title: row.title as string,
      bodyPreview: (row.body_preview as string) ?? '',
      severity: normalizeSeverity(row.severity),
      occurredAt: row.occurred_at as string,
      createdAt: row.created_at as string,
      inboxAt: row.inbox_at as string,
      status: row.status as 'accepted' | 'opened',
      unread: row.inbox_unread === 1,
      inboxVersion: Number(row.inbox_version),
      sensitive: row.sensitive === 1,
      conversationId: (row.conversation_id as string | null) ?? null,
      clickBehavior: normalizeClickBehavior(row.click_behavior),
      attachmentCount: Number(row.attachment_count ?? 0),
    }));

    const last = items.at(-1);
    // Keep choices independent of active filters, and old clients' strict output unchanged.
    const sources = query.includeSources
      ? (this.distinctSourcesStmt.all() as Array<{ source: string }>).map((row) => row.source)
      : undefined;
    return {
      ...(sources && { sources }),
      items,
      nextCursor: hasMore && last ? { inboxAt: last.inboxAt, id: last.id } : null,
    };
  }

  /** Global unread count and critical-unread flag across all visible Inbox events. */
  inboxCounts(): InboxCounts {
    const row = this.inboxCountsStmt.get() as { unread_count: number; has_critical: number } | undefined;
    return {
      unreadCount: Number(row?.unread_count ?? 0),
      hasCriticalUnread: Number(row?.has_critical ?? 0) > 0,
    };
  }

  /** Mark all currently unread visible Inbox events as read without fabricating `opened_at`. */
  markAllRead(scope: Omit<InboxFilters, 'filter'> = {}): number {
    const { conditions, params } = buildInboxPredicate({ ...scope, filter: 'unread' });
    const result = this.statement(`
      UPDATE events
      SET inbox_unread = 0, inbox_version = inbox_version + 1
      WHERE ${conditions.join(' AND ')}
    `).run(...params);
    return Number(result.changes);
  }

  /** A delayed row action must not supersede a newer explicit read decision. */
  setUnread(eventId: string, unread: boolean, expectedInboxVersion: number): boolean {
    const result = this.setUnreadStmt.run(unread ? 1 : 0, eventId, expectedInboxVersion);
    return Number(result.changes) > 0;
  }

  /** Compatibility for the explicit detail action, including already-unread events. */
  markUnread(eventId: string): StoredEvent | undefined {
    const event = this.getById(eventId);
    if (!event || !this.setUnread(eventId, true, event.inboxVersion)) return undefined;
    return { ...event, unread: true, inboxVersion: event.inboxVersion + 1 };
  }

  /** Count retained unaccepted (`failed`) events separately for explicit-key vs one-shot submissions. */
  countFailedEvents(ownerId: string): {
    caller: number;
    global: number;
    oneShotCaller: number;
    oneShotGlobal: number;
  } {
    const row = this.countFailedEventsStmt.get(ownerId, ownerId) as {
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
    const result = this.deleteUnacceptedOneShotStmt.run(ownerId, eventId);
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
      this.purgeFailedOneShotStmt.run(cutoff.toISOString());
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
   * Returns the number of deleted visible rows.
   */
  purgeExpired(before: string, excludeEventIds?: ReadonlySet<string>): number {
    const cutoff = new Date(before);
    if (!Number.isFinite(cutoff.getTime())) {
      throw new RangeError('before must be a valid date');
    }
    const iso = cutoff.toISOString();
    const excluded = excludeEventIds && excludeEventIds.size > 0 ? [...excludeEventIds] : [];
    if (excluded.length === 0) {
      const result = this.purgeExpiredStmt.run(iso, iso);
      return Number(result.changes);
    }
    const placeholders = excluded.map(() => '?').join(', ');
    const result = this.database.prepare(`
      DELETE FROM events
      WHERE (
        accepted_at < ?
        OR (explicit_event_key = 0 AND accepted_at IS NULL AND status = 'opened' AND opened_at < ?)
      )
        AND id NOT IN (${placeholders})
    `).run(iso, iso, ...excluded);
    return Number(result.changes);
  }

  /** Content addresses still referenced by retained events, for orphan-file sweeping. */
  attachmentHashes(): Set<string> {
    const hashes = new Set<string>();
    const rows = this.attachmentHashesStmt.all() as Array<{ attachments: string }>;
    for (const row of rows) {
      const attachments = JSON.parse(row.attachments) as AttachmentMetadata[];
      for (const attachment of attachments) hashes.add(attachment.sha256);
    }
    return hashes;
  }

  /** Monotonically upgrade an event to sensitive (false -> true only, never downgrades). */
  upgradeSensitive(ownerId: string, eventId: string): StoredEvent | undefined {
    const row = this.upgradeSensitiveStmt.get(ownerId, eventId) as Record<string, unknown> | undefined;
    return row ? this.toEvent(row) : undefined;
  }

  /** Record daemon acceptance without moving an already opened event backwards or undoing read state. */
  markAccepted(ownerId: string, eventId: string): StoredEvent | undefined {
    const now = new Date().toISOString();
    const row = this.markAcceptedStmt.get(now, now, ownerId, eventId) as Record<string, unknown> | undefined;
    return row ? this.toEvent(row) : undefined;
  }

  /**
   * Record that the owner opened the event.
   * When `expectedInboxVersion` is provided, only clears `inbox_unread` if `inbox_version` still matches
   * so delayed automatic reads never overwrite a newer manual mark-unread.
   */
  markOpened(ownerId: string, eventId: string, expectedInboxVersion?: number): StoredEvent | undefined {
    const now = new Date().toISOString();
    const row = (expectedInboxVersion !== undefined
      ? this.markOpenedVersionedStmt.get(now, now, expectedInboxVersion, ownerId, eventId)
      : this.markOpenedInitialStmt.get(now, now, ownerId, eventId)) as Record<string, unknown> | undefined;
    return row ? this.toEvent(row) : undefined;
  }

  /** Persist the conversation selected for an event; repeated association is idempotent. */
  associateConversation(
    ownerId: string,
    eventId: string,
    conversationId: string,
  ): StoredEvent | undefined {
    const row = this.get(ownerId, eventId);
    if (!row) return undefined;
    if (row.conversationId) {
      if (row.conversationId !== conversationId) {
        throw new Error('Event already has an associated conversation');
      }
      return row;
    }
    this.associateConversationStmt.run(conversationId, ownerId, eventId);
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
      severity: normalizeSeverity(row.severity),
      occurredAt: row.occurred_at as string,
      status: row.status as EventStatus,
      createdAt: row.created_at as string,
      acceptedAt: row.accepted_at as string | null,
      openedAt: row.opened_at as string | null,
      conversationId: row.conversation_id as string | null,
      sensitive: row.sensitive === 1,
      silent: row.silent === 1,
      tags: row.tags === '[]' ? [] : parseStoredTags(row.tags),
      clickBehavior: normalizeClickBehavior(row.click_behavior),
      attachments: row.attachments === '[]' ? [] : (JSON.parse(row.attachments as string) as AttachmentMetadata[]),
      conversationOptions: row.conversation_options === '{}'
        ? {}
        : (JSON.parse(row.conversation_options as string) as ConversationOverrides),
      resolvedConversationTarget: row.resolved_conversation_target
        ? (JSON.parse(row.resolved_conversation_target as string) as ResolvedConversationTarget)
        : null,
      customPrompt: row.custom_prompt === 1,
      conversationPrompt: typeof row.conversation_prompt === 'string' ? row.conversation_prompt : null,
      explicitEventKey: row.explicit_event_key !== 0,
      unread: row.inbox_unread !== 0,
      inboxVersion: Number(row.inbox_version ?? 0),
      inboxAt: typeof row.inbox_at === 'string' ? row.inbox_at : null,
    };
  }

  private hasColumn(name: string): boolean {
    const columns = this.database.prepare('PRAGMA table_info(events)').all();
    return columns.some((column) => column.name === name);
  }

  private ensureColumn(name: string, declaration: string): boolean {
    if (this.hasColumn(name)) return false;
    this.database.exec(`ALTER TABLE events ADD COLUMN ${name} ${declaration}`);
    return true;
  }

  private migrateSchema(): void {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      this.ensureColumn('sensitive', 'INTEGER NOT NULL DEFAULT 0');
      this.ensureColumn('silent', 'INTEGER NOT NULL DEFAULT 0');
      this.ensureColumn('tags', "TEXT NOT NULL DEFAULT '[]'");
      this.ensureColumn('click_behavior', "TEXT NOT NULL DEFAULT 'details'");
      this.ensureColumn('attachments', "TEXT NOT NULL DEFAULT '[]'");
      this.ensureColumn('conversation_options', "TEXT NOT NULL DEFAULT '{}'");
      this.ensureColumn('resolved_conversation_target', 'TEXT');
      this.ensureColumn('conversation_prompt', 'TEXT');
      this.ensureColumn('custom_prompt', 'INTEGER NOT NULL DEFAULT 0');
      this.ensureColumn('explicit_event_key', 'INTEGER NOT NULL DEFAULT 1');

      const row = this.database.prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'events'",
      ).get();

      if (row && !/\bfailed\b/i.test(row.sql as string)) {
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
            created_at, accepted_at, opened_at, conversation_id, sensitive, silent,
            tags, click_behavior, attachments, conversation_options, resolved_conversation_target,
            conversation_prompt, custom_prompt, explicit_event_key,
            CASE
              WHEN status = 'opened' OR opened_at IS NOT NULL THEN 0
              ELSE 1
            END,
            0,
            CASE
              WHEN status IN ('accepted', 'opened') OR accepted_at IS NOT NULL OR opened_at IS NOT NULL
                THEN COALESCE(accepted_at, opened_at, created_at)
              ELSE NULL
            END
          FROM events;
          DROP TABLE events;
          ALTER TABLE events_migrated RENAME TO events;
          CREATE INDEX IF NOT EXISTS events_owner_id_id ON events (owner_id, id);
        `);
      } else {
        const addedUnread = this.ensureColumn('inbox_unread', 'INTEGER NOT NULL DEFAULT 1 CHECK (inbox_unread IN (0, 1))');
        this.ensureColumn('inbox_version', 'INTEGER NOT NULL DEFAULT 0');
        const addedInboxAt = this.ensureColumn('inbox_at', 'TEXT');

        if (addedUnread) {
          this.database.exec(`
            UPDATE events
            SET inbox_unread = CASE WHEN status = 'opened' THEN 0 ELSE 1 END
          `);
        }
        if (addedUnread || addedInboxAt) {
          this.database.exec(`
            UPDATE events
            SET inbox_at = COALESCE(accepted_at, opened_at, created_at)
            WHERE status IN ('accepted', 'opened') AND inbox_at IS NULL
          `);
        }
      }

      this.database.exec(inboxIndexesSql);
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }
}
