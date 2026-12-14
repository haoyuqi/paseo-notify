import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { hashToken } from "../server/auth.ts";
import { ConfigError, loadConfig, parseNotifyConfig } from "../server/config.ts";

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

test("loads a valid versioned config and rejects legacy tokens or bad schemaVersion", () => {
  const directory = mkdtempSync(join(tmpdir(), "notify-config-"));
  const path = join(directory, "config.json");
  try {
    const valid = {
      schemaVersion: 1,
      callers: {
        fixture: { keys: [{ id: "keyA01", tokenHash: hashA }] },
      },
    };
    writeFileSync(path, JSON.stringify(valid), { mode: 0o600 });
    const loaded = loadConfig(directory);
    assert.equal(loaded.schemaVersion, 1);
    assert.equal(loaded.callers.fixture?.keys[0]?.tokenHash, hashA);

    // Legacy tokens config
    writeFileSync(path, JSON.stringify({ tokens: { fixture: tokenA } }), { mode: 0o600 });
    expectConfigError(() => loadConfig(directory), "CONFIG_INVALID_VERSION");

    // String schemaVersion or future version
    writeFileSync(path, JSON.stringify({ ...valid, schemaVersion: "1" }), { mode: 0o600 });
    expectConfigError(() => loadConfig(directory), "CONFIG_INVALID_VERSION");
    writeFileSync(path, JSON.stringify({ ...valid, schemaVersion: 2 }), { mode: 0o600 });
    expectConfigError(() => loadConfig(directory), "CONFIG_INVALID_VERSION");

    // Mixed legacy + new
    writeFileSync(path, JSON.stringify({ ...valid, tokens: { fixture: tokenA } }), { mode: 0o600 });
    const mixedError = expectConfigError(() => loadConfig(directory), "CONFIG_UNKNOWN_FIELD");
    assert.ok(!mixedError.message.includes("tokens"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("rejects duplicate JSON keys, duplicate key IDs, and duplicate token hashes without leaking secrets", () => {
  const directory = mkdtempSync(join(tmpdir(), "notify-config-dup-"));
  const path = join(directory, "config.json");
  try {
    writeFileSync(path, `{"schemaVersion":1,"schemaVersion":1,"callers":{}}`, { mode: 0o600 });
    expectConfigError(() => loadConfig(directory), "CONFIG_DUPLICATE_FIELD");

    // Escaped duplicate key
    writeFileSync(path, `{"schemaVersion":1,"callers":{},"\\u0063allers":{}}`, { mode: 0o600 });
    expectConfigError(() => loadConfig(directory), "CONFIG_DUPLICATE_FIELD");

    // Duplicate key ID across callers
    const dupIdErr = expectConfigError(() => parseNotifyConfig({
      schemaVersion: 1,
      callers: {
        first: { keys: [{ id: "shared1", tokenHash: hashA }] },
        second: { keys: [{ id: "shared1", tokenHash: hashB }] },
      },
    }), "CONFIG_DUPLICATE_KEY_ID");
    assert.ok(!dupIdErr.message.includes(hashA));

    // Duplicate tokenHash across callers
    const dupHashErr = expectConfigError(() => parseNotifyConfig({
      schemaVersion: 1,
      callers: {
        first: { keys: [{ id: "keyA01", tokenHash: hashA }] },
        second: { keys: [{ id: "keyB01", tokenHash: hashA }] },
      },
    }), "CONFIG_DUPLICATE_TOKEN_HASH");
    assert.ok(!dupHashErr.message.includes(hashA));

    // Invalid tokenHash format does not echo the bad value
    const badHash = "sha256:NOT_VALID_SECRET_VALUE";
    const badHashErr = expectConfigError(() => parseNotifyConfig({
      schemaVersion: 1,
      callers: {
        first: { keys: [{ id: "keyA01", tokenHash: badHash }] },
      },
    }), "CONFIG_INVALID_TOKEN_HASH");
    assert.ok(!badHashErr.message.includes("NOT_VALID_SECRET_VALUE"));

    // Token accidentally pasted as a caller key must be rejected even when the rest of the config is valid,
    // and must NEVER be echoed in error paths
    const validWithTokenCallerErr = expectConfigError(() => parseNotifyConfig({
      schemaVersion: 1,
      callers: {
        [tokenA]: { keys: [{ id: "keyA01", tokenHash: hashA }] },
      },
    }), "CONFIG_INVALID_FIELD");
    assert.ok(!validWithTokenCallerErr.message.includes(tokenA));
    assert.ok(validWithTokenCallerErr.issues.every((issue) => !issue.path?.includes(tokenA)));

    const leakedKeyErr = expectConfigError(() => parseNotifyConfig({
      schemaVersion: 1,
      callers: {
        [tokenA]: { keys: [{ id: "keyA01", tokenHash: badHash }] },
      },
    }), "CONFIG_INVALID_FIELD");
    assert.ok(!leakedKeyErr.message.includes(tokenA));
    assert.ok(!leakedKeyErr.message.includes("NOT_VALID_SECRET_VALUE"));
    assert.ok(leakedKeyErr.issues.every((issue) => !issue.path?.includes(tokenA)));

    // __proto__ key rejected in config.json
    writeFileSync(path, `{"schemaVersion":1,"callers":{},"__proto__":{"polluted":true}}`, { mode: 0o600 });
    expectConfigError(() => loadConfig(directory), "CONFIG_UNKNOWN_FIELD");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("validates conversation policy cross-references and rejects empty or conflicting allowlists", () => {
  const baseGlobal = {
    schemaVersion: 1,
    conversation: { cwd: "/srv/default", provider: "example/default", modeId: "plan" },
    conversationOverrides: {
      projects: { backups: "/srv/backups" },
      models: { "example/alt": { modeIds: ["review"], thinkingOptionIds: ["low"] } },
    },
  };

  // Valid policy
  const ok = parseNotifyConfig({
    ...baseGlobal,
    callers: {
      ops: {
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
      },
    },
  });
  assert.equal(ok.callers.ops?.policy?.conversation?.enabled, true);

  // Disabled conversation with allowlists
  expectConfigError(() => parseNotifyConfig({
    ...baseGlobal,
    callers: {
      ops: {
        keys: [],
        policy: { conversation: { enabled: false, allowedProjects: ["backups"] } },
      },
    },
  }), "CONFIG_INVALID_POLICY");

  // Unknown project
  expectConfigError(() => parseNotifyConfig({
    ...baseGlobal,
    callers: {
      ops: {
        keys: [],
        policy: { conversation: { enabled: true, allowedProjects: ["missing"] } },
      },
    },
  }), "CONFIG_UNKNOWN_PROJECT");

  // Unknown model
  expectConfigError(() => parseNotifyConfig({
    ...baseGlobal,
    callers: {
      ops: {
        keys: [],
        policy: { conversation: { enabled: true, allowedModels: ["example/missing"] } },
      },
    },
  }), "CONFIG_UNKNOWN_MODEL");

  // Incompatible modeId for allowed model
  expectConfigError(() => parseNotifyConfig({
    ...baseGlobal,
    callers: {
      ops: {
        keys: [],
        policy: {
          conversation: {
            enabled: true,
            allowedModels: ["example/alt"],
            allowedModeIds: ["plan"],
          },
        },
      },
    },
  }), "CONFIG_INVALID_POLICY");

  // Enabled conversation without global default when allowedProjects omitted
  expectConfigError(() => parseNotifyConfig({
    schemaVersion: 1,
    callers: {
      ops: {
        keys: [],
        policy: { conversation: { enabled: true } },
      },
    },
  }), "CONFIG_INVALID_POLICY");

  // Empty allowlist
  expectConfigError(() => parseNotifyConfig({
    ...baseGlobal,
    callers: {
      ops: {
        keys: [],
        policy: { allowedSources: [] },
      },
    },
  }), "CONFIG_INVALID_POLICY");
});

test("rejects a shared state directory even if its configuration file is private", () => {
  const directory = mkdtempSync(join(tmpdir(), "notify-shared-config-"));
  try {
    writeFileSync(join(directory, "config.json"), JSON.stringify({
      schemaVersion: 1,
      callers: { fixture: { keys: [{ id: "keyA01", tokenHash: hashA }] } },
    }), { mode: 0o600 });
    chmodSync(directory, 0o755);
    const err = expectConfigError(() => loadConfig(directory), "CONFIG_INSECURE_PERMISSIONS");
    assert.ok(!err.message.includes(directory));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
