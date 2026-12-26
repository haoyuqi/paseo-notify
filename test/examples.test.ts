import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { loadConfig } from "../server/config.ts";
import { applyCallerMapping, MappingExecutionError } from "../server/event-mapper.ts";

const examplesDir = resolve(import.meta.dirname, "..", "examples");

test("non-conversation examples load without a default Agent target", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "notify-examples-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const callersDir = join(dir, "callers");
  mkdirSync(callersDir, { mode: 0o700 });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ schemaVersion: 2 }), { mode: 0o600 });
  const ids = ["airflow", "jenkins", "restic", "shell", "uptime-kuma", "backup-job", "generic-webhook"];
  for (const id of ids) {
    const file = join(callersDir, `${id}.json`);
    copyFileSync(join(examplesDir, "callers", `${id}.json`), file);
    chmodSync(file, 0o600);
  }
  const { callers } = loadConfig(dir);
  for (const id of ids) {
    assert.ok(callers[id]);
    assert.ok(!callers[id].policy?.conversation?.enabled);
  }
  assert.equal(callers.shell.policy?.maxSeverity, "warning");
});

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

    const { callers } = loaded;
    assert.deepEqual(callers.airflow.policy?.allowedAttachmentTypes, ["application/pdf"]);
    assert.deepEqual(callers.jenkins.policy?.allowedAttachmentTypes, ["image/png"]);

    const uptime = callers["uptime-kuma"].compiledMapping;
    assert.ok(uptime);
    for (const [status, severity] of [[0, "error"], [1, "info"], [2, "warning"]] as const) {
      const time = "2026-01-01 10:00:00";
      const mapped = applyCallerMapping({
        monitor: { id: 1, name: "Test" },
        heartbeat: { status, time },
        msg: "Synthetic status",
      }, uptime);
      assert.deepEqual(mapped, {
        title: "Test",
        body: "Synthetic status",
        eventKey: `uptime-kuma-1-${status}-${time}`,
        severity,
      });
    }

    // A missing status also leaves the event key incomplete.
    assert.throws(() => applyCallerMapping({
      monitor: { id: 1, name: "Test" },
      heartbeat: { time: "2026-01-01 10:00:00" },
      msg: "Synthetic status",
    }, uptime), MappingExecutionError);

    const grafana = callers.grafana;
    assert.ok(grafana.compiledMapping);
    assert.ok(grafana.policy?.requireSensitive);
    assert.equal(grafana.defaults?.clickBehavior, "conversation");
    assert.ok(!grafana.policy?.conversation?.allowPrompt);
    const alert = applyCallerMapping(
      { title: "Test", message: "Synthetic alert", status: "firing", prompt: "ignored" },
      grafana.compiledMapping,
    );
    assert.deepEqual(alert, { title: "Test", body: "Synthetic alert", severity: "error" });
    for (const [status, expected] of [["resolved", "info"], ["unknown", "warning"]]) {
      const mapped = applyCallerMapping({ title: "Test", message: "Test", status }, grafana.compiledMapping);
      assert.equal(mapped.severity, expected);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
