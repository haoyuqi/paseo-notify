import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test, type TestContext } from "node:test";
import { act, createElement, type ReactElement } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import ts from "typescript";
import type { PluginScreenProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { handlers, publish, setHosts, setLocale } from "./client-host.ts";

// Resolve only the host imports and the extensionless paths used by the
// client bundle. The server and RPC contracts keep their real implementations.
const host = new URL("./client-host.ts", import.meta.url).href;
const hostOverride = new URL("./client-host.ts?override=1", import.meta.url).href;
const client = new URL("../client/", import.meta.url).href;
const entry = new URL("../index.client.tsx", import.meta.url).href;
let subscriptionStatus: "open" | "closed" | "error" = "open";
Object.assign(globalThis, { __getTestSubscriptionStatus: () => subscriptionStatus });
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL && (context.parentURL === entry || context.parentURL.startsWith(client))) {
      if (["react-native", "@getpaseo/plugin/client", "@getpaseo/plugin/client/ui"].includes(specifier)) {
        return { url: hostOverride, shortCircuit: true };
      }
      if (specifier.startsWith(".") && !specifier.endsWith(".ts")) {
        specifier += existsSync(new URL(specifier + ".ts", context.parentURL)) ? ".ts" : ".tsx";
      }
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === hostOverride) {
      return {
        format: "module",
        source: `export * from ${JSON.stringify(host)};\nimport { useSubscription as baseUseSubscription } from ${JSON.stringify(host)};\nexport function useSubscription(contract, input, onUpdate) {\n  const state = baseUseSubscription(contract, input, onUpdate);\n  return { ...state, status: globalThis.__getTestSubscriptionStatus() };\n}\n`,
        shortCircuit: true,
      };
    }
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
  attachmentCount: 0,
};
const secondEvent = {
  ...event,
  id: "00000000-0000-4000-8000-000000000002",
  source: "ci",
  title: "Build finished",
  bodyPreview: "Synthetic build preview",
  severity: "error",
  sensitive: false,
  inboxVersion: 7,
  clickBehavior: "details",
  attachmentCount: 1,
};

function screenProps(overrides: {
  compact?: boolean;
  platform?: "ios" | "android" | "web";
  hostId?: string;
  eventId?: string;
  colors?: Partial<PluginScreenProps["theme"]["colors"]>;
} = {}) {
  return {
    theme: { colors: overrides.colors ?? {} },
    layout: { compact: overrides.compact ?? true, platform: overrides.platform ?? "web" },
    host: { id: overrides.hostId ?? "first" },
    params: { eventId: overrides.eventId ?? event.id },
    openScreen: () => undefined,
  } as unknown as PluginScreenProps;
}

async function render(t: TestContext, element: ReactElement) {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(element); });
  t.after(async () => {
    await act(async () => tree.unmount());
    handlers.clear();
    setHosts([]);
    subscriptionStatus = "open";
  });
  return tree;
}

function findButtonByText(root: ReactTestInstance, label: string) {
  return root.findAllByType("button").find((node) =>
    node.findAllByType("span").some((text) => text.children.join("").includes(label)));
}

test("sensitive previews stay redacted and removed controls stay absent from rows and header", async (t) => {
  handlers.set("event.list", async () => ({
    items: [{ ...event, bodyPreview: "hidden fixture" }],
    summary,
    nextCursor: null,
  }));
  const tree = await render(t, createElement(NotificationListScreen, screenProps()));
  const output = JSON.stringify(tree.toJSON());
  assert.doesNotMatch(output, /hidden fixture/);
  assert.match(output, /Sensitive content/);
  assert.doesNotMatch(output, /Mark read/);
  assert.doesNotMatch(output, /Mark unread/);
  assert.doesNotMatch(output, /Mark all read/);
  assert.doesNotMatch(output, /Unread \(/);
});

test("wide-screen split-pane never auto-marks unread on initial load and omits density switcher", async (t) => {
  const detailCalls: unknown[] = [];
  const openCalls: unknown[] = [];
  handlers.set("event.list", async () => ({
    items: [secondEvent],
    summary,
    nextCursor: null,
  }));
  handlers.set("event.detail-v2", async (input) => {
    detailCalls.push(input);
    return {
      ok: true,
      event: {
        ...secondEvent,
        body: "Synthetic build body",
        occurredAt: secondEvent.inboxAt,
        tags: ["hidden-tag"],
        attachments: [],
      },
    };
  });
  handlers.set("event.opened-v2", async (input) => {
    openCalls.push(input);
    return { opened: true, unread: false, inboxVersion: 8 };
  });

  const openScreen = t.mock.fn();
  const tree = await render(t, createElement(NotificationListScreen, {
    ...screenProps({ compact: false }),
    openScreen,
  }));

  // Wide screen starts with split-pane prompt, preview snippet visible, no switcher, and zero detail/opened RPCs.
  let output = JSON.stringify(tree.toJSON());
  assert.match(output, /Synthetic build preview/);
  assert.match(output, /Select a notification to view details/);
  assert.doesNotMatch(output, /Inbox layout/);
  assert.doesNotMatch(output, /Compact/);
  assert.equal(detailCalls.length, 0);
  assert.equal(openCalls.length, 0);

  // Clicking a row in wide split-pane opens it in the embedded right pane without openScreen.
  const row = tree.root.findByType("main").find((node) =>
    node.type === "button" && node.props.accessibilityLabel?.includes("Build finished"));
  await act(async () => row.props.onPress());
  output = JSON.stringify(tree.toJSON());
  assert.match(output, /Synthetic build body/);
  assert.doesNotMatch(output, /hidden-tag/);
  assert.doesNotMatch(output, /Mark as unread/);
  assert.equal(openScreen.mock.callCount(), 0);
  assert.deepEqual(detailCalls, [{ eventId: secondEvent.id }]);
  assert.deepEqual(openCalls, [{ eventId: secondEvent.id, expectedInboxVersion: 7 }]);
});

test("unread tab retains opened notifications in-place across live refreshes until tab or filter changes", async (t) => {
  let serverUnreadItems = [secondEvent];
  handlers.set("event.list", async (input) => {
    const req = input as { filter?: string };
    return {
      items: req.filter === "unread" ? serverUnreadItems : [{ ...secondEvent, unread: false, status: "opened", inboxVersion: 8 }],
      summary: { ...summary, revision: serverUnreadItems.length === 0 ? 2 : 1, unreadCount: serverUnreadItems.length },
      nextCursor: null,
    };
  });
  handlers.set("event.detail-v2", async () => ({
    ok: true,
    event: {
      ...secondEvent,
      body: "Retained detail body",
      occurredAt: secondEvent.inboxAt,
      tags: [],
      attachments: [],
    },
  }));
  handlers.set("event.opened-v2", async () => {
    serverUnreadItems = [];
    return { opened: true, unread: false, inboxVersion: 8 };
  });

  const tree = await render(t, createElement(NotificationListScreen, screenProps({ compact: false })));
  const unreadRow = tree.root.findByType("main").find((node) =>
    node.type === "button" && node.props.accessibilityLabel?.startsWith("Unread, Build finished"));
  await act(async () => unreadRow.props.onPress());

  // Live refresh arrives with empty server unread list: item stays visible in-place as read.
  await act(async () => publish({ ...summary, revision: 2, unreadCount: 0 }));
  const retainedRow = tree.root.findAllByType("main")[0].find((node) =>
    node.type === "button" && node.props.accessibilityLabel?.includes("Build finished"));
  assert.ok(!retainedRow.props.accessibilityLabel.startsWith("Unread,"), "retained row should render as read");
  assert.match(JSON.stringify(tree.toJSON()), /Retained detail body/);

  // Switching All -> Unread clears session-retained read items and shows empty unread state without a View all button.
  const allTab = findButtonByText(tree.root, "All");
  assert.ok(allTab);
  await act(async () => allTab.props.onPress());
  const unreadTab = findButtonByText(tree.root, "Unread");
  assert.ok(unreadTab);
  await act(async () => unreadTab.props.onPress());
  const emptyOutput = JSON.stringify(tree.toJSON());
  assert.match(emptyOutput, /No unread notifications/);
  assert.doesNotMatch(emptyOutput, /View all notifications/);
});

test("reopening the currently selected notification reloads details and acknowledges newer unread versions", async (t) => {
  let version = 7;
  const detailCalls: unknown[] = [];
  const openedCalls: unknown[] = [];

  handlers.set("event.list", async () => ({
    items: [{ ...secondEvent, unread: true, inboxVersion: version }],
    summary: { ...summary, revision: version },
    nextCursor: null,
  }));
  handlers.set("event.detail-v2", async (input) => {
    detailCalls.push(input);
    return {
      ok: true,
      event: {
        ...secondEvent,
        unread: true,
        inboxVersion: version,
        body: `Detail body v${version}`,
        occurredAt: secondEvent.inboxAt,
        tags: [],
        attachments: [],
      },
    };
  });
  handlers.set("event.opened-v2", async (input) => {
    openedCalls.push(input);
    return { opened: true, unread: false, inboxVersion: version + 1 };
  });

  const tree = await render(t, createElement(NotificationListScreen, screenProps({ compact: false })));
  const firstClickRow = tree.root.findAllByType("main")[0].find((node) =>
    node.type === "button" && node.props.accessibilityLabel?.includes("Build finished"));
  await act(async () => firstClickRow.props.onPress());
  assert.equal(detailCalls.length, 1);
  assert.deepEqual(openedCalls, [{ eventId: secondEvent.id, expectedInboxVersion: 7 }]);

  // Another client marks the same notification unread again at a newer inboxVersion.
  version = 9;
  await act(async () => publish({ ...summary, revision: 9, unreadCount: 1 }));

  // Re-clicking the already-selected row must reload detail and acknowledge the newer version.
  const secondClickRow = tree.root.findAllByType("main")[0].find((node) =>
    node.type === "button" && node.props.accessibilityLabel?.includes("Build finished"));
  await act(async () => secondClickRow.props.onPress());
  assert.equal(detailCalls.length, 2);
  assert.match(JSON.stringify(tree.toJSON()), /Detail body v9/);
  assert.deepEqual(openedCalls, [
    { eventId: secondEvent.id, expectedInboxVersion: 7 },
    { eventId: secondEvent.id, expectedInboxVersion: 9 },
  ]);
});

test("delayed read acknowledgments from a previous filter session do not leak into a new unread filter session", async (t) => {
  let serverUnreadItems = [secondEvent];
  let resolveOpened!: (value: unknown) => void;
  const openedPromise = new Promise((resolve) => { resolveOpened = resolve; });

  handlers.set("event.list", async (input) => {
    const req = input as { filter?: string };
    return {
      items: req.filter === "unread" ? serverUnreadItems : [{ ...secondEvent, unread: false, status: "opened", inboxVersion: 8 }],
      summary: { ...summary, unreadCount: serverUnreadItems.length },
      nextCursor: null,
    };
  });
  handlers.set("event.detail-v2", async () => ({
    ok: true,
    event: {
      ...secondEvent,
      body: "Delayed ack body",
      occurredAt: secondEvent.inboxAt,
      tags: [],
      attachments: [],
    },
  }));
  handlers.set("event.opened-v2", async () => openedPromise);

  const tree = await render(t, createElement(NotificationListScreen, screenProps({ compact: false })));
  const unreadRow = tree.root.findAllByType("main")[0].find((node) =>
    node.type === "button" && node.props.accessibilityLabel?.startsWith("Unread, Build finished"));
  await act(async () => { unreadRow.props.onPress(); });

  // Before event.opened-v2 resolves, switch All -> Unread (new filter session where Unread is empty).
  serverUnreadItems = [];
  const allTab = findButtonByText(tree.root, "All");
  assert.ok(allTab);
  await act(async () => allTab.props.onPress());
  const unreadTab = findButtonByText(tree.root, "Unread");
  assert.ok(unreadTab);
  await act(async () => unreadTab.props.onPress());
  assert.match(JSON.stringify(tree.toJSON()), /No unread notifications/);

  // Now resolve the delayed event.opened-v2 from the prior filter session.
  await act(async () => {
    resolveOpened({ opened: true, unread: false, inboxVersion: 8 });
    await Promise.resolve();
  });

  // The new Unread filter session must remain empty (no leaked retained row).
  const listPane = tree.root.findAllByType("main")[0];
  assert.ok(listPane.findAllByType("span").some((text) => text.children.join("").includes("No unread notifications")));
  assert.equal(
    listPane.findAllByType("button").filter((node) => node.props.accessibilityLabel?.includes("Build finished")).length,
    0,
  );
});

test("narrow screens open detail in-place, return to origin inbox state, and preserve selection across 820px", async (t) => {
  handlers.set("event.list", async () => ({
    items: [secondEvent],
    summary,
    nextCursor: null,
  }));
  handlers.set("event.detail-v2", async () => ({
    ok: true,
    event: {
      ...secondEvent,
      body: "Responsive body",
      occurredAt: secondEvent.inboxAt,
      tags: [],
      attachments: [],
    },
  }));
  handlers.set("event.opened-v2", async () => ({ opened: true, unread: false, inboxVersion: 8 }));

  const openScreen = t.mock.fn();
  const tree = await render(t, createElement(NotificationListScreen, {
    ...screenProps({ compact: true }),
    openScreen,
  }));

  // Narrow screen (720px <= 820): switch to All tab, open notification in-place without openScreen.
  const shell = tree.root.findByType("section");
  await act(async () => shell.props.onLayout({ nativeEvent: { layout: { width: 720 } } }));
  const allTab = findButtonByText(tree.root, "All");
  assert.ok(allTab);
  await act(async () => allTab.props.onPress());

  const narrowRow = tree.root.findByType("main").find((node) =>
    node.type === "button" && node.props.accessibilityLabel?.includes("Build finished"));
  await act(async () => narrowRow.props.onPress());
  assert.equal(openScreen.mock.callCount(), 0);
  assert.match(JSON.stringify(tree.toJSON()), /Responsive body/);

  // Back to list returns to the exact origin Inbox state (still on All tab, no openScreen).
  const backButton = findButtonByText(tree.root, "Back to list");
  assert.ok(backButton);
  await act(async () => backButton.props.onPress());
  assert.equal(openScreen.mock.callCount(), 0);
  const allTabAfterBack = findButtonByText(tree.root, "All");
  assert.equal(allTabAfterBack?.props.accessibilityState?.selected, true);

  // Re-open on narrow screen, then widen past 820px -> selection stays open in split-pane.
  const rowAgain = tree.root.findByType("main").find((node) =>
    node.type === "button" && node.props.accessibilityLabel?.includes("Build finished"));
  await act(async () => rowAgain.props.onPress());
  await act(async () => shell.props.onLayout({ nativeEvent: { layout: { width: 1100 } } }));
  const wideOutput = JSON.stringify(tree.toJSON());
  assert.match(wideOutput, /Responsive body/);
  assert.match(wideOutput, /Build finished/);
});

test("switching selection in wide reader discards stale detail responses and skips stale opened calls", async (t) => {
  let resolveFirst!: (value: unknown) => void;
  const firstPromise = new Promise((resolve) => { resolveFirst = resolve; });
  const openedCalls: unknown[] = [];

  handlers.set("event.list", async () => ({
    items: [event, secondEvent],
    summary: { ...summary, unreadCount: 2 },
    nextCursor: null,
  }));
  handlers.set("event.detail-v2", async (input) => {
    const { eventId } = input as { eventId: string };
    if (eventId === event.id) return firstPromise;
    return {
      ok: true,
      event: {
        ...secondEvent,
        body: "Second event body",
        occurredAt: secondEvent.inboxAt,
        tags: [],
        attachments: [],
      },
    };
  });
  handlers.set("event.opened-v2", async (input) => {
    openedCalls.push(input);
    return { opened: true, unread: false, inboxVersion: 8 };
  });

  const tree = await render(t, createElement(NotificationListScreen, screenProps({ compact: false })));
  const rows = tree.root.findByType("main").findAllByType("button");
  const firstRow = rows.find((node) => node.props.accessibilityLabel?.includes("Test report"));
  const secondRow = rows.find((node) => node.props.accessibilityLabel?.includes("Build finished"));
  assert.ok(firstRow && secondRow);

  // Select first (slow), then immediately switch to second (fast).
  await act(async () => { firstRow.props.onPress(); });
  await act(async () => { secondRow.props.onPress(); });
  assert.match(JSON.stringify(tree.toJSON()), /Second event body/);

  // Now resolve the stale first response — it must not overwrite the second detail or mark first opened.
  await act(async () => {
    resolveFirst({
      ok: true,
      event: {
        ...event,
        body: "Stale first body",
        occurredAt: event.inboxAt,
        tags: [],
        attachments: [],
      },
    });
    await Promise.resolve();
  });
  const output = JSON.stringify(tree.toJSON());
  assert.match(output, /Second event body/);
  assert.doesNotMatch(output, /Stale first body/);
  assert.deepEqual(openedCalls, [{ eventId: secondEvent.id, expectedInboxVersion: 7 }]);
});

test("filters, debounced search, pagination, live updates, and host reset work together", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const listCalls: Array<Record<string, unknown>> = [];
  const firstPageItems = Array.from({ length: 30 }, (_, index) => ({
    ...event,
    id: `00000000-0000-4000-8000-${String(index + 10).padStart(12, "0")}`,
    title: `Report ${index + 1}`,
  }));
  handlers.set("event.list", async (input) => {
    const req = input as Record<string, unknown>;
    listCalls.push(req);
    if (req.cursor) {
      return { items: [secondEvent], summary, nextCursor: null };
    }
    const last = firstPageItems.at(-1)!;
    return {
      items: firstPageItems,
      summary,
      nextCursor: { inboxAt: last.inboxAt, id: last.id },
      sources: ["fixture", "ci"],
    };
  });

  const props = screenProps();
  const tree = await render(t, createElement(NotificationListScreen, props));
  assert.equal(listCalls[0].filter, "unread");

  // Pagination via Load more appends the second page.
  const loadMore = findButtonByText(tree.root, "Load more");
  assert.ok(loadMore);
  await act(async () => loadMore.props.onPress());
  assert.match(JSON.stringify(tree.toJSON()), /Build finished/);

  // Switch to All tab.
  const allTab = findButtonByText(tree.root, "All");
  assert.ok(allTab);
  await act(async () => allTab.props.onPress());
  assert.equal(listCalls.at(-1)?.filter, "all");

  // Severity filter.
  const sevButton = tree.root.findByProps({ accessibilityLabel: "Severity filter, All levels" });
  await act(async () => sevButton.props.onPress());
  const errorOption = findButtonByText(tree.root, "Error");
  assert.ok(errorOption);
  await act(async () => errorOption.props.onPress());
  assert.equal(listCalls.at(-1)?.severity, "error");

  // Source filter via FlatList.
  const sourceButton = tree.root.findByProps({ accessibilityLabel: "Source: All sources" });
  await act(async () => sourceButton.props.onPress());
  const ciOption = findButtonByText(tree.root, "ci");
  assert.ok(ciOption);
  await act(async () => ciOption.props.onPress());
  assert.equal(listCalls.at(-1)?.source, "ci");

  // Debounced search.
  const countBeforeSearch = listCalls.length;
  await act(async () => tree.root.findByType("input").props.onChangeText("sample"));
  assert.equal(listCalls.length, countBeforeSearch);
  await act(async () => { t.mock.timers.tick(300); });
  assert.equal(listCalls.at(-1)?.query, "sample");

  // Live update with newer revision triggers refresh.
  const countBeforeLive = listCalls.length;
  await act(async () => publish({ ...summary, revision: 2, unreadCount: 2 }));
  assert.equal(listCalls.length, countBeforeLive + 1);

  // Host switch clears search and resets filters.
  await act(async () => tree.update(createElement(NotificationListScreen, {
    ...props,
    host: { ...props.host, id: "second" },
  })));
  assert.equal(tree.root.findByType("input").props.value, "");
  assert.equal(listCalls.at(-1)?.query, undefined);
  assert.equal(listCalls.at(-1)?.filter, "unread");
});

test("attachment sharing requires fresh consent after cancel or failed verification", async (t) => {
  const start = t.mock.fn(async (input: unknown) =>
    input && typeof input === "object" && "includeAttachments" in input
      ? { error: "attachments_unavailable" }
      : { conversationId: "linked" });
  handlers.set("event.detail-v2", async () => ({
    ok: true,
    event: {
      ...event, body: "Synthetic body", occurredAt: event.inboxAt, tags: [],
      attachments: [{ name: "sample.pdf", mime: "application/pdf", size: 1024 }],
    },
  }));
  handlers.set("event.opened-v2", async () => ({ opened: true }));
  handlers.set("event.start-conversation", start);
  const tree = await render(t, createElement(EventDetailScreen, screenProps()));
  async function press(label: string) {
    const button = findButtonByText(tree.root, label);
    assert.ok(button);
    await act(async () => button.props.onPress());
  }
  const checkbox = () => tree.root.findByProps({ accessibilityRole: "checkbox" });
  await press("Start conversation");
  assert.match(checkbox().props.accessibilityLabel, /Share attachment paths/);
  assert.equal(checkbox().props.accessibilityState.checked, false);
  await act(async () => checkbox().props.onPress());
  await press("Cancel");
  assert.equal(start.mock.callCount(), 0);
  await press("Start conversation");
  assert.equal(checkbox().props.accessibilityState.checked, false);
  await act(async () => checkbox().props.onPress());
  await press("Confirm and start");
  assert.deepEqual(start.mock.calls[0].arguments, [{
    eventId: event.id, confirmed: true, locale: "en", includeAttachments: true,
  }]);
  assert.match(JSON.stringify(tree.toJSON()), /Attachments could not be shared/);
  await press("Start conversation");
  assert.equal(checkbox().props.accessibilityState.checked, false);
  await press("Confirm and start");
  assert.deepEqual(start.mock.calls[1].arguments, [{ eventId: event.id, confirmed: true, locale: "en" }]);
  assert.doesNotMatch(JSON.stringify(tree.toJSON()), /Attachments could not be shared/);
});

test("details require explicit confirmation before sharing with an agent and support back navigation", async (t) => {
  const start = t.mock.fn(async (_input: unknown) => ({ conversationId: "linked" }));
  const openAgent = t.mock.fn();
  const openScreen = t.mock.fn();
  handlers.set("event.detail-v2", async () => ({
    ok: true,
    event: {
      ...event,
      body: "Synthetic body",
      occurredAt: event.inboxAt,
      tags: ["internal-tag"],
      attachments: [],
    },
  }));
  handlers.set("event.opened-v2", async () => ({ opened: true }));
  handlers.set("event.start-conversation", start);
  const props = screenProps();
  const tree = await render(t, createElement(EventDetailScreen, {
    ...props,
    openScreen,
    navigation: { ...props.navigation!, openAgent },
  }));

  // Tags and manual Mark as unread are removed from detail view.
  const output = JSON.stringify(tree.toJSON());
  assert.doesNotMatch(output, /internal-tag/);
  assert.doesNotMatch(output, /Mark as unread/);

  async function press(label: string) {
    const button = findButtonByText(tree.root, label);
    assert.ok(button, label);
    await act(async () => button.props.onPress());
  }

  // Starts collapsed -> open confirmation -> Cancel -> reopen -> Confirm and start.
  await press("Start conversation");
  await press("Cancel");
  assert.equal(start.mock.callCount(), 0);
  await press("Start conversation");
  await press("Confirm and start");
  assert.deepEqual(start.mock.calls[0].arguments, [{ eventId: event.id, confirmed: true, locale: "en" }]);
  assert.deepEqual(openAgent.mock.calls[0].arguments, [{ agentId: "linked" }]);

  // After creation, the action switches to reusing the existing conversation.
  await press("Open conversation");
  assert.equal(openAgent.mock.callCount(), 2);

  // Back to list navigates back to notifications screen.
  await press("Back to list");
  assert.deepEqual(openScreen.mock.calls[0].arguments, [{ screenId: "notifications" }]);
});

test("details forward canonicalized client locale and omit invalid host locales", async (t) => {
  const start = t.mock.fn(async (_input: unknown) => ({ conversationId: "linked" }));
  handlers.set("event.detail-v2", async () => ({
    ok: true,
    event: {
      ...event,
      body: "Synthetic body",
      occurredAt: event.inboxAt,
      tags: [],
      attachments: [],
    },
  }));
  handlers.set("event.opened-v2", async () => ({ opened: true }));
  handlers.set("event.start-conversation", start);
  t.after(() => setLocale("en"));

  setLocale("zh-cn");
  const props = screenProps();
  const zhTree = await render(t, createElement(EventDetailScreen, props));
  const zhStart = findButtonByText(zhTree.root, "Start conversation");
  assert.ok(zhStart);
  await act(async () => zhStart.props.onPress());
  const zhConfirm = findButtonByText(zhTree.root, "Confirm and start");
  assert.ok(zhConfirm);
  await act(async () => zhConfirm.props.onPress());
  assert.deepEqual(start.mock.calls[0].arguments, [{ eventId: event.id, confirmed: true, locale: "zh-CN" }]);

  setLocale("not_a_valid_locale\noverride");
  const badTree = await render(t, createElement(EventDetailScreen, props));
  const badStart = findButtonByText(badTree.root, "Start conversation");
  assert.ok(badStart);
  await act(async () => badStart.props.onPress());
  const badConfirm = findButtonByText(badTree.root, "Confirm and start");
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

test("failed detail lookups never acknowledge a notification and recoverable errors support retry", async (t) => {
  const acknowledge = t.mock.fn(async () => ({ opened: true }));
  handlers.set("event.detail-v2", async () => ({ ok: false, reason: "not_found" }));
  handlers.set("event.opened-v2", acknowledge);
  const notFoundTree = await render(t, createElement(EventDetailScreen, screenProps()));
  assert.match(JSON.stringify(notFoundTree.toJSON()), /Notification not found/);
  assert.equal(acknowledge.mock.callCount(), 0);

  // Transient error shows Retry button and recovers when retried.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  handlers.set("event.detail-v2", async () => {
    attempts += 1;
    if (attempts <= 4) throw new Error("Offline");
    return {
      ok: true,
      event: {
        ...event,
        body: "Recovered detail body",
        occurredAt: event.inboxAt,
        tags: [],
        attachments: [],
      },
    };
  });
  let retryTree!: ReactTestRenderer;
  await act(async () => {
    retryTree = create(createElement(EventDetailScreen, screenProps()));
  });
  t.after(async () => {
    await act(async () => retryTree.unmount());
  });
  // Advance bounded retry timers so initial load surfaces the error state.
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      t.mock.timers.tick(5000);
      await Promise.resolve();
    });
  }
  assert.match(JSON.stringify(retryTree.toJSON()), /could not be opened/);
  assert.equal(acknowledge.mock.callCount(), 0);

  const retryButton = findButtonByText(retryTree.root, "Retry");
  assert.ok(retryButton);
  await act(async () => { retryButton.props.onPress(); });
  assert.match(JSON.stringify(retryTree.toJSON()), /Recovered detail body/);
  assert.equal(acknowledge.mock.callCount(), 1);
});

test("a linked row opens notification details first and lets the user open the existing conversation explicitly", async (t) => {
  const acknowledge = t.mock.fn(async (_input: unknown) => ({ opened: true, unread: false, inboxVersion: 5 }));
  const openAgent = t.mock.fn();
  const openScreen = t.mock.fn();
  const linkedEvent = { ...event, conversationId: "linked" };
  handlers.set("event.list", async () => ({
    items: [linkedEvent], summary, nextCursor: null,
  }));
  handlers.set("event.detail-v2", async () => ({
    ok: true,
    event: {
      ...linkedEvent,
      body: "Linked event body",
      occurredAt: linkedEvent.inboxAt,
      tags: [],
      attachments: [],
    },
  }));
  handlers.set("event.opened-v2", acknowledge);
  const props = screenProps({ compact: false });
  const tree = await render(t, createElement(NotificationListScreen, {
    ...props, openScreen, navigation: { ...props.navigation!, openAgent },
  }));
  const row = tree.root.findByType("main").find((node) =>
    node.type === "button" && node.props.accessibilityLabel?.startsWith("Unread, Test report"));
  await act(async () => row.props.onPress());

  // Clicking the linked row opens detail and marks opened, without auto-jumping to the Agent.
  assert.equal(openAgent.mock.callCount(), 0);
  assert.equal(openScreen.mock.callCount(), 0);
  assert.match(JSON.stringify(tree.toJSON()), /Linked event body/);
  assert.deepEqual(acknowledge.mock.calls[0].arguments, [{ eventId: event.id, expectedInboxVersion: 4 }]);

  // Clicking "Open conversation" in detail explicitly opens and reuses the existing Agent session.
  const openConvButton = findButtonByText(tree.root, "Open conversation");
  assert.ok(openConvButton);
  await act(async () => openConvButton.props.onPress());
  assert.deepEqual(openAgent.mock.calls[0].arguments, [{ agentId: "linked" }]);
});

test("standalone detail back button returns via browser history when available and falls back to inbox", async (t) => {
  handlers.set("event.detail-v2", async () => ({
    ok: true,
    event: {
      ...event,
      body: "Standalone detail body",
      occurredAt: event.inboxAt,
      tags: [],
      attachments: [],
    },
  }));
  handlers.set("event.opened-v2", async () => ({ opened: true, unread: false, inboxVersion: 5 }));

  const back = t.mock.fn();
  const originalHistory = (globalThis as { history?: unknown }).history;
  Object.defineProperty(globalThis, "history", {
    configurable: true,
    value: { length: 2, back },
  });
  t.after(() => {
    Object.defineProperty(globalThis, "history", {
      configurable: true,
      value: originalHistory,
    });
  });

  const openScreen = t.mock.fn();
  const tree = await render(t, createElement(EventDetailScreen, {
    ...screenProps({ platform: "web" }),
    openScreen,
  }));
  const backButton = findButtonByText(tree.root, "Back to list");
  assert.ok(backButton);
  await act(async () => backButton.props.onPress());
  assert.equal(back.mock.callCount(), 1);
  assert.equal(openScreen.mock.callCount(), 0);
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
  action.run({ openScreen: (data) => opened.push(data) });
  assert.deepEqual(opened, [{ screenId: "notifications" }]);
  assert.equal(disposers.length, 6);
  cleanup();
  assert.equal(disposers.length, 0);
});

test("inline attachments render images directly and render unified multi-page PDF cards with fullscreen modal on mobile and web", async (t) => {
  handlers.set("event.detail-v2", async () => ({
    ok: true,
    event: {
      ...event,
      body: "Synthetic body",
      occurredAt: event.inboxAt,
      tags: [],
      status: "opened",
      unread: false,
      attachments: [
        { name: "test.png", mime: "image/png", size: 4096 },
        { name: "report.pdf", mime: "application/pdf", size: 8192 },
      ],
    },
  }));
  const chunk = t.mock.fn(async (input: unknown) => {
    const done = (input as { offset: number }).offset === 3;
    return { base64: done ? "ZA==" : "YWJj", done };
  });
  const pdfInfo = t.mock.fn(async () => ({
    pageCount: 2,
    pages: [
      { width: 612, height: 792 },
      { width: 612, height: 792 },
    ],
  }));
  const pdfPage = t.mock.fn(async (input: unknown) => {
    const { page, width } = input as { page: number; width: number };
    return {
      base64: page === 0 ? "UEFHRTA=" : "UEFHRTE=",
      mime: "image/png" as const,
      width,
      height: Math.round(width * (792 / 612)),
    };
  });
  handlers.set("event.attachment-chunk", chunk);
  handlers.set("event.pdf-info", pdfInfo);
  handlers.set("event.pdf-page", pdfPage);

  // Mobile (iOS): loads image via attachment-chunk, keeps PDF collapsed by default (zero PDF RPCs until clicked).
  const mobileTree = await render(t, createElement(EventDetailScreen, screenProps({ platform: "ios" })));
  assert.deepEqual(chunk.mock.calls.map((call) => call.arguments[0]), [
    { eventId: event.id, attachmentIndex: 0, offset: 0 },
    { eventId: event.id, attachmentIndex: 0, offset: 3 },
  ]);
  assert.equal(mobileTree.root.findAllByType("iframe").length, 0);
  assert.equal(pdfInfo.mock.callCount(), 0);
  assert.equal(pdfPage.mock.callCount(), 0);
  assert.equal(mobileTree.root.findAllByProps({ testID: "pdf-preview-1" }).length, 0);

  const image = mobileTree.root.findByProps({ testID: "image-preview-0" });
  for (const [width, height] of [[960, 540], [480, 720], [1, 4096]]) {
    await act(async () => image.props.onLoad({ nativeEvent: { source: { width, height } } }));
    assert.equal(image.props.style.aspectRatio, width / height);
    assert.equal(image.props.style.maxHeight, 560);
    assert.equal(image.props.style.backgroundColor, undefined);
    assert.equal(image.props.style.height, undefined);
    assert.equal(image.props.resizeMode, "contain");
  }

  // Expanding the PDF card loads info + page 1 on demand.
  await act(async () => mobileTree.root.findByProps({ testID: "pdf-expand-1" }).props.onPress());
  assert.equal(pdfInfo.mock.callCount(), 1);
  const pdfImg = mobileTree.root.findByProps({ testID: "pdf-preview-1" });
  assert.equal(pdfImg.type, "img");
  assert.equal(pdfImg.props.source.uri, "data:image/png;base64,UEFHRTA=");
  assert.deepEqual(mobileTree.root.findByProps({ testID: "pdf-page-indicator-1" }).children, ["1", " / ", "2"]);

  // Paginate to page 2 and back to page 1.
  const nextBtn = mobileTree.root.findByProps({ testID: "pdf-next-1" });
  await act(async () => nextBtn.props.onPress());
  assert.equal(mobileTree.root.findByProps({ testID: "pdf-preview-1" }).props.source.uri, "data:image/png;base64,UEFHRTE=");
  assert.deepEqual(mobileTree.root.findByProps({ testID: "pdf-page-indicator-1" }).children, ["2", " / ", "2"]);

  const prevBtn = mobileTree.root.findByProps({ testID: "pdf-prev-1" });
  await act(async () => prevBtn.props.onPress());
  assert.equal(mobileTree.root.findByProps({ testID: "pdf-preview-1" }).props.source.uri, "data:image/png;base64,UEFHRTA=");

  // Open fullscreen multi-page modal and test zoom controls.
  const openModalBtn = mobileTree.root.findByProps({ testID: "pdf-fullscreen-open-1" });
  await act(async () => openModalBtn.props.onPress());
  const dialog = mobileTree.root.findByType("dialog");
  assert.equal(dialog.props["aria-label"], "report.pdf");
  assert.ok(mobileTree.root.findByProps({ testID: "pdf-modal-page-1-0" }));
  assert.ok(mobileTree.root.findByProps({ testID: "pdf-modal-page-1-1" }));

  const zoomInBtn = mobileTree.root.findByProps({ testID: "pdf-zoom-in-1" });
  await act(async () => zoomInBtn.props.onPress());
  assert.equal(mobileTree.root.findByProps({ testID: "pdf-zoom-reset-1" }).findByType("span").children.join(""), "125%");
  await act(async () => mobileTree.root.findByProps({ testID: "pdf-zoom-reset-1" }).props.onPress());
  assert.equal(mobileTree.root.findByProps({ testID: "pdf-zoom-reset-1" }).findByType("span").children.join(""), "100%");

  // Collapsing hides the inline page preview again.
  await act(async () => mobileTree.root.findByProps({ testID: "pdf-collapse-1" }).props.onPress());
  assert.equal(mobileTree.root.findAllByProps({ testID: "pdf-preview-1" }).length, 0);

  // Web/Desktop also keeps PDF collapsed by default and expands on click with retry recovery.
  handlers.set("event.detail-v2", async () => ({
    ok: true,
    event: {
      ...event,
      body: "Synthetic body",
      occurredAt: event.inboxAt,
      tags: [],
      status: "opened",
      unread: false,
      attachments: [
        { name: "report.pdf", mime: "application/pdf", size: 4096 },
      ],
    },
  }));
  let infoAttempts = 0;
  handlers.set("event.pdf-info", async () => {
    infoAttempts += 1;
    if (infoAttempts === 1) throw new Error("transient render error");
    return { pageCount: 1, pages: [{ width: 612, height: 792 }] };
  });
  handlers.set("event.pdf-page", async () => ({
    base64: "UEFHRTA=",
    mime: "image/png" as const,
    width: 640,
    height: 828,
  }));
  const webTree = await render(t, createElement(EventDetailScreen, screenProps({ platform: "web", compact: false })));
  assert.equal(webTree.root.findAllByType("iframe").length, 0);
  assert.equal(infoAttempts, 0);
  await act(async () => webTree.root.findByProps({ testID: "pdf-expand-0" }).props.onPress());
  assert.match(JSON.stringify(webTree.toJSON()), /PDF preview could not be loaded/);
  await act(async () => webTree.root.findByProps({ testID: "pdf-retry-0" }).props.onPress());
  const webPdfImg = webTree.root.findByProps({ testID: "pdf-preview-0" });
  assert.equal(webPdfImg.type, "img");
  assert.equal(webPdfImg.props.source.uri, "data:image/png;base64,UEFHRTA=");
  // Single-page PDF hides Previous/Next pagination controls.
  assert.equal(webTree.root.findAllByProps({ testID: "pdf-next-0" }).length, 0);

  // Multi-chunk 48 KiB attachments stream concurrently and reassemble in exact byte order.
  const fullChunkBytes = 48 * 1024;
  const part0 = Buffer.alloc(fullChunkBytes, 0x41);
  const part1 = Buffer.alloc(fullChunkBytes, 0x42);
  const part2 = Buffer.from("tail-bytes");
  const fullPayload = Buffer.concat([part0, part1, part2]);
  handlers.set("event.detail-v2", async () => ({
    ok: true,
    event: {
      ...event,
      body: "Large attachment body",
      occurredAt: event.inboxAt,
      tags: [],
      status: "opened",
      unread: false,
      attachments: [{ name: "large.png", mime: "image/png", size: fullPayload.length }],
    },
  }));
  handlers.set("event.attachment-chunk", async (input: unknown) => {
    const { offset } = input as { offset: number };
    if (offset === fullChunkBytes) {
      // Delay middle chunk so out-of-order completion exercises slot reassembly.
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const slice = fullPayload.subarray(offset, Math.min(fullPayload.length, offset + fullChunkBytes));
    return { base64: slice.toString("base64"), done: offset + slice.length >= fullPayload.length };
  });
  const largeTree = await render(t, createElement(EventDetailScreen, screenProps({ platform: "web" })));
  await t.waitFor(() => assert.equal(largeTree.root.findAllByType("img").length, 1), { timeout: 2000 });
  assert.equal(
    largeTree.root.findByType("img").props.source.uri,
    `data:image/png;base64,${fullPayload.toString("base64")}`,
  );
});

test("EventDetailScreen passes the full body to Markdown without caller configuration", async (t) => {
  const mdBody = "# Heading\n**Alert**\n- `check` failed";
  handlers.set("event.detail-v2", async () => ({
    ok: true,
    event: {
      ...event,
      body: mdBody,
      occurredAt: event.inboxAt,
      tags: [],
      status: "opened",
      unread: false,
      attachments: [],
    },
  }));
  const mdTree = await render(t, createElement(EventDetailScreen, screenProps()));
  const markdownNodes = mdTree.root.findAllByType("article");
  assert.equal(markdownNodes.length, 1);
  assert.equal(markdownNodes[0]?.props["data-markdown"], "true");
  assert.equal(markdownNodes[0]?.children.join(""), mdBody);
});

test("PDF preview containers and loading/error states follow host theme tokens without hardcoded white", async (t) => {
  const darkColors: PluginScreenProps["theme"]["colors"] = {
    surface0: "#0f1115",
    surface1: "#181b22",
    surface2: "#222733",
    border: "#2e3442",
    foreground: "#f2f4f8",
    foregroundMuted: "#9aa4b5",
    accent: "#5b9cff",
    accentForeground: "#0b1020",
    statusSuccess: "#34d399",
    statusWarning: "#fbbf24",
    statusDanger: "#f87171",
  };

  handlers.set("event.detail-v2", async () => ({
    ok: true,
    event: {
      ...event,
      body: "PDF theme check",
      occurredAt: event.inboxAt,
      tags: [],
      status: "opened",
      unread: false,
      attachments: [{ name: "report.pdf", mime: "application/pdf", size: 8192 }],
    },
  }));
  handlers.set("event.pdf-info", async () => ({
    pageCount: 2,
    pages: [
      { width: 612, height: 792 },
      { width: 612, height: 792 },
    ],
  }));

  let modalOpened = false;
  let resolvePendingModalPage!: (value: { base64: string; mime: "image/png"; width: number; height: number }) => void;
  let modalPage1Attempts = 0;
  handlers.set("event.pdf-page", async (input: unknown) => {
    const { page, width } = input as { page: number; width: number };
    if (modalOpened && page === 0) {
      return new Promise((resolve) => {
        resolvePendingModalPage = resolve;
      });
    }
    if (modalOpened && page === 1) {
      modalPage1Attempts += 1;
      if (modalPage1Attempts === 1) throw new Error("modal render failure");
    }
    return {
      base64: page === 0 ? "UEFHRTA=" : "UEFHRTE=",
      mime: "image/png" as const,
      width,
      height: Math.round(width * (792 / 612)),
    };
  });

  const tree = await render(
    t,
    createElement(EventDetailScreen, screenProps({ platform: "web", compact: false, colors: darkColors })),
  );

  // Expand inline PDF preview and verify container uses host surface/border tokens.
  await act(async () => tree.root.findByProps({ testID: "pdf-expand-0" }).props.onPress());
  const inlineBox = tree.root.findByProps({ testID: "pdf-inline-page-box-0" });
  assert.equal(inlineBox.props.style.backgroundColor, darkColors.surface1);
  assert.equal(inlineBox.props.style.borderColor, darkColors.border);
  assert.doesNotMatch(JSON.stringify(tree.toJSON()), /#ffffff/i);

  // Open fullscreen modal: page 0 is loading, page 1 fails on first attempt.
  modalOpened = true;
  await act(async () => tree.root.findByProps({ testID: "pdf-fullscreen-open-0" }).props.onPress());
  const modalBox0 = tree.root.findByProps({ testID: "pdf-modal-page-box-0-0" });
  assert.equal(modalBox0.props.style.backgroundColor, darkColors.surface1);
  assert.equal(modalBox0.props.style.borderColor, darkColors.border);
  const loadingLabel = modalBox0.findByType("span");
  assert.equal(loadingLabel.props.style.color, darkColors.foregroundMuted);

  const modalBox1 = tree.root.findByProps({ testID: "pdf-modal-page-box-0-1" });
  assert.equal(modalBox1.props.style.backgroundColor, darkColors.surface1);
  assert.equal(modalBox1.props.style.borderColor, darkColors.border);
  const alertText = modalBox1.findByProps({ accessibilityRole: "alert" });
  assert.equal(alertText.props.style.color, darkColors.statusDanger);
  const modalRetry = tree.root.findByProps({ testID: "pdf-modal-retry-0-1" });
  assert.equal(modalRetry.props.style({ pressed: false }).borderColor, darkColors.border);
  assert.equal(modalRetry.props.style({ pressed: true }).backgroundColor, darkColors.surface0);
  assert.equal(modalRetry.findByType("span").props.style.color, darkColors.accent);
  assert.doesNotMatch(JSON.stringify(tree.toJSON()), /#ffffff/i);

  // Resolve loading page 0 and retry failed page 1; both render images inside theme-adapted containers.
  await act(async () => {
    resolvePendingModalPage({ base64: "UEFHRTA=", mime: "image/png", width: 1200, height: 1553 });
  });
  await act(async () => modalRetry.props.onPress());
  assert.ok(tree.root.findByProps({ testID: "pdf-modal-page-0-0" }));
  assert.ok(tree.root.findByProps({ testID: "pdf-modal-page-0-1" }));
  assert.doesNotMatch(JSON.stringify(tree.toJSON()), /#ffffff/i);
});

test("sidebar ignores stale inbox-summary responses from a previous host after switching hosts", async (t) => {
  let resolveHostA!: (value: unknown) => void;
  const hostAPromise = new Promise((resolve) => { resolveHostA = resolve; });
  let callIndex = 0;
  handlers.set("event.inbox-summary", async () => {
    callIndex += 1;
    if (callIndex === 1) return hostAPromise;
    return { epoch: "host-b", revision: 1, unreadCount: 2, hasCriticalUnread: false };
  });

  const tree = await render(
    t,
    createElement(NotificationsSidebarItem, screenProps({ hostId: "host-a" }) as unknown as PluginSidebarItemProps),
  );

  // Switch to host-b before host-a's slow RPC resolves.
  await act(async () => {
    tree.update(
      createElement(NotificationsSidebarItem, screenProps({ hostId: "host-b" }) as unknown as PluginSidebarItemProps),
    );
  });
  assert.deepEqual(tree.root.findByType("span").children, ["2"]);

  // Slow host-a response resolves with a different epoch and higher count; must not overwrite host-b.
  await act(async () => {
    resolveHostA({ epoch: "host-a", revision: 99, unreadCount: 42, hasCriticalUnread: true });
    await Promise.resolve();
  });
  assert.deepEqual(tree.root.findByType("span").children, ["2"]);
});

test("sidebar switching from an offline host to an online host does not fire a duplicate inbox-summary RPC", async (t) => {
  let summaryCalls = 0;
  handlers.set("event.inbox-summary", async () => {
    summaryCalls += 1;
    return { epoch: "e1", revision: summaryCalls, unreadCount: summaryCalls, hasCriticalUnread: false };
  });

  setHosts([
    { serverId: "host-a", status: "offline" },
    { serverId: "host-b", status: "online" },
  ]);

  const tree = await render(
    t,
    createElement(NotificationsSidebarItem, screenProps({ hostId: "host-a" }) as unknown as PluginSidebarItemProps),
  );
  assert.equal(summaryCalls, 1);

  // Switching from offline host-a to online host-b should fire exactly one summary RPC for host-b.
  await act(async () => {
    tree.update(
      createElement(NotificationsSidebarItem, screenProps({ hostId: "host-b" }) as unknown as PluginSidebarItemProps),
    );
  });
  assert.equal(summaryCalls, 2);

  // Transitioning host-b offline -> online still reconciles once.
  setHosts([
    { serverId: "host-a", status: "offline" },
    { serverId: "host-b", status: "offline" },
  ]);
  await act(async () => {
    tree.update(
      createElement(NotificationsSidebarItem, screenProps({ hostId: "host-b" }) as unknown as PluginSidebarItemProps),
    );
  });
  assert.equal(summaryCalls, 2);

  setHosts([
    { serverId: "host-a", status: "offline" },
    { serverId: "host-b", status: "online" },
  ]);
  await act(async () => {
    tree.update(
      createElement(NotificationsSidebarItem, screenProps({ hostId: "host-b" }) as unknown as PluginSidebarItemProps),
    );
  });
  assert.equal(summaryCalls, 3);
});

test("sidebar fallback polls repeatedly while subscription is closed or errored and stops on recovery or unmount", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let summaryCalls = 0;
  handlers.set("event.inbox-summary", async () => {
    summaryCalls += 1;
    return { epoch: "e1", revision: summaryCalls, unreadCount: summaryCalls, hasCriticalUnread: false };
  });

  setHosts([{ serverId: "first", status: "online" }]);
  subscriptionStatus = "closed";

  const tree = await render(
    t,
    createElement(NotificationsSidebarItem, screenProps({ hostId: "first" }) as unknown as PluginSidebarItemProps),
  );
  assert.equal(summaryCalls, 1);

  // Multiple 5s ticks should poll repeatedly (not one-shot).
  for (let expected = 2; expected <= 4; expected += 1) {
    await act(async () => {
      t.mock.timers.tick(5_000);
      await Promise.resolve();
    });
    assert.equal(summaryCalls, expected);
  }

  // Subscription recovers -> polling stops.
  subscriptionStatus = "open";
  await act(async () => {
    tree.update(
      createElement(NotificationsSidebarItem, screenProps({ hostId: "first" }) as unknown as PluginSidebarItemProps),
    );
  });
  await act(async () => {
    t.mock.timers.tick(15_000);
    await Promise.resolve();
  });
  assert.equal(summaryCalls, 4);

  // Subscription enters error state -> polling resumes repeatedly.
  subscriptionStatus = "error";
  await act(async () => {
    tree.update(
      createElement(NotificationsSidebarItem, screenProps({ hostId: "first" }) as unknown as PluginSidebarItemProps),
    );
  });
  for (let expected = 5; expected <= 6; expected += 1) {
    await act(async () => {
      t.mock.timers.tick(5_000);
      await Promise.resolve();
    });
    assert.equal(summaryCalls, expected);
  }

  // Unmount stops polling cleanly.
  await act(async () => tree.unmount());
  await act(async () => {
    t.mock.timers.tick(15_000);
    await Promise.resolve();
  });
  assert.equal(summaryCalls, 6);
});

test("inbox deduplicates initial event.list RPC when initial subscription snapshot arrives in flight", async (t) => {
  let resolveInitial!: (value: unknown) => void;
  const initialPromise = new Promise((resolve) => { resolveInitial = resolve; });
  let listCalls = 0;

  handlers.set("event.list", async () => {
    listCalls += 1;
    if (listCalls === 1) return initialPromise;
    return { items: [secondEvent], summary, nextCursor: null };
  });

  const tree = await render(t, createElement(NotificationListScreen, screenProps()));
  assert.equal(listCalls, 1);

  // Initial subscription snapshot arrives while initial event.list is still in flight.
  await act(async () => publish(summary));
  assert.equal(listCalls, 1);

  // Initial event.list resolves with matching summary -> no duplicate RPC.
  await act(async () => {
    resolveInitial({ items: [secondEvent], summary, nextCursor: null });
    await Promise.resolve();
  });
  assert.equal(listCalls, 1);
  assert.match(JSON.stringify(tree.toJSON()), /Build finished/);
});

test("inbox refreshes after initial fetch completes when a newer revision or epoch arrives while initial fetch is in flight", async (t) => {
  // Case 1: newer revision arrives while initial fetch is in flight.
  let resolveFirst!: (value: unknown) => void;
  const firstPromise = new Promise((resolve) => { resolveFirst = resolve; });
  let revCalls = 0;
  const rev2Summary = { ...summary, revision: 2, unreadCount: 2 };

  handlers.set("event.list", async () => {
    revCalls += 1;
    if (revCalls === 1) return firstPromise;
    return { items: [secondEvent], summary: rev2Summary, nextCursor: null };
  });

  const revTree = await render(t, createElement(NotificationListScreen, screenProps({ hostId: "rev-host" })));
  assert.equal(revCalls, 1);

  // Initial snapshot followed by a newer revision while initial fetch is still pending.
  await act(async () => publish(summary));
  await act(async () => publish(rev2Summary));
  assert.equal(revCalls, 1);

  // Initial fetch resolves with older revision 1 -> triggers follow-up refresh to revision 2.
  await act(async () => {
    resolveFirst({ items: [event], summary, nextCursor: null });
    await Promise.resolve();
  });
  assert.equal(revCalls, 2);
  assert.match(JSON.stringify(revTree.toJSON()), /Build finished/);

  // Case 2: newer epoch (daemon restart) arrives while initial fetch is in flight.
  let resolveEpochFirst!: (value: unknown) => void;
  const epochFirstPromise = new Promise((resolve) => { resolveEpochFirst = resolve; });
  let epochCalls = 0;
  const restartedSummary = { epoch: "restart", revision: 0, unreadCount: 1, hasCriticalUnread: false };

  handlers.set("event.list", async () => {
    epochCalls += 1;
    if (epochCalls === 1) return epochFirstPromise;
    return { items: [secondEvent], summary: restartedSummary, nextCursor: null };
  });

  const epochTree = await render(t, createElement(NotificationListScreen, screenProps({ hostId: "epoch-host" })));
  assert.equal(epochCalls, 1);

  await act(async () => publish(restartedSummary));
  assert.equal(epochCalls, 1);

  await act(async () => {
    resolveEpochFirst({ items: [event], summary: { ...summary, revision: 5 }, nextCursor: null });
    await Promise.resolve();
  });
  assert.equal(epochCalls, 2);
  assert.match(JSON.stringify(epochTree.toJSON()), /Build finished/);
});

test("text previews open on demand and switch pages without interpreting markup", async (t) => {
  handlers.set("event.detail-v2", async () => ({
    ok: true,
    event: {
      ...event, body: "Synthetic", occurredAt: event.inboxAt, tags: [], status: "opened", unread: false,
      attachments: [{ name: "test.md", mime: "text/markdown", size: 9000 }],
    },
  }));
  const read = t.mock.fn(async (input: unknown) => ({
    text: (input as { page: number }).page === 0 ? "**plain**" : "second",
  }));
  handlers.set("event.text-page", read);
  const tree = await render(t, createElement(EventDetailScreen, screenProps({ platform: "ios" })));
  const toggle = () => tree.root.findByProps({ testID: "text-toggle-0" }).props.onPress();
  assert.equal(read.mock.callCount(), 0);
  await act(async () => toggle());
  assert.equal(tree.root.findByProps({ children: "**plain**" }).props.selectable, true);
  await act(async () => tree.root.findByProps({ testID: "text-next-0" }).props.onPress());
  assert.equal(tree.root.findByProps({ children: "second" }).props.selectable, true);
  assert.equal(read.mock.callCount(), 2);
  await act(async () => toggle());
  assert.equal(tree.root.findAllByProps({ children: "second" }).length, 0);
});
