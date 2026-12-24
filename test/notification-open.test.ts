import assert from "node:assert/strict";
import { test } from "node:test";
import { handleNotificationOpen } from "../client/notification-open.ts";

const eventId = "cbd25d42-586a-4162-9f62-65713c35225b";

function fixture(options: { missingId?: boolean } = {}) {
  type Context = Parameters<typeof handleNotificationOpen>[0];
  const calls: unknown[] = [];
  const rpc = (async (contract: { name: string }, input: unknown) => {
    calls.push({ method: contract.name, input });
    throw new Error("handleNotificationOpen should not call RPCs before opening event-detail");
  }) as Context["rpc"];
  const context: Context = {
    event: {
      type: "opened",
      notificationId: "transport-id",
      data: options.missingId ? undefined : { notificationId: eventId },
    },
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

test("notification taps always open the detail screen without prematurely marking opened or auto-jumping to an agent", async () => {
  const { context, calls } = fixture();
  await handleNotificationOpen(context);
  assert.deepEqual(calls, [
    { screen: { screenId: "event-detail", params: { eventId } } },
  ]);
});
