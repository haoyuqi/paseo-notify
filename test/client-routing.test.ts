import assert from "node:assert/strict";
import { test } from "node:test";
import { getNotificationTapAction, nextAttachmentOffset } from "../client/notification-routing.ts";

test("details notifications always show details without prompting for an Agent", () => {
  assert.deepEqual(getNotificationTapAction({ clickBehavior: "details", conversationId: null }), { kind: "show-details" });
  assert.deepEqual(getNotificationTapAction({ clickBehavior: "details", conversationId: "agent-existing" }), { kind: "show-details" });
});

test("conversation notifications reuse an existing Agent or require confirmation", () => {
  assert.deepEqual(getNotificationTapAction({ clickBehavior: "conversation", conversationId: "agent-existing" }), {
    kind: "open-agent",
    agentId: "agent-existing",
  });
  assert.deepEqual(getNotificationTapAction({ clickBehavior: "conversation", conversationId: null }), {
    kind: "confirm-conversation",
  });
});

test("attachment offsets advance in decoded bytes", () => {
  assert.equal(nextAttachmentOffset(0, "QUJD"), 3);
  assert.equal(nextAttachmentOffset(49152, "QUJD"), 49155);
});
