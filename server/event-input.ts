import { attachmentMimes } from "../shared/attachments.ts";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  promptString,
  conversationOptionId,
  conversationProvider,
  MAX_TAGS,
  tagString,
  type CallerDefaults,
} from "./config.ts";
import type { MappedWireEvent } from "./event-mapper.ts";

export const maxAttachmentBytes = 4 * 1024 * 1024;
export const ATTACHMENT_MIME_VALUES = attachmentMimes;
export type AttachmentMime = (typeof ATTACHMENT_MIME_VALUES)[number];

const eventKeyString = z.string().trim().min(1).max(128).regex(/^[^\u0000-\u001f\u007f]+$/u);
const sourceString = z.string().trim().min(1).max(128).regex(/^[^\u0000-\u001f\u007f]+$/u);

const attachmentSchema = z.strictObject({
  name: z.string().min(1).max(128).regex(/^[^/\\\u0000-\u001f]+$/u),
  mime: z.enum(ATTACHMENT_MIME_VALUES),
  // Only validate string type and length before caller authorization; strict base64
  // validation and decoding happen in decodeAttachment() after authorization succeeds.
  base64: z.string().min(4).max(Math.ceil(maxAttachmentBytes / 3) * 4),
});

const conversationOverrideSchema = z.strictObject({
  project: conversationOptionId.optional(),
  provider: conversationProvider.optional(),
  modeId: conversationOptionId.optional(),
  thinkingOptionId: conversationOptionId.optional(),
});

/** Wire schema for standard first-party callers (allows minimal `{ title, body }` payloads). */
export const standardWireEventSchema = z.strictObject({
  eventKey: eventKeyString.optional(),
  source: sourceString.optional(),
  title: z.string().trim().min(1).max(160),
  body: z.string().trim().min(1).max(32_768),
  severity: z.enum(["info", "warning", "error", "critical"]).optional(),
  occurredAt: z.iso.datetime({ offset: true }).optional(),
  sensitive: z.boolean().optional(),
  silent: z.boolean().optional(),
  tags: z.array(tagString).max(MAX_TAGS).optional(),
  clickBehavior: z.enum(["details", "conversation"]).optional(),
  conversation: conversationOverrideSchema.optional(),
  prompt: promptString.optional(),
  attachments: z.array(attachmentSchema).max(2).optional(),
});

export type StandardWireEvent = z.output<typeof standardWireEventSchema>;

/** Canonical event schema enforced after caller defaults and mapping have been applied. */
export const eventInputSchema = z.strictObject({
  eventKey: eventKeyString,
  source: sourceString,
  title: z.string().trim().min(1).max(160),
  body: z.string().trim().min(1).max(32_768),
  severity: z.enum(["info", "warning", "error", "critical"]).default("info"),
  occurredAt: z.iso.datetime({ offset: true }).optional(),
  sensitive: z.boolean().default(false),
  silent: z.boolean().default(false),
  tags: z.array(tagString).max(MAX_TAGS).default([]),
  clickBehavior: z.enum(["details", "conversation"]).default("details"),
  conversation: conversationOverrideSchema.optional(),
  prompt: promptString.optional(),
  attachments: z.array(attachmentSchema).max(2).default([]),
});

export type EventInput = z.output<typeof eventInputSchema>;
export type ConversationOverrides = NonNullable<EventInput["conversation"]>;

function mergeTags(defaultTags: readonly string[] | undefined, eventTags: readonly string[] | undefined): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const list of [defaultTags, eventTags]) {
    if (!list) continue;
    for (const raw of list) {
      const normalized = raw.trim();
      if (!seen.has(normalized)) {
        seen.add(normalized);
        merged.push(normalized);
      }
    }
  }
  return merged;
}

function mergeConversationOverrides(
  defaultsConv: CallerDefaults["conversation"] | undefined,
  requestConv: ConversationOverrides | undefined,
  globalDefaultProvider?: string,
): ConversationOverrides | undefined {
  if (!defaultsConv && !requestConv) return undefined;
  const project = requestConv?.project ?? defaultsConv?.project;
  const effectiveDefaultProvider = defaultsConv?.provider ?? globalDefaultProvider;
  const provider = requestConv?.provider ?? defaultsConv?.provider;
  const providerChanged = Boolean(
    requestConv?.provider !== undefined &&
    effectiveDefaultProvider !== undefined &&
    requestConv.provider !== effectiveDefaultProvider,
  );
  const modeId = requestConv?.modeId ?? (providerChanged ? undefined : defaultsConv?.modeId);
  const thinkingOptionId = requestConv?.thinkingOptionId ?? (providerChanged ? undefined : defaultsConv?.thinkingOptionId);
  return {
    ...(project !== undefined ? { project } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(modeId !== undefined ? { modeId } : {}),
    ...(thinkingOptionId !== undefined ? { thinkingOptionId } : {}),
  };
}

/**
 * Apply trusted caller defaults to a standard or mapped wire event before canonical validation.
 * Returns `{ ok: false, reason: "invalid_conversation_options" }` if a `details` event explicitly supplied `conversation` or `prompt`.
 */
export function applyCallerDefaults(
  callerId: string,
  defaults: CallerDefaults | undefined,
  wire: StandardWireEvent | MappedWireEvent,
  globalDefaultProvider?: string,
): { readonly ok: true; readonly candidate: Record<string, unknown>; readonly explicitEventKey: boolean }
  | { readonly ok: false; readonly reason: "invalid_conversation_options" } {
  const clickBehavior = ("clickBehavior" in wire ? wire.clickBehavior : undefined) ?? defaults?.clickBehavior ?? "details";
  const requestConversation = "conversation" in wire ? wire.conversation : undefined;
  const prompt = "prompt" in wire ? wire.prompt : undefined;
  if (clickBehavior === "details" && (requestConversation !== undefined || prompt !== undefined)) {
    return { ok: false, reason: "invalid_conversation_options" };
  }

  const mergedConversation = clickBehavior === "conversation"
    ? mergeConversationOverrides(defaults?.conversation, requestConversation, globalDefaultProvider)
    : undefined;

  const explicitEventKey = wire.eventKey !== undefined;
  const candidate: Record<string, unknown> = {
    eventKey: wire.eventKey ?? randomUUID(),
    source: wire.source ?? defaults?.source ?? callerId,
    title: wire.title,
    body: wire.body,
    severity: wire.severity ?? defaults?.severity ?? "info",
    ...(wire.occurredAt !== undefined ? { occurredAt: wire.occurredAt } : {}),
    sensitive: wire.sensitive ?? defaults?.sensitive ?? false,
    silent: ("silent" in wire ? wire.silent : undefined) ?? defaults?.silent ?? false,
    tags: mergeTags(defaults?.tags, wire.tags),
    clickBehavior,
    ...(prompt !== undefined ? { prompt } : {}),
    ...(mergedConversation !== undefined ? { conversation: mergedConversation } : {}),
    attachments: ("attachments" in wire ? wire.attachments : undefined) ?? [],
  };

  return { ok: true, candidate, explicitEventKey };
}

const magic: Partial<Record<AttachmentMime, Buffer>> = {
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
  if (content.length === 0 || content.length > maxAttachmentBytes || (prefix && !content.subarray(0, prefix.length).equals(prefix))) {
    return undefined;
  }
  return content;
}
