import type { PluginServerContext } from "@getpaseo/plugin/server";
import { isAbsolute, join } from "node:path";
import {
  attachmentChunkBytes,
  attachmentChunkRpc,
  textPageRpc,
  eventDetailRpc,
  eventDetailV2Rpc,
  eventListRpc,
  inboxSummaryRpc,
  inboxUpdatesSubscription,
  markAllReadRpc,
  markMatchesReadRpc,
  markUnreadRpc,
  pdfInfoRpc,
  pdfPageRpc,
  setUnreadRpc,
  notificationOpenedRpc,
  notificationOpenedV2Rpc,
  startConversationRpc,
} from "./shared/rpc.ts";
import { loadConfig } from "./server/config.ts";
import type { StoredEvent } from "./server/event-store.ts";
import { startRuntime } from "./server/runtime.ts";

function toEventDetailDto(event: StoredEvent) {
  return {
    id: event.id,
    source: event.source,
    title: event.title,
    body: event.body,
    severity: event.severity,
    occurredAt: event.occurredAt,
    createdAt: event.createdAt,
    status: event.status,
    conversationId: event.conversationId,
    clickBehavior: event.clickBehavior,
    sensitive: event.sensitive,
    tags: event.tags,
    attachments: event.attachments.map(({ name, mime, size }) => ({ name, mime, size })),
  };
}

export default function contribute(server: PluginServerContext) {
  const home = process.env.PASEO_HOME;
  if (!home || !isAbsolute(home)) throw new Error("Paseo Notify requires an absolute daemon home");
  const directory = join(home, "paseo-notify");
  const config = loadConfig(directory);
  const started = startRuntime(directory, config, server.notifications);
  void started.catch(() => console.error("Paseo Notify could not start its submission endpoint"));

  server.handle(notificationOpenedRpc, async ({ eventId }) => ({
    opened: Boolean((await started).opened(eventId)),
  }));

  server.handle(notificationOpenedV2Rpc, async ({ eventId, expectedInboxVersion }) => {
    const event = (await started).opened(eventId, expectedInboxVersion);
    if (!event) return { opened: false };
    return {
      opened: true,
      unread: event.unread,
      inboxVersion: event.inboxVersion,
    };
  });

  server.handle(eventDetailRpc, async ({ eventId }) => {
    const event = (await started).detail(eventId);
    if (!event) throw new Error("Notification not found");
    return eventDetailRpc.output.parse(toEventDetailDto(event));
  });

  server.handle(eventDetailV2Rpc, async ({ eventId }) => {
    const event = (await started).detail(eventId);
    if (!event) return { ok: false as const, reason: "not_found" as const };
    return eventDetailV2Rpc.output.parse({
      ok: true,
      event: {
        ...toEventDetailDto(event),
        unread: event.unread,
        inboxVersion: event.inboxVersion,
      },
    });
  });

  server.handle(eventListRpc, async (input) => {
    const result = (await started).listInbox(input);
    return eventListRpc.output.parse(result);
  });

  server.handle(inboxSummaryRpc, async () => {
    return inboxSummaryRpc.output.parse((await started).inboxSummary());
  });

  server.handle(inboxUpdatesSubscription, async (_input, context) => {
    const runtime = await started;
    if (context.signal.aborted) return;
    await runtime.serveInboxSubscription({
      signal: context.signal,
      push: context.push,
    });
  });

  server.handle(markMatchesReadRpc, async ({ scope, expected }) => {
    return (await started).markMatchesRead(scope, expected);
  });

  server.handle(markAllReadRpc, async () => {
    return markAllReadRpc.output.parse((await started).markAllRead());
  });

  server.handle(setUnreadRpc, async ({ eventId, unread, expectedInboxVersion }) => {
    return (await started).setUnread(eventId, unread, expectedInboxVersion);
  });

  server.handle(markUnreadRpc, async ({ eventId }) => {
    const result = (await started).markUnread(eventId);
    if (!result) return { ok: false as const, reason: "not_found" as const };
    return markUnreadRpc.output.parse({
      ok: true,
      unread: true,
      inboxVersion: result.event.inboxVersion,
      summary: result.summary,
    });
  });

  server.handle(attachmentChunkRpc, async ({ eventId, attachmentIndex, offset }) => {
    const result = (await started).attachment(eventId, attachmentIndex, offset, attachmentChunkBytes);
    if (!result) throw new Error("Attachment not found");
    return result;
  });

  server.handle(textPageRpc, async ({ eventId, attachmentIndex, page }) => {
    const result = (await started).textPage(eventId, attachmentIndex, page);
    if (!result) throw new Error("Text attachment not found");
    return textPageRpc.output.parse(result);
  });

  server.handle(pdfInfoRpc, async ({ eventId, attachmentIndex }) => {
    const result = await (await started).pdfInfo(eventId, attachmentIndex);
    if (!result) throw new Error("PDF attachment not found");
    return pdfInfoRpc.output.parse(result);
  });

  server.handle(pdfPageRpc, async ({ eventId, attachmentIndex, page, width }) => {
    const result = await (await started).pdfPage(eventId, attachmentIndex, page, width);
    if (!result) throw new Error("PDF attachment not found");
    return pdfPageRpc.output.parse(result);
  });

  server.handle(startConversationRpc, async ({ eventId, confirmed, includeAttachments, locale }, { paseo }) => {
    const runtime = await started;
    return runtime.startConversation(
      eventId,
      confirmed,
      (options) => paseo.agents.create(options),
      { locale, includeAttachments },
    );
  });

  return async () => {
    const runtime = await started.catch(() => undefined);
    await runtime?.close();
  };
}
