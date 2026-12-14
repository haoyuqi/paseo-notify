import { z } from "zod";
import { conversationOptionId, conversationProvider } from "./config.ts";

export const maxAttachmentBytes = 4 * 1024 * 1024;

const attachmentSchema = z.strictObject({
  name: z.string().min(1).max(128).regex(/^[^/\\\u0000-\u001f]+$/u),
  mime: z.enum(["image/png", "image/jpeg", "application/pdf"]),
  // Only validate string type and length before caller authorization; strict base64
  // validation and decoding happen in decodeAttachment() after authorization succeeds.
  base64: z.string().min(4).max(Math.ceil(maxAttachmentBytes / 3) * 4),
});

export const eventInputSchema = z.strictObject({
  eventKey: z.string().trim().min(1).max(128),
  source: z.string().trim().min(1).max(128).regex(/^[^\u0000-\u001f\u007f]+$/u),
  title: z.string().trim().min(1).max(160),
  body: z.string().trim().min(1).max(32_768),
  severity: z.enum(["info", "warning", "error", "critical"]).default("info"),
  occurredAt: z.iso.datetime({ offset: true }).optional(),
  sensitive: z.boolean().default(false),
  clickBehavior: z.enum(["details", "conversation"]).default("details"),
  conversation: z.strictObject({
    project: conversationOptionId.optional(),
    provider: conversationProvider.optional(),
    modeId: conversationOptionId.optional(),
    thinkingOptionId: conversationOptionId.optional(),
  }).optional(),
  attachments: z.array(attachmentSchema).max(2).default([]),
});

export type EventInput = z.output<typeof eventInputSchema>;
export type ConversationOverrides = NonNullable<EventInput["conversation"]>;

const magic = {
  "image/png": Buffer.from("89504e470d0a1a0a", "hex"),
  "image/jpeg": Buffer.from("ffd8ff", "hex"),
  "application/pdf": Buffer.from("%PDF-"),
};

const STRICT_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export function decodeAttachment(attachment: EventInput["attachments"][number]): Buffer | undefined {
  const encoded = attachment.base64;
  if (encoded.length < 4 || encoded.length % 4 !== 0 || !STRICT_BASE64_PATTERN.test(encoded)) {
    return undefined;
  }
  const content = Buffer.from(encoded, "base64");
  const prefix = magic[attachment.mime];
  if (content.length === 0 || content.length > maxAttachmentBytes || !content.subarray(0, prefix.length).equals(prefix)) {
    return undefined;
  }
  return content;
}
