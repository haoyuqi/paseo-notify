import type { PluginNotificationOpenContext } from "@getpaseo/plugin/client";

type OpenContext = Pick<PluginNotificationOpenContext, "event" | "rpc" | "navigation" | "openScreen">;

export const ROUTING_LOOKUP_TIMEOUT_MS = 1_500;

export async function handleNotificationOpen(
  { event, openScreen }: OpenContext,
  _timeoutMs = ROUTING_LOOKUP_TIMEOUT_MS,
) {
  const eventId = event.data?.notificationId;
  if (typeof eventId !== "string") return;

  // Always open the notification detail screen and defer opened marking to detail load.
  // Users can explicitly open or start an associated Agent conversation from the detail view.
  openScreen({
    screenId: "event-detail",
    params: { eventId },
  });
}
