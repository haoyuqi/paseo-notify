import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { loadConfig } from "../server/config.ts";
import { applyCallerMapping, MappingExecutionError } from "../server/event-mapper.ts";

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

test("caller setup creates private matching credentials and refuses to overwrite an installation", () => {
  const home = mkdtempSync(join(tmpdir(), "notify-callers-"));
  const root = join(home, "paseo-notify");
  const setup = (id: string) => execFileSync(process.execPath, [join(examplesDir, "setup.mjs"), id], {
    env: { PASEO_HOME: home },
    stdio: "pipe",
  });
  const ids = ["shell", "uptime-kuma", "restic", "airflow", "jenkins", "grafana"];
  try {
    for (const id of ids) {
      setup(id);
      const tokenPath = join(root, id + ".token");
      const curlPath = join(root, id + ".curl");
      const configPath = join(root, "callers", id + ".json");
      for (const path of [tokenPath, curlPath, configPath]) {
        assert.equal(statSync(path).mode & 0o777, 0o600);
      }
      const token = readFileSync(tokenPath, "utf8");
      const caller = JSON.parse(readFileSync(configPath, "utf8"));
      const key = caller.keys[0];
      assert.ok(token.startsWith("pn_" + key.id + "."));
      assert.ok(key.tokenHash === "sha256:" + createHash("sha256").update(token).digest("hex"));
      assert.ok(readFileSync(curlPath, "utf8") === `header = "Authorization: Bearer ${token}"\n`);
      assert.throws(() => setup(id));
      assert.ok(readFileSync(tokenPath, "utf8") === token);
    }
    const global = join(root, "config.json");
    copyFileSync(join(examplesDir, "config.conversation.json"), global);
    chmodSync(global, 0o600);
    const { callers } = loadConfig(root);
    assert.deepEqual(Object.keys(callers).sort(), ids.sort());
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
    rmSync(home, { recursive: true, force: true });
  }
});
