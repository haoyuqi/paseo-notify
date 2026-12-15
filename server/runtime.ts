import { createHash } from "node:crypto";
import { mkdirSync, openSync, closeSync, readSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { PluginNotifications } from "@getpaseo/plugin/server";
import { createAuthenticator } from "./auth.ts";
import {
  authorizeBasicSubmission,
  authorizeConversationStart,
  authorizeResolvedConversationTarget,
  authorizeStoredEventForRetry,
  resolveEffectiveSensitive,
} from "./authorization.ts";
import { requirePrivateDirectory, type NotifyConfig } from "./config.ts";
import {
  canonicalConversationDirectory,
  createConversations,
  resolveConversation,
  type ResolvedConversationTarget,
} from "./conversations.ts";
import { sendNotification } from "./delivery.ts";
import { decodeAttachment, eventInputSchema } from "./event-input.ts";
import { EventStore, type StoredEvent } from "./event-store.ts";
import { createRateLimiter } from "./rate-limiter.ts";
import { sweepRetention } from "./retention.ts";
import { HttpError, startSubmissionServer, type NotificationStatus } from "./submit-server.ts";

function status(event: StoredEvent): NotificationStatus {
  return {
    id: event.id,
    status: event.status,
    acceptedAt: event.acceptedAt,
    openedAt: event.openedAt,
  };
}

export async function startRuntime(directory: string, config: NotifyConfig, notifications: PluginNotifications) {
  requirePrivateDirectory(directory);
  const attachmentDirectory = join(directory, "attachments");
  mkdirSync(attachmentDirectory, { recursive: true, mode: 0o700 });
  requirePrivateDirectory(attachmentDirectory);
  const store = new EventStore(join(directory, "events.sqlite"));
  const conversations = createConversations();
  const authenticator = createAuthenticator(config);
  const limits = createRateLimiter();
  const deliveryAttempts = new Map<string, Promise<StoredEvent>>();

  function isAccepted(event: StoredEvent): boolean {
    return Boolean(event.acceptedAt) || event.status === "accepted" || event.status === "opened";
  }

  function deliverOnce(event: StoredEvent): Promise<StoredEvent> {
    if (isAccepted(event)) return Promise.resolve(event);
    const current = deliveryAttempts.get(event.id);
    if (current) return current;

    limits.take(event.ownerId);
    const attempt = Promise.resolve().then(async () => {
      const result = await sendNotification(notifications, event);
      if (result === "rate_limited") {
        throw new HttpError(429, "Paseo limit reached", "paseo_rate_limited");
      }
      if (result === "failed") {
        throw new HttpError(503, "Notification delivery failed", "delivery_failed");
      }
      const accepted = store.markAccepted(event.ownerId, event.id);
      if (!accepted?.acceptedAt) throw new Error("Notification acceptance was not persisted");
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

  let socket: Awaited<ReturnType<typeof startSubmissionServer>> | undefined;
  try {
    if (Object.keys(config.callers).length > 0) {
      socket = await startSubmissionServer({
        socketPath: config.socketPath ?? join(directory, "submit.sock"),
        remaining: limits.remaining,
        authenticate: (headers) => authenticator.authenticate(headers),
        async submit(caller, input) {
          // 4. Basic schema validation
          const parsed = eventInputSchema.safeParse(input);
          if (!parsed.success) throw new HttpError(400, "Invalid notification", "invalid_notification");
          const event = parsed.data;
          if (event.clickBehavior === "details" && event.conversation !== undefined) {
            throw new HttpError(400, "Invalid conversation options", "invalid_conversation_options");
          }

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

          // 8b. Attachment decoding & deep validation
          const decoded = event.attachments.map((file) => ({ file, bytes: decodeAttachment(file) }));
          if (decoded.some(({ bytes }) => !bytes)) throw new HttpError(400, "Invalid attachment", "invalid_attachment");

          // 9-10. Idempotency lookup; re-authorize stored failed event if present
          const previous = store.getByKey(caller.id, event.eventKey);
          if (previous) {
            return handleExistingEvent(caller, previous);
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
            clickBehavior: event.clickBehavior,
            conversationOptions: event.conversation,
            resolvedConversationTarget: resolvedTarget,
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
    }
  } catch (error) {
    store.close();
    throw error;
  }

  const cleanExpired = () => {
    try {
      sweepRetention(store, attachmentDirectory, config.retentionDays ?? 30);
    } catch {
      console.warn("Paseo Notify retention sweep failed");
    }
  };

  cleanExpired();
  const retentionTimer = setInterval(cleanExpired, 3_600_000);
  retentionTimer.unref();

  return {
    conversations,
    detail(id: string) {
      return store.getById(id);
    },
    opened(id: string) {
      const event = store.getById(id);
      return event && store.markOpened(event.ownerId, id);
    },
    saveConversation(event: StoredEvent, agentId: string) {
      store.associateConversation(event.ownerId, event.id, agentId);
    },
    async startConversation(
      eventId: string,
      confirmed: boolean,
      createAgent: Parameters<typeof conversations.start>[2],
    ): Promise<{ eventId: string; conversationId: string; reused: boolean }> {
      if (confirmed !== true) throw new Error("Conversation requires user confirmation");
      const event = store.getById(eventId);
      if (!event) throw new Error("Notification not found");
      if (event.conversationId) return { eventId, conversationId: event.conversationId, reused: true };

      const target = authorizeConversationStart(config, event);
      if (!target) throw new Error("Conversation workspace or model is unavailable");

      try {
        const conversationId = await conversations.start(
          event,
          target,
          createAgent,
          (id) => store.associateConversation(event.ownerId, event.id, id),
        );
        return { eventId, conversationId, reused: false };
      } catch {
        throw new Error("Could not start the conversation");
      }
    },
    attachment(id: string, index: number, offset: number, maximum: number) {
      const file = store.getById(id)?.attachments[index];
      if (!file || offset > file.size) return undefined;
      const chunk = Buffer.alloc(Math.min(maximum, file.size - offset));
      const fd = openSync(join(attachmentDirectory, file.sha256), "r");
      try {
        const count = readSync(fd, chunk, 0, chunk.length, offset);
        return { base64: chunk.subarray(0, count).toString("base64"), done: offset + count === file.size };
      } finally {
        closeSync(fd);
      }
    },
    async close() {
      clearInterval(retentionTimer);
      await socket?.close();
      await Promise.allSettled(deliveryAttempts.values());
      await conversations.drain();
      store.close();
    },
  };
}
