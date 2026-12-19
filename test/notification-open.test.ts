import assert from "node:assert/strict";
import { test } from "node:test";
import { handleNotificationOpen } from "../client/notification-open.ts";
import type { NotificationRouteDetail } from "../client/notification-routing.ts";
import { eventDetailV2Rpc, notificationOpenedV2Rpc } from "../shared/rpc.ts";

const eventId = "cbd25d42-586a-4162-9f62-65713c35225b";

function fixture(options: {
  detail?: (NotificationRouteDetail & { status?: "accepted" | "opened"; unread?: boolean; inboxVersion?: number }) | "not_found";
  hangDetail?: boolean;
  missingId?: boolean;
}) {
  type Context = Parameters<typeof handleNotificationOpen>[0];
  const calls: unknown[] = [];
  const rpc = (async (contract: { name: string }, input: unknown) => {
    calls.push({ method: contract.name, input });
    if (contract.name === notificationOpenedV2Rpc.name) {
      return { opened: true, unread: false, inboxVersion: 0 };
    }
    assert.equal(contract.name, eventDetailV2Rpc.name);
    if (options.hangDetail) {
      await new Promise(() => {});
    }
    if (!options.detail) throw new Error("Offline");
    if (options.detail === "not_found") {
      return { ok: false, reason: "not_found" };
    }
    return {
      ok: true,
      event: {
        clickBehavior: options.detail.clickBehavior,
        conversationId: options.detail.conversationId,
        status: options.detail.status ?? "accepted",
        unread: options.detail.unread ?? true,
        inboxVersion: options.detail.inboxVersion ?? 2,
      },
    };
  }) as Context["rpc"];
  const context: Context = {
    event: { type: "opened", notificationId: "transport-id", data: options.missingId ? undefined : { notificationId: eventId } },
    rpc,
    navigation: {
      openAgent: (payload) => { calls.push({ agent: payload }); },
      openWorkspace: () => assert.fail("Unexpected workspace navigation"),
    },
    openScreen: (payload) => { calls.push({ screen: payload }); },
  };
  return { context, calls };
}

test("a transport ID without a notification event ID does not trigger a lookup or navigation", async () => {
  const { context, calls } = fixture({ missingId: true });
  await handleNotificationOpen(context);
  assert.deepEqual(calls, []);
});

test("notification taps defer opened marking to the detail screen except direct existing-agent routes", async () => {
  const details = { screen: { screenId: "event-detail", params: { eventId } } };

  for (const detail of [
    { clickBehavior: "details" as const, conversationId: null },
    { clickBehavior: "conversation" as const, conversationId: null },
  ]) {
    const { context, calls } = fixture({ detail });
    await handleNotificationOpen(context);
    assert.deepEqual(calls, [
      { method: eventDetailV2Rpc.name, input: { eventId } },
      details,
    ]);
  }

  const { context, calls } = fixture({
    detail: { clickBehavior: "conversation", conversationId: "prior-agent", status: "accepted", unread: true, inboxVersion: 3 },
  });
  await handleNotificationOpen(context);
  assert.deepEqual(calls, [
    { method: eventDetailV2Rpc.name, input: { eventId } },
    { agent: { agentId: "prior-agent" } },
    { method: notificationOpenedV2Rpc.name, input: { eventId, expectedInboxVersion: 3 } },
  ]);
});

test("a tap while offline or timed out opens the details screen without prematurely marking opened", async () => {
  const offline = fixture({});
  await handleNotificationOpen(offline.context);
  assert.deepEqual(offline.calls, [
    { method: eventDetailV2Rpc.name, input: { eventId } },
    { screen: { screenId: "event-detail", params: { eventId } } },
  ]);

  const timedOut = fixture({ hangDetail: true });
  await handleNotificationOpen(timedOut.context, 20);
  assert.deepEqual(timedOut.calls.at(-1), { screen: { screenId: "event-detail", params: { eventId } } });
});
