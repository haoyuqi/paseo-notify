import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveCallerPolicy, type AuthenticatedCaller } from "../server/auth.ts";
import {
  authorizeBasicSubmission,
  authorizeResolvedConversationTarget,
  resolveEffectiveSensitive,
} from "../server/authorization.ts";
import type { NotifyConfig } from "../server/config.ts";
import type { EventInput } from "../server/event-input.ts";

const baseConfig: NotifyConfig = {
  schemaVersion: 1,
  callers: {},
  conversation: { cwd: "/srv/default", provider: "example/default", modeId: "plan" },
  conversationOverrides: {
    projects: { backups: "/srv/backups", web: "/srv/web" },
    models: { "example/alt": { modeIds: ["review", "plan"], thinkingOptionIds: ["low"] } },
  },
};

function makeEvent(overrides: Partial<EventInput> = {}): EventInput {
  return {
    eventKey: "evt-1",
    source: "backup-job",
    title: "Test",
    body: "Body",
    severity: "info",
    sensitive: false,
    clickBehavior: "details",
    attachments: [],
    ...overrides,
  };
}

function makeCaller(id: string, policy?: Parameters<typeof resolveCallerPolicy>[1]): AuthenticatedCaller {
  return { id, keyId: "key001", policy: resolveCallerPolicy(id, policy) };
}

test("default policy enforces least privilege: own source only, no attachments, no conversation", () => {
  const caller = makeCaller("backup-job");

  assert.deepEqual(authorizeBasicSubmission(baseConfig, caller, makeEvent()), { ok: true });
  assert.deepEqual(
    authorizeBasicSubmission(baseConfig, caller, makeEvent({ source: "other-service" })),
    { ok: false, code: "forbidden_source" },
  );
  assert.deepEqual(
    authorizeBasicSubmission(baseConfig, caller, makeEvent({
      attachments: [{ name: "a.png", mime: "image/png", base64: "AAAA" }],
    })),
    { ok: false, code: "forbidden_attachment" },
  );
  assert.deepEqual(
    authorizeBasicSubmission(baseConfig, caller, makeEvent({ clickBehavior: "conversation" })),
    { ok: false, code: "forbidden_conversation" },
  );
});

test("enforces maxSeverity and monotonic requireSensitive", () => {
  const caller = makeCaller("monitor", { maxSeverity: "warning", requireSensitive: true });

  assert.deepEqual(authorizeBasicSubmission(baseConfig, caller, makeEvent({ source: "monitor", severity: "warning" })), { ok: true });
  assert.deepEqual(
    authorizeBasicSubmission(baseConfig, caller, makeEvent({ source: "monitor", severity: "error" })),
    { ok: false, code: "forbidden_severity" },
  );
  assert.equal(resolveEffectiveSensitive(caller.policy, false), true);
  assert.equal(resolveEffectiveSensitive(caller.policy, true), true);

  const normalCaller = makeCaller("normal");
  assert.equal(resolveEffectiveSensitive(normalCaller.policy, false), false);
  assert.equal(resolveEffectiveSensitive(normalCaller.policy, true), true);
});

test("conversation policy restricts default vs explicit projects, models, and modeIds", () => {
  // enabled: true without allowlists -> ONLY global default cwd, model, and default modeId
  const defaultOnly = makeCaller("backup-job", { conversation: { enabled: true } });
  assert.deepEqual(
    authorizeResolvedConversationTarget(baseConfig, defaultOnly.policy, {
      cwd: "/srv/default", provider: "example/default", modeId: "plan",
    }),
    { ok: true },
  );
  // Cannot request project alias when allowedProjects omitted
  assert.deepEqual(
    authorizeBasicSubmission(baseConfig, defaultOnly, makeEvent({
      clickBehavior: "conversation", conversation: { project: "backups" },
    })),
    { ok: false, code: "forbidden_conversation" },
  );
  // Cannot request non-default model when allowedModels omitted
  assert.deepEqual(
    authorizeResolvedConversationTarget(baseConfig, defaultOnly.policy, {
      cwd: "/srv/default", provider: "example/alt", modeId: "review",
    }),
    { ok: false, code: "forbidden_conversation" },
  );
  // Cannot override modeId when allowedModeIds omitted
  assert.deepEqual(
    authorizeResolvedConversationTarget(baseConfig, defaultOnly.policy, {
      cwd: "/srv/default", provider: "example/default", modeId: "review",
    }),
    { ok: false, code: "forbidden_conversation" },
  );

  // Explicit allowedProjects forbids falling back to global default cwd
  const scoped = makeCaller("backup-job", {
    conversation: {
      enabled: true,
      allowedProjects: ["backups"],
      allowedModels: ["example/alt"],
      allowedModeIds: ["review"],
    },
  });
  assert.deepEqual(
    authorizeBasicSubmission(baseConfig, scoped, makeEvent({
      clickBehavior: "conversation", conversation: {},
    })),
    { ok: false, code: "forbidden_conversation" },
  );
  assert.deepEqual(
    authorizeResolvedConversationTarget(baseConfig, scoped.policy, {
      project: "backups", cwd: "/srv/backups", provider: "example/alt", modeId: "review",
    }),
    { ok: true },
  );
  assert.deepEqual(
    authorizeResolvedConversationTarget(baseConfig, scoped.policy, {
      project: "backups", cwd: "/srv/backups", provider: "example/alt", modeId: "plan",
    }),
    { ok: false, code: "forbidden_conversation" },
  );
});
