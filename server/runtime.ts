import { createHash } from "node:crypto";
import { mkdirSync, openSync, closeSync, readSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { PluginNotifications } from "@getpaseo/plugin/server";
import { requirePrivateDirectory, type NotifyConfig } from "./config.ts";
import { createConversations, isConversationDirectory, resolveConversation } from "./conversations.ts";
import { createDelivery } from "./delivery.ts";
import { decodeAttachment, eventInputSchema } from "./event-input.ts";
import { EventStore, type StoredEvent } from "./event-store.ts";
import { sweepRetention } from "./retention.ts";
import { HttpError, startSubmissionServer } from "./submit-server.ts";

function status(event: StoredEvent) {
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
  const delivery = createDelivery(notifications, (id) => {
    const event = store.getById(id);
    if (event) store.markAccepted(event.ownerId, id);
  });

  const batchSize = 100;
  let deliveryCursor: Pick<StoredEvent, "createdAt" | "id"> | undefined;
  function deliverPending() {
    const batch = store.listPending(batchSize, deliveryCursor);
    const last = batch.at(-1);
    deliveryCursor = batch.length === batchSize && last ? { createdAt: last.createdAt, id: last.id } : undefined;
    for (const event of batch) void delivery.deliver(event);
  }

  let socket: Awaited<ReturnType<typeof startSubmissionServer>>;
  try {
    socket = await startSubmissionServer({
      socketPath: config.socketPath ?? join(directory, "submit.sock"),
      tokens: config.tokens,
      async submit(owner, input) {
        const parsed = eventInputSchema.safeParse(input);
        if (!parsed.success) throw new HttpError(400, "Invalid notification", "invalid_notification");
        const event = parsed.data;
        if (event.clickBehavior === "conversation") {
          const target = resolveConversation(config, event.conversation ?? {});
          if (!target || !isConversationDirectory(target.cwd)) {
            throw new HttpError(400, "Invalid conversation options", "invalid_conversation_options");
          }
        } else if (event.conversation && Object.keys(event.conversation).length) {
          throw new HttpError(400, "Invalid conversation options", "invalid_conversation_options");
        }
        const decoded = event.attachments.map((file) => ({ file, bytes: decodeAttachment(file) }));
        if (decoded.some(({ bytes }) => !bytes)) throw new HttpError(400, "Invalid attachment", "invalid_attachment");

        const previous = store.getByKey(owner, event.eventKey);
        if (previous) {
          if (!previous.acceptedAt) await delivery.deliver(previous);
          return status(store.get(owner, previous.id) ?? previous);
        }

        const attachments = decoded.map(({ file, bytes }) => {
          if (!bytes) throw new Error("Missing attachment data");
          const sha256 = createHash("sha256").update(bytes).digest("hex");
          const target = join(attachmentDirectory, sha256);
          const temporary = `${target}.tmp`;
          try {
            writeFileSync(temporary, bytes, { mode: 0o600 });
            renameSync(temporary, target);
          } catch (error) {
            try { unlinkSync(temporary); } catch { /* The temporary file may not exist. */ }
            throw error;
          }
          return { name: file.name, mime: file.mime, size: bytes.length, sha256 };
        });
        const saved = store.submit({
          ownerId: owner,
          idempotencyKey: event.eventKey,
          source: event.source,
          title: event.title,
          body: event.body,
          severity: event.severity,
          occurredAt: event.occurredAt ?? new Date().toISOString(),
          sensitive: event.sensitive,
          clickBehavior: event.clickBehavior,
          conversationOptions: event.conversation,
          attachments,
        });
        if (!saved.acceptedAt) await delivery.deliver(saved);
        return status(store.get(owner, saved.id) ?? saved);
      },
      lookup(owner, id) {
        const event = store.get(owner, id);
        return event && status(event);
      },
    });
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
  deliverPending();
  const retentionTimer = setInterval(cleanExpired, 3_600_000);
  retentionTimer.unref();
  const timer = setInterval(deliverPending, 5_000);
  timer.unref();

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
      clearInterval(timer);
      clearInterval(retentionTimer);
      await socket.close();
      await delivery.drain();
      await conversations.drain();
      store.close();
    },
  };
}
