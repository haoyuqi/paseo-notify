import type { PluginServerContext } from "@getpaseo/plugin/server";
import { isAbsolute, join } from "node:path";
import { attachmentChunkBytes, attachmentChunkRpc, eventDetailRpc, notificationOpenedRpc, startConversationRpc } from "./shared/rpc.ts";
import { isConversationDirectory, resolveConversation } from "./server/conversations.ts";
import { loadConfig } from "./server/config.ts";
import { startRuntime } from "./server/runtime.ts";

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

  server.handle(eventDetailRpc, async ({ eventId }) => {
    const event = (await started).detail(eventId);
    if (!event) throw new Error("Notification not found");
    return eventDetailRpc.output.parse({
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
      attachments: event.attachments.map(({ name, mime, size }) => ({ name, mime, size })),
    });
  });

  server.handle(attachmentChunkRpc, async ({ eventId, attachmentIndex, offset }) => {
    const result = (await started).attachment(eventId, attachmentIndex, offset, attachmentChunkBytes);
    if (!result) throw new Error("Attachment not found");
    return result;
  });

  server.handle(startConversationRpc, async ({ eventId, confirmed }, { paseo }) => {
    if (confirmed !== true) throw new Error("Conversation requires user confirmation");
    const runtime = await started;
    const event = runtime.detail(eventId);
    if (!event) throw new Error("Notification not found");
    if (event.conversationId) return { eventId, conversationId: event.conversationId, reused: true };
    const target = resolveConversation(config, event.conversationOptions);
    if (!target || !isConversationDirectory(target.cwd)) throw new Error("Conversation workspace or model is unavailable");
    try {
      const conversationId = await runtime.conversations.start(
        event, target, (options) => paseo.agents.create(options),
        (id) => runtime.saveConversation(event, id),
      );
      return { eventId, conversationId, reused: false };
    } catch {
      throw new Error("Could not start the conversation");
    }
  });

  return async () => {
    const runtime = await started.catch(() => undefined);
    await runtime?.close();
  };
}
