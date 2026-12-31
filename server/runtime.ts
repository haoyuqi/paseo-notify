import { createHash } from "node:crypto";
import { attachmentFormat } from "../shared/attachments.ts";
import { textPageBytes } from "../shared/rpc.ts";
import { decodeTextPage, validateText } from "./text-attachment.ts";
import { mkdirSync, openSync, closeSync, readFileSync, readSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { PluginNotifications } from "@getpaseo/plugin/server";
import { createAuthenticator, type AuthenticatedCaller } from "./auth.ts";
import {
  authorizeBasicSubmission,
  authorizeConversationStart,
  authorizeResolvedConversationTarget,
  authorizeStoredEventForRetry,
  resolveEffectiveSensitive,
} from "./authorization.ts";
import {
  hasUsableSubmissionCredentials,
  requirePrivateDirectory,
  type NotifyConfig,
} from "./config.ts";
import {
  canonicalConversationDirectory,
  createConversations,
  resolveConversation,
  snapshotConversationPrompt,
  type ResolvedConversationTarget,
} from "./conversations.ts";
import { prepareAttachmentPaths } from "./conversation-attachments.ts";
import { sendNotification } from "./delivery.ts";
import {
  applyCallerDefaults,
  decodeAttachment,
  eventInputSchema,
  standardWireEventSchema,
  type EventInput,
} from "./event-input.ts";
import { applyCallerMapping, MappingExecutionError } from "./event-mapper.ts";
import { EventStore, type InboxFilters, type InboxListQuery, type StoredEvent } from "./event-store.ts";
import { InboxCoordinator, type InboxSubscriptionTarget } from "./inbox.ts";
import { createImageValidator, ImageQueueFullError } from "./image-validator.ts";
import { createPdfRenderer } from "./pdf-renderer.ts";
import { createRateLimiter } from "./rate-limiter.ts";
import { ONE_SHOT_FAILED_RETENTION_MS, sweepRetention } from "./retention.ts";
import {
  HttpError,
  startSubmissionServer,
  type NotificationStatus,
  type SubmissionServerHandle,
} from "./submit-server.ts";

export const MAX_FAILED_EVENTS_PER_CALLER = 200;
export const MAX_FAILED_EVENTS_GLOBAL = 1_000;
export const MAX_ONE_SHOT_FAILED_PER_CALLER = 50;
export const MAX_ONE_SHOT_FAILED_GLOBAL = 200;

export interface StartRuntimeOptions {
  readonly portOverride?: number;
  readonly maxFailedEventsPerCaller?: number;
  readonly maxFailedEventsGlobal?: number;
  readonly maxOneShotFailedPerCaller?: number;
  readonly maxOneShotFailedGlobal?: number;
}

function status(event: StoredEvent): NotificationStatus {
  return {
    id: event.id,
    status: event.status,
    acceptedAt: event.acceptedAt,
    openedAt: event.openedAt,
  };
}

function parseCallerSubmission(
  caller: AuthenticatedCaller,
  rawInput: unknown,
  globalDefaultProvider?: string,
): { readonly event: EventInput; readonly explicitEventKey: boolean } {
  let wire;
  if (caller.mapping) {
    try {
      wire = applyCallerMapping(rawInput, caller.mapping);
    } catch (error) {
      if (error instanceof MappingExecutionError) {
        throw new HttpError(400, "Invalid mapping input", "invalid_mapping_input");
      }
      throw new HttpError(400, "Invalid notification", "invalid_notification");
    }
  } else {
    const parsedWire = standardWireEventSchema.safeParse(rawInput);
    if (!parsedWire.success) {
      throw new HttpError(400, "Invalid notification", "invalid_notification");
    }
    wire = parsedWire.data;
  }

  const withDefaults = applyCallerDefaults(caller.id, caller.defaults, wire, globalDefaultProvider);
  if (!withDefaults.ok) {
    throw new HttpError(400, "Invalid conversation options", withDefaults.reason);
  }

  const canonical = eventInputSchema.safeParse(withDefaults.candidate);
  if (!canonical.success) {
    throw new HttpError(400, "Invalid notification", "invalid_notification");
  }
  return { event: canonical.data, explicitEventKey: withDefaults.explicitEventKey };
}

class AttachmentVerificationError extends Error {}

export async function startRuntime(
  directory: string,
  config: NotifyConfig,
  notifications: PluginNotifications,
  options: StartRuntimeOptions = {},
) {
  requirePrivateDirectory(directory);
  const attachmentDirectory = join(directory, "attachments");
  mkdirSync(attachmentDirectory, { recursive: true, mode: 0o700 });
  requirePrivateDirectory(attachmentDirectory);
  const store = new EventStore(join(directory, "events.sqlite"));
  const inbox = new InboxCoordinator(() => store.inboxCounts());
  const conversations = createConversations();
  const imageValidator = createImageValidator();
  const pdfRenderer = createPdfRenderer();
  const authenticator = createAuthenticator(config);
  const limits = createRateLimiter();
  const deliveryAttempts = new Map<string, Promise<StoredEvent>>();
  const maxFailedPerCaller = options.maxFailedEventsPerCaller ?? MAX_FAILED_EVENTS_PER_CALLER;
  const maxFailedGlobal = options.maxFailedEventsGlobal ?? MAX_FAILED_EVENTS_GLOBAL;
  const maxOneShotFailedPerCaller = options.maxOneShotFailedPerCaller ?? MAX_ONE_SHOT_FAILED_PER_CALLER;
  const maxOneShotFailedGlobal = options.maxOneShotFailedGlobal ?? MAX_ONE_SHOT_FAILED_GLOBAL;

  function isAccepted(event: StoredEvent): boolean {
    return Boolean(event.acceptedAt) || event.status === "accepted" || event.status === "opened";
  }

  function cleanupOneShotFailure(event: StoredEvent): void {
    if (event.explicitEventKey) return;
    if (!store.deleteUnacceptedOneShot(event.ownerId, event.id)) return;
    if (event.attachments.length === 0) return;
    const referenced = store.attachmentHashes();
    for (const attachment of event.attachments) {
      if (referenced.has(attachment.sha256)) continue;
      try { unlinkSync(join(attachmentDirectory, attachment.sha256)); } catch { /* Already removed. */ }
    }
  }

  function deliverOnce(event: StoredEvent): Promise<StoredEvent> {
    if (isAccepted(event)) return Promise.resolve(event);
    const current = deliveryAttempts.get(event.id);
    if (current) return current;

    limits.take(event.ownerId);
    const attempt = Promise.resolve().then(async () => {
      const result = event.silent ? "accepted" : await sendNotification(notifications, event);
      if (result === "rate_limited") {
        // Paseo definitively rejected delivery; safe to remove an unretryable one-shot record immediately.
        cleanupOneShotFailure(event);
        throw new HttpError(429, "Paseo limit reached", "paseo_rate_limited");
      }
      if (result === "failed") {
        // Transport errors have an unknown outcome (push may have been sent before ack loss);
        // keep one-shot rows bounded until retention sweeps them rather than deleting immediately.
        throw new HttpError(503, "Notification delivery failed", "delivery_failed");
      }
      const accepted = store.markAccepted(event.ownerId, event.id);
      if (!accepted?.acceptedAt) throw new Error("Notification acceptance was not persisted");
      inbox.markChanged();
      return accepted;
    }).finally(() => deliveryAttempts.delete(event.id));

    deliveryAttempts.set(event.id, attempt);
    return attempt;
  }

  async function handleExistingEvent(
    caller: Parameters<typeof authorizeStoredEventForRetry>[1],
    existing: StoredEvent,
  ): Promise<NotificationStatus> {
    if (isAccepted(existing)) {
      return status(existing);
    }
    const retryAuth = authorizeStoredEventForRetry(config, caller, existing);
    if (!retryAuth.ok) {
      throw new HttpError(403, "Notification not authorized", retryAuth.code);
    }
    let eventToDeliver = existing;
    if (caller.policy.requireSensitive && !existing.sensitive) {
      const upgraded = store.upgradeSensitive(existing.ownerId, existing.id);
      if (!upgraded?.sensitive) {
        throw new HttpError(500, "Notification privacy enforcement failed");
      }
      eventToDeliver = upgraded;
    }
    if (caller.policy.requireSensitive && !eventToDeliver.sensitive) {
      throw new HttpError(500, "Notification privacy enforcement failed");
    }
    return status(await deliverOnce(eventToDeliver));
  }

  let serverHandle: SubmissionServerHandle | undefined;
  try {
    if (hasUsableSubmissionCredentials(config)) {
      serverHandle = await startSubmissionServer({
        host: config.listen.host,
        port: options.portOverride ?? config.listen.port,
        remaining: limits.remaining,
        authenticate: (headers) => authenticator.authenticate(headers),
        async submit(caller, input) {
          // 4. Input parsing, mapping, caller defaults, and canonical validation
          const { event, explicitEventKey } = parseCallerSubmission(caller, input, config.conversation?.provider);

          // 5. Stage 1 authorization (caller capabilities)
          const basicAuth = authorizeBasicSubmission(config, caller, event);
          if (!basicAuth.ok) {
            throw new HttpError(403, "Notification not authorized", basicAuth.code);
          }
          const effectiveSensitive = resolveEffectiveSensitive(caller.policy, event.sensitive);

          // 6-7. Conversation target resolution & Stage 2 authorization
          let resolvedTarget: ResolvedConversationTarget | null = null;
          if (event.clickBehavior === "conversation") {
            const target = resolveConversation(config, event.conversation ?? {});
            if (!target) {
              throw new HttpError(400, "Invalid conversation options", "invalid_conversation_options");
            }
            const targetAuth = authorizeResolvedConversationTarget(config, caller.policy, target);
            if (!targetAuth.ok) {
              throw new HttpError(403, "Notification not authorized", targetAuth.code);
            }
            // 8a. Directory check & canonicalization
            const canonicalCwd = canonicalConversationDirectory(target.cwd);
            if (!canonicalCwd) {
              throw new HttpError(400, "Invalid conversation options", "invalid_conversation_options");
            }
            resolvedTarget = { ...target, cwd: canonicalCwd };
          }

          // 8b. Validate every attachment before charging quota or writing any files.
          const decoded = event.attachments.map((file) => ({ file, bytes: decodeAttachment(file) }));
          for (const { file, bytes } of decoded) {
            if (!bytes) throw new HttpError(400, "Invalid attachment", "invalid_attachment");
            try {
              if (file.mime === "image/png" || file.mime === "image/jpeg") {
                await imageValidator.validate(file.mime, bytes);
                continue;
              }
              if (file.mime !== "application/pdf") {
                const format = attachmentFormat(file);
                if (format?.category !== "text") throw new Error("Invalid text attachment");
                validateText(format.subtype, bytes);
                continue;
              }
              const sha256 = createHash("sha256").update(bytes).digest("hex");
              await pdfRenderer.validate(sha256, bytes);
            } catch (error) {
              if (error instanceof ImageQueueFullError) {
                throw new HttpError(503, "Image validation temporarily unavailable", "delivery_failed");
              }
              const message = error instanceof Error ? error.message : "";
              if (message === "PDF renderer is busy") {
                throw new HttpError(503, "PDF validation temporarily unavailable", "delivery_failed");
              }
              throw new HttpError(400, "Invalid attachment", "invalid_attachment");
            }
          }

          // 9-10. Idempotency lookup; re-authorize stored failed event if present
          const previous = store.getByKey(caller.id, event.eventKey);
          if (previous) {
            return handleExistingEvent(caller, previous);
          }

          // 11. Storage admission check for retained unaccepted (failed) events (explicit-key vs one-shot separated)
          let failedCounts = store.countFailedEvents(caller.id);
          if (explicitEventKey) {
            if (failedCounts.caller >= maxFailedPerCaller || failedCounts.global >= maxFailedGlobal) {
              throw new HttpError(503, "Notification storage capacity reached", "storage_capacity_reached");
            }
          } else if (
            failedCounts.oneShotCaller >= maxOneShotFailedPerCaller ||
            failedCounts.oneShotGlobal >= maxOneShotFailedGlobal
          ) {
            // Reclaim expired unaccepted one-shot rows before rejecting on capacity.
            const oneShotCutoff = new Date(Date.now() - ONE_SHOT_FAILED_RETENTION_MS);
            store.purgeFailedOneShot(oneShotCutoff.toISOString(), new Set(deliveryAttempts.keys()));
            failedCounts = store.countFailedEvents(caller.id);
            if (
              failedCounts.oneShotCaller >= maxOneShotFailedPerCaller ||
              failedCounts.oneShotGlobal >= maxOneShotFailedGlobal
            ) {
              throw new HttpError(503, "Notification storage capacity reached", "storage_capacity_reached");
            }
          }

          // No await between this preflight and deliverOnce, which charges once per attempt.
          limits.check(caller.id);
          const attachments = decoded.map(({ file, bytes }) => {
            if (!bytes) throw new Error("Missing attachment data");
            const sha256 = createHash("sha256").update(bytes).digest("hex");
            const targetPath = join(attachmentDirectory, sha256);
            const temporary = `${targetPath}.tmp`;
            try {
              writeFileSync(temporary, bytes, { mode: 0o600 });
              renameSync(temporary, targetPath);
            } catch (error) {
              try { unlinkSync(temporary); } catch { /* The temporary file may not exist. */ }
              throw error;
            }
            return { name: file.name, mime: file.mime, size: bytes.length, sha256 };
          });
          const { created, event: saved } = store.submitWithStatus({
            ownerId: caller.id,
            idempotencyKey: event.eventKey,
            source: event.source,
            title: event.title,
            body: event.body,
            severity: event.severity,
            occurredAt: event.occurredAt ?? new Date().toISOString(),
            sensitive: effectiveSensitive,
            silent: event.silent,
            tags: event.tags,
            clickBehavior: event.clickBehavior,
            conversationOptions: event.conversation,
            resolvedConversationTarget: resolvedTarget,
            ...(resolvedTarget ? snapshotConversationPrompt(event.prompt, caller.defaults?.prompt) : {}),
            explicitEventKey,
            attachments,
          });
          if (!created) {
            return handleExistingEvent(caller, saved);
          }
          if (caller.policy.requireSensitive && !saved.sensitive) {
            throw new HttpError(500, "Notification privacy enforcement failed");
          }
          return status(await deliverOnce(saved));
        },
        lookup(caller, id) {
          const event = store.get(caller.id, id);
          return event && status(event);
        },
      });
    } else if (Object.keys(config.callers).length > 0) {
      console.warn("Paseo Notify submission listener not started: no usable caller credentials configured");
    }
  } catch (error) {
    store.close();
    throw error;
  }

  const cleanExpired = (now = new Date()) => {
    try {
      sweepRetention(
        store,
        attachmentDirectory,
        config.retentionDays ?? 30,
        now,
        new Set(deliveryAttempts.keys()),
        () => inbox.markChanged(),
      );
    } catch {
      console.warn("Paseo Notify retention sweep failed");
    }
  };

  function readPreviewBytes(sha256: string, offset: number, length: number) {
    const chunk = Buffer.allocUnsafe(length);
    let fd: number;
    try {
      fd = openSync(join(attachmentDirectory, sha256), "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return undefined;
      throw new Error("Attachment could not be read");
    }
    try {
      const count = readSync(fd, chunk, 0, length, offset);
      if (count === 0) return undefined;
      return chunk.subarray(0, count);
    } finally {
      closeSync(fd);
    }
  }

  cleanExpired();
  const retentionTimer = setInterval(cleanExpired, 3_600_000);
  retentionTimer.unref();

  return {
    address: serverHandle?.address,
    conversations,
    sweepNow(now = new Date()) {
      cleanExpired(now);
    },
    detail(id: string) {
      return store.getById(id);
    },
    opened(id: string, expectedInboxVersion?: number) {
      const before = store.getById(id);
      if (!before) return undefined;
      const versionMatches = expectedInboxVersion !== undefined
        ? before.inboxVersion === expectedInboxVersion
        : before.inboxVersion === 0;
      const willClearUnread = before.unread && versionMatches;
      if (
        before.status === "opened" &&
        before.openedAt !== null &&
        before.inboxAt !== null &&
        !willClearUnread
      ) {
        return before;
      }
      const after = store.markOpened(before.ownerId, id, expectedInboxVersion);
      if (after && (before.status !== after.status || before.unread !== after.unread)) {
        inbox.markChanged();
      }
      return after;
    },
    listInbox(query: InboxListQuery) {
      const page = store.listInbox(query);
      return {
        ...page,
        summary: inbox.snapshot(),
      };
    },
    inboxSummary() {
      return inbox.snapshot();
    },
    serveInboxSubscription(target: InboxSubscriptionTarget) {
      return inbox.serveSubscription(target);
    },
    markMatchesRead(
      scope: Omit<InboxFilters, "filter">,
      expected: { epoch: string; revision: number },
    ) {
      const current = inbox.snapshot();
      if (expected.epoch !== current.epoch || expected.revision !== current.revision) {
        return { stale: true, markedCount: 0, summary: current };
      }
      const markedCount = store.markAllRead(scope);
      const summary = markedCount > 0 ? inbox.notifyChanged() : current;
      return { stale: false, markedCount, summary };
    },
    markAllRead() {
      const markedCount = store.markAllRead();
      const summary = markedCount > 0 ? inbox.notifyChanged() : inbox.snapshot();
      return { markedCount, summary };
    },
    setUnread(id: string, unread: boolean, expectedInboxVersion: number) {
      const updated = store.setUnread(id, unread, expectedInboxVersion);
      const summary = updated ? inbox.notifyChanged() : inbox.snapshot();
      return { updated, summary };
    },
    markUnread(id: string) {
      const updated = store.markUnread(id);
      if (!updated) return undefined;
      const summary = inbox.notifyChanged();
      return { event: updated, summary };
    },
    saveConversation(event: StoredEvent, agentId: string) {
      const updated = store.associateConversation(event.ownerId, event.id, agentId);
      if (updated && !event.conversationId && updated.conversationId) {
        inbox.markChanged();
      }
    },
    async startConversation(
      eventId: string,
      confirmed: boolean,
      createAgent: Parameters<typeof conversations.start>[2],
      options?: { locale?: string; includeAttachments?: boolean },
    ): Promise<
      | { eventId: string; conversationId: string; reused: boolean }
      | { error: "attachments_unavailable" }
    > {
      if (confirmed !== true) throw new Error("Conversation requires user confirmation");
      const event = store.getById(eventId);
      if (!event) throw new Error("Notification not found");
      if (event.conversationId) return { eventId, conversationId: event.conversationId, reused: true };

      const includeAttachments = options?.includeAttachments === true && event.attachments.length > 0;
      const target = authorizeConversationStart(config, event, includeAttachments);
      if (target === "attachments_unavailable") return { error: target };
      if (!target) throw new Error("Conversation workspace or model is unavailable");

      try {
        const conversationId = await conversations.start(
          event,
          target,
          createAgent,
          (id) => {
            const updated = store.associateConversation(event.ownerId, event.id, id);
            if (updated?.conversationId) inbox.markChanged();
          },
          {
            locale: options?.locale,
            resolveAttachments: includeAttachments
              ? () => prepareAttachmentPaths(attachmentDirectory, event.attachments).catch(() => {
                  throw new AttachmentVerificationError();
                })
              : undefined,
          },
        );
        return { eventId, conversationId, reused: false };
      } catch (error) {
        if (includeAttachments && error instanceof AttachmentVerificationError) {
          return { error: "attachments_unavailable" };
        }
        throw new Error("Could not start the conversation");
      }
    },
    attachment(id: string, index: number, offset: number, maximum: number) {
      const file = store.getAttachmentsById(id)?.[index];
      // Raw PDF bytes stay on the daemon host; clients preview PDFs exclusively via rendered PNGs.
      if (!file || (file.mime !== "image/png" && file.mime !== "image/jpeg") || offset > file.size) return undefined;
      const length = Math.min(maximum, file.size - offset);
      if (length === 0) return { base64: "", done: true };
      const bytes = readPreviewBytes(file.sha256, offset, length);
      if (!bytes) return undefined;
      return { base64: bytes.toString("base64"), done: offset + bytes.length === file.size };
    },
    textPage(id: string, index: number, page: number) {
      const file = store.getAttachmentsById(id)?.[index];
      const offset = page * textPageBytes;
      if (!file || attachmentFormat(file)?.category !== "text" ||
          !Number.isSafeInteger(page) || page < 0 || offset >= file.size) return undefined;
      const preceding = Math.min(offset, 3);
      const length = preceding + Math.min(file.size - offset, textPageBytes + 1);
      const bytes = readPreviewBytes(file.sha256, offset - preceding, length);
      if (bytes?.length !== length) return undefined;
      return { text: decodeTextPage(bytes, preceding, textPageBytes) };
    },
    async pdfInfo(id: string, index: number) {
      const file = store.getAttachmentsById(id)?.[index];
      if (!file || file.mime !== "application/pdf") return undefined;
      const filePath = join(attachmentDirectory, file.sha256);
      try {
        return await pdfRenderer.info(file.sha256, () => readFileSync(filePath));
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return undefined;
        throw error;
      }
    },
    async pdfPage(id: string, index: number, page: number, width: number) {
      const file = store.getAttachmentsById(id)?.[index];
      if (!file || file.mime !== "application/pdf") return undefined;
      const filePath = join(attachmentDirectory, file.sha256);
      try {
        return await pdfRenderer.renderPage(file.sha256, () => readFileSync(filePath), page, width);
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return undefined;
        throw error;
      }
    },
    async close() {
      clearInterval(retentionTimer);
      inbox.close();
      await serverHandle?.close();
      await Promise.allSettled(deliveryAttempts.values());
      await conversations.drain();
      await Promise.all([imageValidator.close(), pdfRenderer.close()]);
      store.close();
    },
  };
}
