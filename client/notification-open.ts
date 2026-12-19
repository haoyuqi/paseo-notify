import type { PluginNotificationOpenContext } from "@getpaseo/plugin/client";
import type { RpcOutput } from "@getpaseo/plugin";
import { getNotificationTapAction } from "./notification-routing.ts";
import { eventDetailV2Rpc, notificationOpenedV2Rpc } from "../shared/rpc.ts";

type OpenContext = Pick<PluginNotificationOpenContext, "event" | "rpc" | "navigation" | "openScreen">;

export const ROUTING_LOOKUP_TIMEOUT_MS = 1_500;

async function boundedLookup(
  read: () => Promise<RpcOutput<typeof eventDetailV2Rpc>>,
  timeoutMs: number,
): Promise<RpcOutput<typeof eventDetailV2Rpc> | undefined> {
  if (timeoutMs <= 0) {
    try {
      return await read();
    } catch {
      return undefined;
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read().catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function handleNotificationOpen(
  { event, rpc, navigation, openScreen }: OpenContext,
  timeoutMs = ROUTING_LOOKUP_TIMEOUT_MS,
) {
  const eventId = event.data?.notificationId;
  if (typeof eventId !== "string") return;

  // Do NOT mark opened before detail loads: if routing or loading fails, the event stays unread in the Inbox.
  const lookup = await boundedLookup(() => rpc(eventDetailV2Rpc, { eventId }), timeoutMs);
  if (lookup?.ok) {
    const action = getNotificationTapAction(lookup.event);
    if (action.kind === "open-agent") {
      navigation.openAgent({ agentId: action.agentId });
      if (lookup.event.status !== "opened" || lookup.event.unread) {
        void rpc(notificationOpenedV2Rpc, {
          eventId,
          expectedInboxVersion: lookup.event.inboxVersion,
        }).catch(() => undefined);
      }
      return;
    }
  }

  openScreen({
    screenId: "event-detail",
    params: { eventId },
  });
}
