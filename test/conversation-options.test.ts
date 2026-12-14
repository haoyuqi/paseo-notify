import assert from "node:assert/strict";
import { test } from "node:test";
import type { NotifyConfig } from "../server/config.ts";
import { resolveConversation } from "../server/conversations.ts";
import { eventInputSchema } from "../server/event-input.ts";

const config: NotifyConfig = {
  schemaVersion: 1,
  callers: {},
  conversation: { cwd: "/default", provider: "codex/default", modeId: "standard", thinkingOptionId: "medium" },
  conversationOverrides: {
    projects: { reports: "/reports" },
    models: { "codex/alternate": { modeIds: ["read-only"], thinkingOptionIds: ["low"] } },
  },
};

test("uses host defaults when a submission omits conversation overrides", () => {
  assert.deepEqual(resolveConversation(config, {}), config.conversation);
});

test("resolves allowed per-event options and does not inherit another model's mode", () => {
  assert.deepEqual(resolveConversation(config, {
    project: "reports", provider: "codex/alternate", modeId: "read-only", thinkingOptionId: "low",
  }), { project: "reports", cwd: "/reports", provider: "codex/alternate", modeId: "read-only", thinkingOptionId: "low" });
  assert.equal(resolveConversation(config, { provider: "codex/alternate" })?.modeId, undefined);
  assert.equal(resolveConversation(config, { provider: "codex/alternate" })?.thinkingOptionId, undefined);
});

test("rejects unapproved projects, providers and provider-specific options", () => {
  for (const request of [
    { project: "/tmp" }, { project: "constructor" }, { provider: "codex/unknown" },
    { modeId: "unrestricted" }, { thinkingOptionId: "low" },
    { provider: "codex/alternate", modeId: "standard" },
  ]) assert.equal(resolveConversation(config, request), undefined);
  assert.equal(resolveConversation({ schemaVersion: 1, callers: {} }, {}), undefined);
});

test("accepts a project alias but rejects raw cwd in the public API", () => {
  const event = { eventKey: "fixture", source: "fixture", title: "Test", body: "Test" };
  assert.equal(eventInputSchema.safeParse({ ...event, conversation: { project: "reports" } }).success, true);
  assert.equal(eventInputSchema.safeParse({ ...event, conversation: { cwd: "/reports" } }).success, false);
});
