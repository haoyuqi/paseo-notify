import type { PluginClientContext } from "@getpaseo/plugin/client";
import { EventDetailScreen } from "./client/event-detail";
import { NotificationListScreen } from "./client/notification-list";
import { handleNotificationOpen } from "./client/notification-open";
import { NotificationsSidebarItem } from "./client/notifications-sidebar-item";
import { notifyMessages } from "./client/translations";

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    client.addScreen({
      id: "notifications",
      title: notifyMessages.message("pluginTitle"),
      Component: NotificationListScreen,
    }),
    client.addScreen({
      id: "event-detail",
      title: notifyMessages.message("detailTitle"),
      Component: EventDetailScreen,
    }),
    client.addSidebarHeaderItem({
      id: "notifications",
      title: notifyMessages.message("pluginTitle"),
      Component: NotificationsSidebarItem,
    }),
    client.addAction({
      id: "open-notifications",
      title: notifyMessages.message("openNotificationsAction"),
      icon: "Bell",
      context: "global",
      run: ({ openScreen }) => openScreen({ screenId: "notifications" }),
    }),
    client.addCommandCenterItem({
      id: "open-notifications",
      action: "open-notifications",
      keywords: ["notifications", "notify", "alerts", "inbox"],
    }),
    client.onNotificationOpen(handleNotificationOpen),
  ];

  return () => {
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}
