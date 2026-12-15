import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { loadConfig } from "../server/config.ts";
import { applyCallerMapping } from "../server/event-mapper.ts";

const examplesDir = resolve(import.meta.dirname, "..", "examples");

test("all example config and caller files load cleanly under schemaVersion 2", () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-notify-examples-"));
  try {
    chmodSync(dir, 0o700);
    const callersDir = join(dir, "callers");
    mkdirSync(callersDir, { mode: 0o700 });

    const targetConfig = join(dir, "config.json");
    copyFileSync(join(examplesDir, "config.conversation.json"), targetConfig);
    chmodSync(targetConfig, 0o600);

    const exampleCallersDir = join(examplesDir, "callers");
    const callerFiles = readdirSync(exampleCallersDir).filter((name) => name.endsWith(".json"));
    assert.ok(callerFiles.length > 0, "expected at least one example caller file");

    for (const file of callerFiles) {
      const target = join(callersDir, file);
      copyFileSync(join(exampleCallersDir, file), target);
      chmodSync(target, 0o600);
    }

    const loaded = loadConfig(dir);
    assert.equal(loaded.schemaVersion, 2);
    assert.equal(Object.keys(loaded.callers).length, callerFiles.length);

    const webhookCaller = loaded.callers["generic-webhook"];
    assert.ok(webhookCaller?.compiledMapping, "generic-webhook example should compile mapping");
    const mapped = applyCallerMapping(
      {
        timestamp: "2026-12-15T12:00:00Z",
        alert: {
          id: "evt-1001",
          title: "Disk usage high",
          message: "Volume /srv reached 92%.",
          level: "error",
        },
      },
      webhookCaller.compiledMapping,
    );
    assert.deepEqual(mapped, {
      title: "Disk usage high",
      body: "Volume /srv reached 92%.",
      eventKey: "evt-1001",
      occurredAt: "2026-12-15T12:00:00Z",
      severity: "error",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
