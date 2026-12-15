import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const eventId = z.string().uuid();

export const notificationOpenedRpc = defineRpc({
  name: "event.opened",
  input: z.strictObject({ eventId }),
  output: z.strictObject({ opened: z.boolean() }),
});

export const eventDetailRpc = defineRpc({
  name: "event.detail",
  input: z.strictObject({ eventId }),
  output: z.strictObject({
    id: eventId,
    source: z.string(),
    title: z.string(),
    body: z.string(),
    severity: z.enum(["info", "warning", "error", "critical"]),
    occurredAt: z.string(),
    createdAt: z.string(),
    status: z.enum(["failed", "accepted", "opened"]),
    conversationId: z.string().nullable(),
    clickBehavior: z.enum(["details", "conversation"]),
    sensitive: z.boolean(),
    tags: z.array(z.string()),
    attachments: z.array(z.strictObject({
      name: z.string(),
      mime: z.enum(["image/png", "image/jpeg", "application/pdf"]),
      size: z.number().int().nonnegative(),
    })),
  }),
});

export const startConversationRpc = defineRpc({
  name: "event.start-conversation",
  input: z.strictObject({ eventId, confirmed: z.literal(true) }),
  output: z.strictObject({
    eventId,
    conversationId: z.string().min(1),
    reused: z.boolean(),
  }),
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
