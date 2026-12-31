import assert from "node:assert/strict";
import { chmodSync, readFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { hashToken, resolveCallerPolicy } from "../server/auth.ts";
import {
  ConfigError,
  hasUsableSubmissionCredentials,
  loadConfig,
  parseNotifyConfig,
} from "../server/config.ts";

const tokenA = "pn_keyA01.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const tokenB = "pn_keyB01.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const hashA = hashToken(tokenA);
const hashB = hashToken(tokenB);

function expectConfigError(fn: () => unknown, expectedCode: string): ConfigError {
  try {
    fn();
    assert.fail(`Expected ConfigError with code ${expectedCode}`);
  } catch (error) {
    assert.ok(error instanceof ConfigError, `Expected ConfigError, got ${String(error)}`);
    assert.ok(
      error.issues.some((issue) => issue.code === expectedCode),
      `Expected ${expectedCode} in ${JSON.stringify(error.issues)}`,
    );
    return error;
  }
}

test("loads schemaVersion 2 global config and per-caller files, rejecting legacy schemaVersion 1 and socketPath", () => {
  const directory = mkdtempSync(join(tmpdir(), "notify-config-"));
  const callersDir = join(directory, "callers");
  const configPath = join(directory, "config.json");
  try {
    // Missing callers/ directory is allowed and loads 0 callers
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 2 }), { mode: 0o600 });
    const emptyLoaded = loadConfig(directory);
    assert.equal(emptyLoaded.schemaVersion, 2);
    assert.deepEqual(emptyLoaded.listen, { host: "127.0.0.1", port: 6766, family: 4 });
    assert.equal(Object.keys(emptyLoaded.callers).length, 0);
    assert.equal(hasUsableSubmissionCredentials(emptyLoaded), false);

    // Per-caller file with 0400 read-only permissions is also allowed
    mkdirSync(callersDir, { mode: 0o700 });
    writeFileSync(
      join(callersDir, "fixture.json"),
      JSON.stringify({
        schemaVersion: 2,
        keys: [{ id: "keyA01", tokenHash: hashA }],
        defaults: { tags: ["prod"], severity: "warning" },
      }),
      { mode: 0o400 },
    );
    const loaded = loadConfig(directory);
    assert.equal(loaded.callers.fixture?.keys[0]?.tokenHash, hashA);
    assert.deepEqual(loaded.callers.fixture?.defaults?.tags, ["prod"]);
    assert.equal(hasUsableSubmissionCredentials(loaded), true);

    // Reject schemaVersion 1 and legacy inline callers / socketPath
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, callers: {} }), { mode: 0o600 });
    expectConfigError(() => loadConfig(directory), "CONFIG_INVALID_VERSION");

    writeFileSync(configPath, JSON.stringify({ schemaVersion: 2, socketPath: "/tmp/s.sock" }), { mode: 0o600 });
    expectConfigError(() => loadConfig(directory), "CONFIG_UNKNOWN_FIELD");

    writeFileSync(configPath, JSON.stringify({ schemaVersion: 2, callers: {} }), { mode: 0o600 });
    expectConfigError(() => loadConfig(directory), "CONFIG_UNKNOWN_FIELD");

    // Reject public/wildcard listen hosts
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 2, listen: { host: "0.0.0.0", port: 6766 } }), { mode: 0o600 });
    expectConfigError(() => loadConfig(directory), "CONFIG_PUBLIC_BIND_FORBIDDEN");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("rejects duplicate JSON keys, duplicate key IDs, duplicate hashes, case collisions, and symlinks without leaking secrets", () => {
  const directory = mkdtempSync(join(tmpdir(), "notify-config-dup-"));
  const callersDir = join(directory, "callers");
  const configPath = join(directory, "config.json");
  try {
    writeFileSync(configPath, `{"schemaVersion":2,"schemaVersion":2}`, { mode: 0o600 });
    expectConfigError(() => loadConfig(directory), "CONFIG_DUPLICATE_FIELD");

    writeFileSync(configPath, `{"schemaVersion":2,"listen":{},"\\u006cisten":{}}`, { mode: 0o600 });
    expectConfigError(() => loadConfig(directory), "CONFIG_DUPLICATE_FIELD");

    writeFileSync(configPath, `{"schemaVersion":2,"__proto__":{"polluted":true}}`, { mode: 0o600 });
    expectConfigError(() => loadConfig(directory), "CONFIG_UNKNOWN_FIELD");

    // Duplicate key ID across caller files
    const dupIdErr = expectConfigError(() => parseNotifyConfig(
      { schemaVersion: 2 },
      {
        first: { schemaVersion: 2, keys: [{ id: "shared1", tokenHash: hashA }] },
        second: { schemaVersion: 2, keys: [{ id: "shared1", tokenHash: hashB }] },
      },
    ), "CONFIG_DUPLICATE_KEY_ID");
    assert.ok(!dupIdErr.message.includes(hashA));

    // Duplicate tokenHash across caller files
    const dupHashErr = expectConfigError(() => parseNotifyConfig(
      { schemaVersion: 2 },
      {
        first: { schemaVersion: 2, keys: [{ id: "keyA01", tokenHash: hashA }] },
        second: { schemaVersion: 2, keys: [{ id: "keyB01", tokenHash: hashA }] },
      },
    ), "CONFIG_DUPLICATE_TOKEN_HASH");
    assert.ok(!dupHashErr.message.includes(hashA));

    // Case-insensitive caller ID collision
    expectConfigError(() => parseNotifyConfig(
      { schemaVersion: 2 },
      {
        Backups: { schemaVersion: 2, keys: [{ id: "keyA01", tokenHash: hashA }] },
        backups: { schemaVersion: 2, keys: [{ id: "keyB01", tokenHash: hashB }] },
      },
    ), "CONFIG_DUPLICATE_CALLER_ID");

    // Token accidentally used as caller ID is rejected and never echoed
    const tokenCallerErr = expectConfigError(() => parseNotifyConfig(
      { schemaVersion: 2 },
      { [tokenA]: { schemaVersion: 2, keys: [{ id: "keyA01", tokenHash: hashA }] } },
    ), "CONFIG_INVALID_FIELD");
    assert.ok(!tokenCallerErr.message.includes(tokenA));

    // Symlink caller file rejected
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 2 }), { mode: 0o600 });
    mkdirSync(callersDir, { mode: 0o700 });
    const targetFile = join(directory, "real.json");
    writeFileSync(targetFile, JSON.stringify({ schemaVersion: 2, keys: [] }), { mode: 0o600 });
    symlinkSync(targetFile, join(callersDir, "linked.json"));
    expectConfigError(() => loadConfig(directory), "CONFIG_INSECURE_PERMISSIONS");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("validates conversation policy, defaults, and mapping cross-references at startup", () => {
  const baseGlobal = {
    schemaVersion: 2,
    conversation: { cwd: "/srv/default", provider: "example/default", modeId: "plan" },
    conversationOverrides: {
      projects: { backups: "/srv/backups" },
      models: { "example/alt": { modeIds: ["review"], thinkingOptionIds: ["low"] } },
    },
  };

  // Valid caller with policy, defaults, and mapping
  const ok = parseNotifyConfig(baseGlobal, {
    ops: {
      schemaVersion: 2,
      keys: [{ id: "keyA01", tokenHash: hashA }],
      policy: {
        allowedSources: ["ops", "backup-job"],
        allowAttachments: true,
        maxSeverity: "error",
        requireSensitive: true,
        conversation: {
          enabled: true,
          allowedProjects: ["backups"],
          allowedModels: ["example/alt"],
          allowedModeIds: ["review"],
        },
      },
      defaults: {
        source: "backup-job",
        severity: "warning",
        tags: ["prod"],
        clickBehavior: "conversation",
        conversation: { project: "backups", provider: "example/alt", modeId: "review" },
        prompt: "Check recent backup logs.",
      },
      mapping: {
        title: { path: "summary", truncate: true },
        body: { path: "description", truncate: true },
        severity: { path: "level", valueMap: { warn: "warning", err: "error" }, default: "warning" },
      },
    },
  });
  assert.equal(ok.callers.ops?.policy?.conversation?.enabled, true);
  assert.ok(ok.callers.ops?.compiledMapping);

  const invalidMapping = expectConfigError(() => parseNotifyConfig(baseGlobal, {
    ops: {
      schemaVersion: 2,
      keys: [{ id: "keyA01", tokenHash: hashA }],
      policy: { conversation: { enabled: true, allowPrompt: true } },
      mapping: { title: { path: "title" }, body: { path: "body" } },
    },
  }), "CONFIG_INVALID_POLICY");
  assert.equal(invalidMapping.issues[0].path, "callers[0].policy.conversation.allowPrompt");

  // Fallback source (callerId) not in allowedSources fails startup
  expectConfigError(() => parseNotifyConfig(baseGlobal, {
    grafana: {
      schemaVersion: 2,
      keys: [],
      policy: { allowedSources: ["monitoring"] },
    },
  }), "CONFIG_INVALID_POLICY");

  // Default severity exceeds maxSeverity
  expectConfigError(() => parseNotifyConfig(baseGlobal, {
    ops: {
      schemaVersion: 2,
      keys: [],
      policy: { maxSeverity: "warning" },
      defaults: { severity: "error" },
    },
  }), "CONFIG_INVALID_POLICY");

  // Mapping severity valueMap exceeds maxSeverity
  expectConfigError(() => parseNotifyConfig(baseGlobal, {
    ops: {
      schemaVersion: 2,
      keys: [],
      policy: { maxSeverity: "warning" },
      mapping: {
        title: { path: "t" },
        body: { path: "b" },
        severity: { path: "s", valueMap: { crit: "critical" } },
      },
    },
  }), "CONFIG_INVALID_POLICY");

  // Prompt configured when conversation is disabled
  expectConfigError(() => parseNotifyConfig(baseGlobal, {
    ops: {
      schemaVersion: 2,
      keys: [],
      defaults: { prompt: "Should fail without conversation enabled" },
    },
  }), "CONFIG_INVALID_POLICY");

  // clickBehavior: "conversation" without defaults.conversation when allowedProjects requires an explicit project
  expectConfigError(() => parseNotifyConfig(baseGlobal, {
    webhook: {
      schemaVersion: 2,
      keys: [],
      policy: {
        conversation: { enabled: true, allowedProjects: ["backups"] },
      },
      defaults: { clickBehavior: "conversation" },
      mapping: { title: { path: "title" }, body: { path: "body" } },
    },
  }), "CONFIG_INVALID_POLICY");

  // Providing the required project in defaults.conversation passes startup validation
  const validWebhookConv = parseNotifyConfig(baseGlobal, {
    webhook: {
      schemaVersion: 2,
      keys: [],
      policy: {
        conversation: { enabled: true, allowedProjects: ["backups"] },
      },
      defaults: {
        clickBehavior: "conversation",
        conversation: { project: "backups" },
      },
      mapping: { title: { path: "title" }, body: { path: "body" } },
    },
  });
  assert.equal(validWebhookConv.callers.webhook?.defaults?.conversation?.project, "backups");

  // Disabled conversation with allowlists
  expectConfigError(() => parseNotifyConfig(baseGlobal, {
    ops: {
      schemaVersion: 2,
      keys: [],
      policy: { conversation: { enabled: false, allowedProjects: ["backups"] } },
    },
  }), "CONFIG_INVALID_POLICY");

  // Unknown project / model / incompatible mode
  expectConfigError(() => parseNotifyConfig(baseGlobal, {
    ops: {
      schemaVersion: 2,
      keys: [],
      policy: { conversation: { enabled: true, allowedProjects: ["missing"] } },
    },
  }), "CONFIG_UNKNOWN_PROJECT");

  expectConfigError(() => parseNotifyConfig(baseGlobal, {
    ops: {
      schemaVersion: 2,
      keys: [],
      policy: { conversation: { enabled: true, allowedModels: ["example/missing"] } },
    },
  }), "CONFIG_UNKNOWN_MODEL");

  expectConfigError(() => parseNotifyConfig(baseGlobal, {
    ops: {
      schemaVersion: 2,
      keys: [],
      policy: {
        conversation: { enabled: true, allowedModels: ["example/alt"], allowedModeIds: ["plan"] },
      },
    },
  }), "CONFIG_INVALID_POLICY");

  // allowedAttachmentTypes validation
  const pdfOnly = parseNotifyConfig(baseGlobal, {
    ops: {
      schemaVersion: 2,
      keys: [],
      policy: { allowedAttachmentTypes: ["application/pdf"] },
    },
  });
  assert.deepEqual(pdfOnly.callers.ops?.policy?.allowedAttachmentTypes, ["application/pdf"]);

  expectConfigError(() => parseNotifyConfig(baseGlobal, {
    ops: {
      schemaVersion: 2,
      keys: [],
      policy: { allowedAttachmentTypes: [] },
    },
  }), "CONFIG_INVALID_POLICY");

  expectConfigError(() => parseNotifyConfig(baseGlobal, {
    ops: {
      schemaVersion: 2,
      keys: [],
      policy: { allowedAttachmentTypes: ["application/pdf", "application/pdf"] },
    },
  }), "CONFIG_INVALID_POLICY");

  expectConfigError(() => parseNotifyConfig(baseGlobal, {
    ops: {
      schemaVersion: 2,
      keys: [],
      policy: { allowAttachments: false, allowedAttachmentTypes: ["application/pdf"] },
    },
  }), "CONFIG_INVALID_POLICY");

  expectConfigError(() => parseNotifyConfig(baseGlobal, {
    ops: {
      schemaVersion: 2,
      keys: [],
      policy: { allowedAttachmentTypes: ["text/plain"] },
    },
  }), "CONFIG_INVALID_POLICY");
});

test("rejects shared state directory and non-private config file modes", () => {
  const directory = mkdtempSync(join(tmpdir(), "notify-shared-config-"));
  try {
    writeFileSync(join(directory, "config.json"), JSON.stringify({ schemaVersion: 2 }), { mode: 0o600 });
    chmodSync(directory, 0o755);
    const err = expectConfigError(() => loadConfig(directory), "CONFIG_INSECURE_PERMISSIONS");
    assert.ok(!err.message.includes(directory));

    chmodSync(directory, 0o700);
    chmodSync(join(directory, "config.json"), 0o200);
    expectConfigError(() => loadConfig(directory), "CONFIG_INSECURE_PERMISSIONS");
  } finally {
    chmodSync(directory, 0o700);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("attachment categories constrain both migrated and new callers without editing read-only files", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "notify-categories-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, "callers"), { mode: 0o700 });
  const global = { schemaVersion: 2, attachments: { allowedCategories: { image: ["png"], text: ["log", "json"] } } };
  const legacy = { schemaVersion: 2, keys: [{ id: "keyA01", tokenHash: hashA }], policy: { allowedAttachmentTypes: ["image/png"] } };
  const modern = {
    schemaVersion: 2,
    keys: [{ id: "keyB01", tokenHash: hashB }],
    policy: { allowedAttachmentCategories: { image: true, text: ["log"] } },
  };
  const files = [["config.json", global], ["callers/a.json", legacy], ["callers/b.json", modern]] as const;
  for (const [file, value] of files) writeFileSync(join(directory, file), JSON.stringify(value), { mode: 0o400 });
  const config = loadConfig(directory);
  for (const [file, value] of files) assert.ok(readFileSync(join(directory, file), "utf8") === JSON.stringify(value));
  assert.deepEqual(resolveCallerPolicy("a", config.callers.a.policy, config.attachments).allowedAttachmentSubtypes, ["png"]);
  assert.deepEqual(resolveCallerPolicy("b", config.callers.b.policy, config.attachments).allowedAttachmentSubtypes, ["png", "log"]);

  for (const policy of [
    { allowAttachments: true },
    { allowedAttachmentTypes: ["application/pdf"] },
    { allowedAttachmentCategories: { image: ["jpeg"] } },
    { allowedAttachmentCategories: { pdf: true } },
    { allowedAttachmentCategories: { text: ["png"] } },
    { allowedAttachmentCategories: { text: ["log", "log"] } },
    { allowedAttachmentCategories: { text: [] } },
    { allowedAttachmentCategories: { image: true }, allowAttachments: false },
    { allowedAttachmentCategories: { image: true }, allowedAttachmentTypes: ["image/png"] },
  ]) {
    expectConfigError(() => parseNotifyConfig(global, { a: { ...legacy, policy } }), "CONFIG_INVALID_POLICY");
  }
  expectConfigError(() => parseNotifyConfig({ schemaVersion: 2 }, { b: modern }), "CONFIG_INVALID_POLICY");
  for (const image of [true, [], ["webp"], ["png", "png"], ["pdf"]]) {
    assert.throws(() => parseNotifyConfig({ schemaVersion: 2, attachments: { allowedCategories: { image } } }, {}), ConfigError);
  }
});
