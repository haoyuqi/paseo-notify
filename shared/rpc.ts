import { attachmentMimes } from "./attachments.ts";
import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

const eventId = z.string().uuid();
const severitySchema = z.enum(["info", "warning", "error", "critical"]);
const clickBehaviorSchema = z.enum(["details", "conversation"]);
const attachmentSchema = z.strictObject({
  name: z.string(),
  mime: z.enum(attachmentMimes),
  size: z.number().int().nonnegative(),
});

export const inboxSnapshotSchema = z.strictObject({
  epoch: z.string().min(1),
  revision: z.number().int().nonnegative(),
  unreadCount: z.number().int().nonnegative(),
  hasCriticalUnread: z.boolean(),
});

export const inboxCursorSchema = z.strictObject({
  inboxAt: z.string().min(1),
  id: eventId,
});

export const inboxItemSchema = z.strictObject({
  id: eventId,
  source: z.string(),
  title: z.string(),
  bodyPreview: z.string(),
  severity: severitySchema,
  occurredAt: z.string(),
  createdAt: z.string(),
  inboxAt: z.string(),
  status: z.enum(["accepted", "opened"]),
  unread: z.boolean(),
  inboxVersion: z.number().int().nonnegative(),
  sensitive: z.boolean(),
  conversationId: z.string().nullable(),
  clickBehavior: clickBehaviorSchema,
  attachmentCount: z.number().int().nonnegative(),
}).transform((item) => item.sensitive ? { ...item, bodyPreview: "" } : item);

const eventDetailShape = {
  id: eventId,
  source: z.string(),
  title: z.string(),
  body: z.string(),
  severity: severitySchema,
  occurredAt: z.string(),
  createdAt: z.string(),
  status: z.enum(["failed", "accepted", "opened"]),
  conversationId: z.string().nullable(),
  clickBehavior: clickBehaviorSchema,
  sensitive: z.boolean(),
  tags: z.array(z.string()),
  attachments: z.array(attachmentSchema),
};

export const notificationOpenedRpc = defineRpc({
  name: "event.opened",
  input: z.strictObject({ eventId }),
  output: z.strictObject({ opened: z.boolean() }),
});

export const notificationOpenedV2Rpc = defineRpc({
  name: "event.opened-v2",
  input: z.strictObject({
    eventId,
    expectedInboxVersion: z.number().int().nonnegative().optional(),
  }),
  output: z.strictObject({
    opened: z.boolean(),
    unread: z.boolean().optional(),
    inboxVersion: z.number().int().nonnegative().optional(),
  }),
});

export const eventDetailRpc = defineRpc({
  name: "event.detail",
  input: z.strictObject({ eventId }),
  output: z.strictObject(eventDetailShape),
});

export const eventDetailV2Rpc = defineRpc({
  name: "event.detail-v2",
  input: z.strictObject({ eventId }),
  output: z.discriminatedUnion("ok", [
    z.strictObject({
      ok: z.literal(true),
      event: z.strictObject({
        ...eventDetailShape,
        unread: z.boolean(),
        inboxVersion: z.number().int().nonnegative(),
      }),
    }),
    z.strictObject({
      ok: z.literal(false),
      reason: z.literal("not_found"),
    }),
  ]),
});

export const MAX_INBOX_QUERY = 128;

export const inboxFilterShape = {
  filter: z.enum(["all", "unread"]).default("all"),
  severity: severitySchema.optional(),
  source: z.string().min(1).max(128).regex(/^[^\u0000-\u001f\u007f]+$/u)
    .refine((value) => value === value.trim()).optional(),
  query: z.string().max(MAX_INBOX_QUERY).regex(/^[^\u0000-\u001f\u007f]+$/u).trim().min(1).optional(),
};

export const eventListRpc = defineRpc({
  name: "event.list",
  input: z.strictObject({
    ...inboxFilterShape,
    includeSources: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).default(30),
    cursor: inboxCursorSchema.optional(),
  }),
  output: z.strictObject({
    items: z.array(inboxItemSchema),
    sources: z.array(z.string()).optional(),
    nextCursor: inboxCursorSchema.nullable(),
    summary: inboxSnapshotSchema,
  }),
});

export const inboxSummaryRpc = defineRpc({
  name: "event.inbox-summary",
  input: z.strictObject({}),
  output: inboxSnapshotSchema,
});

export const inboxUpdatesSubscription = defineSubscription({
  name: "event.inbox-updates",
  input: z.strictObject({}),
  event: inboxSnapshotSchema,
});

export const markAllReadRpc = defineRpc({
  name: "event.mark-all-read",
  input: z.strictObject({}),
  output: z.strictObject({
    markedCount: z.number().int().nonnegative(),
    summary: inboxSnapshotSchema,
  }),
});

// Separate from the legacy global mutation so older daemons cannot discard the scope.
export const markMatchesReadRpc = defineRpc({
  name: "event.mark-matches-read",
  input: z.strictObject({
    scope: z.strictObject(inboxFilterShape).pick({ severity: true, source: true, query: true }),
    expected: inboxSnapshotSchema.pick({ epoch: true, revision: true }),
  }),
  output: z.strictObject({
    stale: z.boolean(),
    markedCount: z.number().int().nonnegative(),
    summary: inboxSnapshotSchema,
  }),
});

export const setUnreadRpc = defineRpc({
  name: "event.set-unread",
  input: z.strictObject({
    eventId,
    unread: z.boolean(),
    expectedInboxVersion: z.number().int().nonnegative(),
  }),
  output: z.strictObject({
    updated: z.boolean(),
    summary: inboxSnapshotSchema,
  }),
});

export const markUnreadRpc = defineRpc({
  name: "event.mark-unread",
  input: z.strictObject({ eventId }),
  output: z.discriminatedUnion("ok", [
    z.strictObject({
      ok: z.literal(true),
      unread: z.literal(true),
      inboxVersion: z.number().int().nonnegative(),
      summary: inboxSnapshotSchema,
    }),
    z.strictObject({
      ok: z.literal(false),
      reason: z.literal("not_found"),
    }),
  ]),
});

const CONVERSATION_LOCALE_PATTERN = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|\d{3}))?$/;

export const conversationLocaleSchema = z.string().max(35).regex(CONVERSATION_LOCALE_PATTERN);

export function normalizeConversationLocale(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 35) return undefined;
  try {
    const [canonical] = Intl.getCanonicalLocales(trimmed);
    return canonical && CONVERSATION_LOCALE_PATTERN.test(canonical) ? canonical : undefined;
  } catch {
    return undefined;
  }
}

export const startConversationRpc = defineRpc({
  name: "event.start-conversation",
  input: z.strictObject({
    eventId,
    confirmed: z.literal(true),
    includeAttachments: z.literal(true).optional(),
    locale: conversationLocaleSchema.optional(),
  }),
  output: z.union([
    z.strictObject({
      eventId,
      conversationId: z.string().min(1),
      reused: z.boolean(),
    }),
    z.strictObject({ error: z.literal("attachments_unavailable") }),
  ]),
});

export const attachmentChunkRpc = defineRpc({
  name: "event.attachment-chunk",
  input: z.strictObject({
    eventId,
    attachmentIndex: z.number().int().min(0).max(1),
    offset: z.number().int().nonnegative(),
  }),
  output: z.strictObject({
    base64: z.string(),
    done: z.boolean(),
  }),
});

export const attachmentChunkBytes = 48 * 1024;

export const textPageBytes = 8192;
export const textPageRpc = defineRpc({
  name: "event.text-page",
  input: z.strictObject({
    eventId,
    attachmentIndex: z.number().int().min(0).max(1),
    page: z.number().int().nonnegative(),
  }),
  output: z.strictObject({ text: z.string().max(textPageBytes + 3) }),
});

export const MAX_PDF_PAGES = 200;
export const MIN_PDF_RENDER_WIDTH = 160;
export const MAX_PDF_RENDER_WIDTH = 2048;

export const pdfPageDimensionSchema = z.strictObject({
  width: z.number().positive(),
  height: z.number().positive(),
});

export const pdfInfoRpc = defineRpc({
  name: "event.pdf-info",
  input: z.strictObject({
    eventId,
    attachmentIndex: z.number().int().min(0).max(1),
  }),
  output: z.strictObject({
    pageCount: z.number().int().min(1).max(MAX_PDF_PAGES),
    pages: z.array(pdfPageDimensionSchema).min(1).max(MAX_PDF_PAGES),
  }),
});

export const pdfPageRpc = defineRpc({
  name: "event.pdf-page",
  input: z.strictObject({
    eventId,
    attachmentIndex: z.number().int().min(0).max(1),
    page: z.number().int().min(0).max(MAX_PDF_PAGES - 1),
    width: z.number().int().min(MIN_PDF_RENDER_WIDTH).max(MAX_PDF_RENDER_WIDTH),
  }),
  output: z.strictObject({
    base64: z.string().min(1),
    mime: z.literal("image/png"),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  }),
});
