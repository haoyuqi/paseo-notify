import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../server/config.ts";

test("loads a private per-daemon config and rejects ambiguous caller tokens", () => {
  const directory = mkdtempSync(join(tmpdir(), "notify-config-"));
  const path = join(directory, "config.json");
  const token = "fixture_owner_token_for_test_only";
  try {
    writeFileSync(path, JSON.stringify({ tokens: { fixture: token } }), { mode: 0o600 });
    assert.deepEqual(loadConfig(directory).tokens, { fixture: token });
    writeFileSync(path, JSON.stringify({ tokens: { first: token, second: token } }));
    assert.throws(() => loadConfig(directory), /private and valid config/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
