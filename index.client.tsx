import type { PluginClientContext } from "@getpaseo/plugin/client";
import { EventDetailScreen } from "./client/event-detail";
import { handleNotificationOpen } from "./client/notification-open";

export default function contribute(client: PluginClientContext) {
  client.addScreen({
    id: "event-detail",
    title: "Notification details",
    Component: EventDetailScreen,
  });

  client.onNotificationOpen(handleNotificationOpen);

  return () => {};
}
