import type { PluginNotifications } from "@getpaseo/plugin/server";

type Deliverable = {
  id: string;
  title: string;
  body: string;
  sensitive: boolean;
};

export function pushPayload(event: Deliverable): Parameters<PluginNotifications["send"]>[0] {
  return {
    key: event.id,
    title: event.sensitive ? "Paseo Notify" : event.title,
    body: event.sensitive ? "Open Paseo to view this notification." : Array.from(event.body).slice(0, 120).join(""),
    open: { type: "screen", screenId: "event-detail", params: { eventId: event.id } },
    data: { notificationId: event.id },
  };
}

export async function sendNotification(notifications: PluginNotifications, event: Deliverable): Promise<"accepted" | "rate_limited" | "failed"> {
  const payload = pushPayload(event);
  try {
    const result = await notifications.send(payload);
    if (result.status === "rate_limited") return "rate_limited";
    return result.status === "sent" || result.status === "deduplicated" ? "accepted" : "failed";
  } catch {
    // Transport errors can contain private event data.
    return "failed";
  }
}
