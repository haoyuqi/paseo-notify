import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test, type TestContext } from "node:test";
import { act, createElement, type ReactElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import ts from "typescript";
import type { PluginScreenProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { handlers, publish, setLocale } from "./client-host.ts";

// Resolve only the host imports and the extensionless paths used by the
// client bundle. The server and RPC contracts keep their real implementations.
const host = new URL("./client-host.ts", import.meta.url).href;
const client = new URL("../client/", import.meta.url).href;
const entry = new URL("../index.client.tsx", import.meta.url).href;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL && (context.parentURL === entry || context.parentURL.startsWith(client))) {
      if (["react-native", "@getpaseo/plugin/client", "@getpaseo/plugin/client/ui"].includes(specifier)) {
        return { url: host, shortCircuit: true };
      }
      if (specifier.startsWith(".") && !specifier.endsWith(".ts")) {
        specifier += existsSync(new URL(specifier + ".ts", context.parentURL)) ? ".ts" : ".tsx";
      }
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url !== entry && !(url.startsWith(client) && url.endsWith(".tsx"))) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      fileName: url,
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});
const { NotificationListScreen } = await import("../client/notification-list.tsx");
const { EventDetailScreen } = await import("../client/event-detail.tsx");
const { NotificationsSidebarItem } = await import("../client/notifications-sidebar-item.tsx");
const { default: contribute } = await import("../index.client.tsx");
hooks.deregister();

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const summary = { epoch: "test", revision: 1, unreadCount: 1, hasCriticalUnread: false };
const event = {
  id: "00000000-0000-4000-8000-000000000001", source: "fixture", title: "Test report",
  severity: "info", unread: true, sensitive: true, status: "accepted", inboxVersion: 4,
  clickBehavior: "conversation", conversationId: null, inboxAt: "2025-01-01T00:00:00Z",
};

function screenProps() {
  return {
    theme: { colors: {} }, layout: { compact: true }, host: { id: "first" },
    params: { eventId: event.id },
  } as unknown as PluginScreenProps;
}

async function render(t: TestContext, element: ReactElement) {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(element); });
  t.after(async () => {
    await act(async () => tree.unmount());
    handlers.clear();
  });
  return tree;
}

test("sensitive previews stay out of rows and accessibility labels, and inline reads do not navigate", async (t) => {
  const update = t.mock.fn(async (_input: unknown) => ({ updated: true, summary }));
  handlers.set("event.set-unread", update);
  handlers.set("event.list", async () => ({
    items: [{ ...event, bodyPreview: "hidden fixture" }], summary, nextCursor: null,
  }));
  const openScreen = t.mock.fn();
  const tree = await render(t, createElement(NotificationListScreen, { ...screenProps(), openScreen }));
  const output = JSON.stringify(tree.toJSON());
  assert.doesNotMatch(output, /hidden fixture/);
  assert.match(output, /Sensitive content/);
  const control = tree.root.findByProps({ accessibilityLabel: "Mark read, Test report" });
  await act(async () => control.props.onPress());
  assert.deepEqual(update.mock.calls.map(call => call.arguments[0]), [
    { eventId: event.id, unread: false, expectedInboxVersion: 4 },
  ]);
  assert.equal(openScreen.mock.callCount(), 0);
});

test("pending searches hide bulk actions and never carry over to another host", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const list = t.mock.fn(async (_input: unknown) => ({ items: [event], summary, nextCursor: null }));
  handlers.set("event.list", list);
  const props = screenProps();
  const tree = await render(t, createElement(NotificationListScreen, props));
  assert.match(JSON.stringify(tree.toJSON()), /Mark all read/);
  await act(async () => tree.root.findByType("input").props.onChangeText("sample"));
  assert.doesNotMatch(JSON.stringify(tree.toJSON()), /Mark all read/);
  await act(async () => { t.mock.timers.tick(300); });
  assert.equal(list.mock.callCount(), 2);
  assert.match(JSON.stringify(tree.toJSON()), /Mark all matches read/);
  await act(async () => tree.update(createElement(NotificationListScreen, {
    ...props, host: { ...props.host, id: "second" },
  })));
  assert.equal(tree.root.findByType("input").props.value, "");
  assert.deepEqual(list.mock.calls.map(call => (call.arguments[0] as { query?: string }).query),
    [undefined, "sample", undefined]);
});

test("details require explicit confirmation before sharing with an agent", async (t) => {
  const start = t.mock.fn(async (_input: unknown) => ({ conversationId: "linked" }));
  const openAgent = t.mock.fn();
  handlers.set("event.detail-v2", async () => ({ ok: true, event: {
    ...event, body: "Synthetic body", occurredAt: event.inboxAt, tags: [], attachments: [],
  } }));
  handlers.set("event.opened-v2", async () => ({ opened: true }));
  handlers.set("event.start-conversation", start);
  const props = screenProps();
  const tree = await render(t, createElement(EventDetailScreen, {
    ...props, navigation: { ...props.navigation!, openAgent },
  }));
  async function press(label: string) {
    const button = tree.root.findAllByType("button").find(node =>
      node.findAllByType("span").some(text => text.children.includes(label)));
    assert.ok(button, label);
    await act(async () => button.props.onPress());
  }
  await press("Cancel");
  await press("Start conversation");
  assert.equal(start.mock.callCount(), 0);
  await press("Confirm and start");
  assert.deepEqual(start.mock.calls[0].arguments, [{ eventId: event.id, confirmed: true, locale: "en" }]);
  assert.deepEqual(openAgent.mock.calls[0].arguments, [{ agentId: "linked" }]);
});

test("details forward canonicalized client locale and omit invalid host locales", async (t) => {
  const start = t.mock.fn(async (_input: unknown) => ({ conversationId: "linked" }));
  handlers.set("event.detail-v2", async () => ({ ok: true, event: {
    ...event, body: "Synthetic body", occurredAt: event.inboxAt, tags: [], attachments: [],
  } }));
  handlers.set("event.opened-v2", async () => ({ opened: true }));
  handlers.set("event.start-conversation", start);
  t.after(() => setLocale("en"));

  setLocale("zh-cn");
  const props = screenProps();
  const zhTree = await render(t, createElement(EventDetailScreen, props));
  const zhConfirm = zhTree.root.findAllByType("button").find(node =>
    node.findAllByType("span").some(text => text.children.includes("Confirm and start")));
  assert.ok(zhConfirm);
  await act(async () => zhConfirm.props.onPress());
  assert.deepEqual(start.mock.calls[0].arguments, [{ eventId: event.id, confirmed: true, locale: "zh-CN" }]);

  setLocale("not_a_valid_locale\noverride");
  const badTree = await render(t, createElement(EventDetailScreen, props));
  const badConfirm = badTree.root.findAllByType("button").find(node =>
    node.findAllByType("span").some(text => text.children.includes("Confirm and start")));
  assert.ok(badConfirm);
  await act(async () => badConfirm.props.onPress());
  assert.deepEqual(start.mock.calls[1].arguments, [{ eventId: event.id, confirmed: true }]);
});

test("sidebar ignores older revisions and resets its badge after daemon restart", async (t) => {
  handlers.set("event.inbox-summary", async () => ({ ...summary, unreadCount: 125 }));
  const tree = await render(t, createElement(NotificationsSidebarItem,
    screenProps() as unknown as PluginSidebarItemProps));
  assert.deepEqual(tree.root.findByType("span").children, ["99+"]);
  await act(async () => publish({ ...summary, revision: 0, unreadCount: 0 }));
  assert.deepEqual(tree.root.findByType("span").children, ["99+"]);
  await act(async () => publish({ ...summary, epoch: "restart", revision: 0, unreadCount: 0 }));
  assert.equal(tree.root.findAllByType("span").length, 0);
});

test("failed detail lookups never acknowledge a notification", async (t) => {
  const acknowledge = t.mock.fn(async () => ({ opened: true }));
  handlers.set("event.detail-v2", async () => ({ ok: false, reason: "not_found" }));
  handlers.set("event.opened-v2", acknowledge);
  const tree = await render(t, createElement(EventDetailScreen, screenProps()));
  assert.match(JSON.stringify(tree.toJSON()), /Notification not found/);
  assert.equal(acknowledge.mock.callCount(), 0);
});

test("a linked row reopens the existing conversation and sends the displayed version", async (t) => {
  const acknowledge = t.mock.fn(async (_input: unknown) => ({ opened: true }));
  const openAgent = t.mock.fn();
  const openScreen = t.mock.fn();
  handlers.set("event.list", async () => ({
    items: [{ ...event, conversationId: "linked" }], summary, nextCursor: null,
  }));
  handlers.set("event.opened-v2", acknowledge);
  const props = screenProps();
  const tree = await render(t, createElement(NotificationListScreen, {
    ...props, openScreen, navigation: { ...props.navigation!, openAgent },
  }));
  const row = tree.root.findByType("main").find(node =>
    node.type === "button" && node.props.accessibilityLabel?.startsWith("Unread, Test report"));
  await act(async () => row.props.onPress());
  assert.deepEqual(openAgent.mock.calls[0].arguments, [{ agentId: "linked" }]);
  assert.equal(openScreen.mock.callCount(), 0);
  assert.deepEqual(acknowledge.mock.calls[0].arguments, [{ eventId: event.id, expectedInboxVersion: 4 }]);
});

test("the command center opens the registered inbox and every registration is disposed", () => {
  const screens = new Map<string, unknown>();
  const disposers: Array<() => void> = [];
  let action!: { id: string; run: (context: { openScreen: (data: unknown) => void }) => void };
  let actionId!: string;
  function register() {
    const dispose = () => disposers.splice(disposers.indexOf(dispose), 1);
    disposers.push(dispose);
    return dispose;
  }
  const cleanup = contribute({
    addScreen(screen: { id: string; Component: unknown }) {
      screens.set(screen.id, screen.Component);
      return register();
    },
    addAction(value: typeof action) { action = value; return register(); },
    addCommandCenterItem(item: { action: string }) { actionId = item.action; return register(); },
    addSidebarHeaderItem: register,
    onNotificationOpen: register,
  } as unknown as Parameters<typeof contribute>[0]);
  assert.equal(action.id, actionId);
  assert.equal(screens.get("notifications"), NotificationListScreen);
  assert.equal(screens.get("event-detail"), EventDetailScreen);
  const opened: unknown[] = [];
  action.run({ openScreen: data => opened.push(data) });
  assert.deepEqual(opened, [{ screenId: "notifications" }]);
  assert.equal(disposers.length, 6);
  cleanup();
  assert.equal(disposers.length, 0);
});

test("mobile details assemble image chunks and avoid downloading unsupported PDFs", async (t) => {
  handlers.set("event.detail-v2", async () => ({ ok: true, event: {
    ...event, body: "Synthetic body", occurredAt: event.inboxAt, tags: [], status: "opened", unread: false,
    attachments: [
      { name: "test.png", mime: "image/png", size: 4 },
      { name: "test.pdf", mime: "application/pdf", size: 4 },
    ],
  } }));
  const chunk = t.mock.fn(async (input: unknown) => {
    const done = (input as { offset: number }).offset === 3;
    return { base64: done ? "ZA==" : "YWJj", done };
  });
  handlers.set("event.attachment-chunk", chunk);
  const props = screenProps();
  const tree = await render(t, createElement(EventDetailScreen, {
    ...props, layout: { ...props.layout, platform: "ios" },
  }));
  assert.deepEqual(chunk.mock.calls.map(call => call.arguments[0]), [
    { eventId: event.id, attachmentIndex: 0, offset: 0 },
    { eventId: event.id, attachmentIndex: 0, offset: 3 },
  ]);
  assert.equal(tree.root.findByType("img").props.source.uri, "data:image/png;base64,YWJjZA==");
  assert.match(JSON.stringify(tree.toJSON()), /PDF preview is unavailable/);
});
