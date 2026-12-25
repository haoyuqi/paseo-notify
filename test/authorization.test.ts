import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  resolveCallerPolicy,
  STANDARD_MAX_BODY_BYTES,
  type AuthenticatedCaller,
} from "../server/auth.ts";
import {
  authorizeBasicSubmission,
  authorizeConversationStart,
  authorizeResolvedConversationTarget,
  resolveEffectiveSensitive,
} from "../server/authorization.ts";
import { parseNotifyConfig, type NotifyConfig } from "../server/config.ts";
import type { EventInput } from "../server/event-input.ts";
import type { StoredEvent } from "../server/event-store.ts";

const baseConfig: NotifyConfig = parseNotifyConfig({
  schemaVersion: 2,
  conversation: { cwd: "/srv/default", provider: "example/default", modeId: "plan" },
  conversationOverrides: {
    projects: { backups: "/srv/backups", web: "/srv/web" },
    models: { "example/alt": { modeIds: ["review", "plan"], thinkingOptionIds: ["low"] } },
  },
});

function makeEvent(overrides: Partial<EventInput> = {}): EventInput {
  return {
    eventKey: "evt-1",
    source: "backup-job",
    title: "Test",
    body: "Body",
    severity: "info",
    silent: false,
    sensitive: false,
    tags: [],
    clickBehavior: "details",
    attachments: [],
    ...overrides,
  };
}

function makeCaller(id: string, policy?: Parameters<typeof resolveCallerPolicy>[1]): AuthenticatedCaller {
  return {
    id,
    keyId: "key001",
    policy: resolveCallerPolicy(id, policy),
    maxBodyBytes: STANDARD_MAX_BODY_BYTES,
  };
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
    authorizeBasicSubmission(baseConfig, caller, makeEvent({
      attachments: [{ name: "a.pdf", mime: "application/pdf", base64: "AAAA" }],
    })),
    { ok: false, code: "forbidden_attachment" },
  );
  assert.deepEqual(
    authorizeBasicSubmission(baseConfig, caller, makeEvent({ clickBehavior: "conversation" })),
    { ok: false, code: "forbidden_conversation" },
  );
});

test("allowedAttachmentTypes restricts submissions to explicitly permitted MIME types", () => {
  const pdfOnly = makeCaller("backup-job", { allowedAttachmentTypes: ["application/pdf"] });
  assert.deepEqual(pdfOnly.policy.allowedAttachmentTypes, ["application/pdf"]);
  assert.equal(pdfOnly.policy.allowAttachments, true);

  assert.deepEqual(
    authorizeBasicSubmission(baseConfig, pdfOnly, makeEvent({
      attachments: [{ name: "report.pdf", mime: "application/pdf", base64: "AAAA" }],
    })),
    { ok: true },
  );
  assert.deepEqual(
    authorizeBasicSubmission(baseConfig, pdfOnly, makeEvent({
      attachments: [{ name: "shot.png", mime: "image/png", base64: "AAAA" }],
    })),
    { ok: false, code: "forbidden_attachment" },
  );
  assert.deepEqual(
    authorizeBasicSubmission(baseConfig, pdfOnly, makeEvent({
      attachments: [{ name: "photo.jpg", mime: "image/jpeg", base64: "AAAA" }],
    })),
    { ok: false, code: "forbidden_attachment" },
  );
  assert.deepEqual(
    authorizeBasicSubmission(baseConfig, pdfOnly, makeEvent({
      attachments: [
        { name: "report.pdf", mime: "application/pdf", base64: "AAAA" },
        { name: "shot.png", mime: "image/png", base64: "AAAA" },
      ],
    })),
    { ok: false, code: "forbidden_attachment" },
  );

  // Legacy shorthand allowAttachments: true permits all supported types
  const legacyAll = makeCaller("backup-job", { allowAttachments: true });
  assert.deepEqual(legacyAll.policy.allowedAttachmentTypes, ["image/png", "image/jpeg", "application/pdf"]);
  assert.deepEqual(
    authorizeBasicSubmission(baseConfig, legacyAll, makeEvent({
      attachments: [
        { name: "report.pdf", mime: "application/pdf", base64: "AAAA" },
        { name: "shot.png", mime: "image/png", base64: "AAAA" },
      ],
    })),
    { ok: true },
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
  const defaultOnly = makeCaller("backup-job", { conversation: { enabled: true } });
  assert.deepEqual(
    authorizeResolvedConversationTarget(baseConfig, defaultOnly.policy, {
      cwd: "/srv/default", provider: "example/default", modeId: "plan",
    }),
    { ok: true },
  );
  assert.deepEqual(
    authorizeBasicSubmission(baseConfig, defaultOnly, makeEvent({
      clickBehavior: "conversation", conversation: { project: "backups" },
    })),
    { ok: false, code: "forbidden_conversation" },
  );
  assert.deepEqual(
    authorizeResolvedConversationTarget(baseConfig, defaultOnly.policy, {
      cwd: "/srv/default", provider: "example/alt", modeId: "review",
    }),
    { ok: false, code: "forbidden_conversation" },
  );
  assert.deepEqual(
    authorizeResolvedConversationTarget(baseConfig, defaultOnly.policy, {
      cwd: "/srv/default", provider: "example/default", modeId: "review",
    }),
    { ok: false, code: "forbidden_conversation" },
  );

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

test("authorizeConversationStart fails closed when snapshotted operator prompt is changed or revoked", () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "notify-authz-prompt-")));
  try {
    const configWithPrompt = parseNotifyConfig(
      {
        schemaVersion: 2,
        conversation: { cwd, provider: "example/default", modeId: "plan" },
      },
      {
        ops: {
          schemaVersion: 2,
          keys: [],
          policy: { conversation: { enabled: true } },
          defaults: { prompt: "Check logs first." },
        },
      },
    );
    const stored: StoredEvent = {
      id: "00000000-0000-4000-8000-000000000001",
      ownerId: "ops",
      idempotencyKey: "k1",
      source: "ops",
      title: "Alert",
      body: "Body",
      severity: "error",
      occurredAt: "2026-01-01T00:00:00Z",
      status: "accepted",
      createdAt: "2026-01-01T00:00:00Z",
      acceptedAt: "2026-01-01T00:00:00Z",
      openedAt: null,
      conversationId: null,
      silent: false,
      sensitive: false,
      tags: [],
      clickBehavior: "conversation",
      attachments: [],
      conversationOptions: {},
      resolvedConversationTarget: { cwd, provider: "example/default", modeId: "plan" },
      conversationPrompt: "Check logs first.",
      explicitEventKey: true,
      unread: true,
      inboxVersion: 0,
      inboxAt: "2026-01-01T00:00:00Z",
    };

    assert.ok(authorizeConversationStart(configWithPrompt, stored));

    // Changed prompt in config revokes stale snapshot
    const changedConfig = parseNotifyConfig(
      {
        schemaVersion: 2,
        conversation: { cwd, provider: "example/default", modeId: "plan" },
      },
      {
        ops: {
          schemaVersion: 2,
          keys: [],
          policy: { conversation: { enabled: true } },
          defaults: { prompt: "Updated instruction." },
        },
      },
    );
    assert.equal(authorizeConversationStart(changedConfig, stored), undefined);

    // Removed prompt in config also revokes stale snapshot
    const removedConfig = parseNotifyConfig(
      {
        schemaVersion: 2,
        conversation: { cwd, provider: "example/default", modeId: "plan" },
      },
      {
        ops: {
          schemaVersion: 2,
          keys: [],
          policy: { conversation: { enabled: true } },
        },
      },
    );
    assert.equal(authorizeConversationStart(removedConfig, stored), undefined);

    // Legacy event without prompt snapshot remains allowed
    assert.ok(authorizeConversationStart(removedConfig, { ...stored, conversationPrompt: null }));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
