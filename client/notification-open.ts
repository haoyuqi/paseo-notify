import type { PluginNotificationOpenContext } from "@getpaseo/plugin/client";
import type { RpcOutput } from "@getpaseo/plugin";
import { getNotificationTapAction } from "./notification-routing.ts";
import { eventDetailRpc, notificationOpenedRpc } from "../shared/rpc.ts";

type OpenContext = Pick<PluginNotificationOpenContext, "event" | "rpc" | "navigation" | "openScreen">;

export async function handleNotificationOpen({ event, rpc, navigation, openScreen }: OpenContext) {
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

  openScreen({
    screenId: "event-detail",
    params: { eventId },
  });
}
