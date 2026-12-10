export interface NotificationRouteDetail {
  clickBehavior: "details" | "conversation";
  conversationId: string | null;
}

export type NotificationTapAction =
  | { kind: "open-agent"; agentId: string }
  | { kind: "show-details" }
  | { kind: "confirm-conversation" };

export function getNotificationTapAction(detail: NotificationRouteDetail): NotificationTapAction {
  if (detail.clickBehavior === "conversation") {
    return detail.conversationId
      ? { kind: "open-agent", agentId: detail.conversationId }
      : { kind: "confirm-conversation" };
  }
  return { kind: "show-details" };
}

export function nextAttachmentOffset(offset: number, base64Chunk: string): number {
  return offset + Math.floor((base64Chunk.length * 3) / 4);
}
