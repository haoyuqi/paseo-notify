import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { RpcOutput } from "@getpaseo/plugin";
import { EventDetailScreen } from "./client/event-detail";
import { getNotificationTapAction } from "./client/notification-routing";
import { eventDetailRpc, notificationOpenedRpc } from "./shared/rpc";

export default function contribute(client: PluginClientContext) {
  client.addScreen({
    id: "event-detail",
    title: "Notification details",
    Component: EventDetailScreen,
  });

  client.onNotificationOpen(async ({ event, rpc, navigation }) => {
    const eventId = event.data?.notificationId;
    if (typeof eventId !== "string") return;

    try {
      await rpc(notificationOpenedRpc, { eventId });
    } catch { /* Continue to the detail screen if the opened status could not be recorded. */ }

    let detail: RpcOutput<typeof eventDetailRpc> | undefined;
    try { detail = await rpc(eventDetailRpc, { eventId }); } catch { /* The screen shows the load error. */ }

    const action = detail ? getNotificationTapAction(detail) : { kind: "show-details" as const };
    if (action.kind === "open-agent") {
      navigation.openAgent({ agentId: action.agentId });
      return;
    }

    client.openScreen({
      screenId: "event-detail",
      params: {
        eventId,
        confirmConversation: action.kind === "confirm-conversation" ? "true" : "false",
      },
    });
  });

  return () => {};
}
