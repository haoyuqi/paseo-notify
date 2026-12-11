import assert from "node:assert/strict";
import { test } from "node:test";
import { handleNotificationOpen } from "../client/notification-open.ts";
import type { NotificationRouteDetail } from "../client/notification-routing.ts";
import { eventDetailRpc, notificationOpenedRpc } from "../shared/rpc.ts";

const eventId = "cbd25d42-586a-4162-9f62-65713c35225b";

function fixture(options: { detail?: NotificationRouteDetail; openedFails?: boolean; missingId?: boolean }) {
  type Context = Parameters<typeof handleNotificationOpen>[0];
  const calls: unknown[] = [];
  const rpc = (async (contract: { name: string }, input: unknown) => {
    calls.push({ method: contract.name, input });
    if (contract.name === notificationOpenedRpc.name) {
      if (options.openedFails) throw new Error("Offline");
      return { opened: true };
    }
    assert.equal(contract.name, eventDetailRpc.name);
    if (!options.detail) throw new Error("Offline");
    return options.detail;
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

test("notification taps record the event and choose the correct navigation", async () => {
  const details = { screen: { screenId: "event-detail", params: { eventId } } };
  for (const [detail, expected] of [
    [{ clickBehavior: "details", conversationId: null }, details],
    [{ clickBehavior: "conversation", conversationId: null }, details],
    [{ clickBehavior: "conversation", conversationId: "prior-agent" }, { agent: { agentId: "prior-agent" } }],
  ] as const) {
    const { context, calls } = fixture({ detail });
    await handleNotificationOpen(context);
    assert.deepEqual(calls, [
      { method: notificationOpenedRpc.name, input: { eventId } },
      { method: eventDetailRpc.name, input: { eventId } },
      expected,
    ]);
  }
});

test("a tap while reconnecting still opens the details screen with the original ID", async () => {
  const { context, calls } = fixture({ openedFails: true });
  await handleNotificationOpen(context);
  assert.deepEqual(calls.at(-1), { screen: { screenId: "event-detail", params: { eventId } } });
});
