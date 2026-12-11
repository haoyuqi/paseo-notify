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

export function createDelivery(
  notifications: PluginNotifications,
  markAccepted: (id: string) => void,
) {
  const running = new Map<string, Promise<void>>();

  function deliver(event: Deliverable): Promise<void> {
    const current = running.get(event.id);
    if (current) return current;

    const pending = Promise.resolve().then(async () => {
      const result = await notifications.send(pushPayload(event));
      if (result.status === "sent" || result.status === "deduplicated") markAccepted(event.id);
    }).catch(() => {
      // The persisted record stays queued for retry. The error may contain private event data.
    }).finally(() => running.delete(event.id));

    running.set(event.id, pending);
    return pending;
  }

  return { deliver, drain: () => Promise.all(running.values()) };
}
