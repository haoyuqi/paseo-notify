import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyCallerMapping,
  callerMappingSchema,
  compileCallerMapping,
  MappingCompileError,
  MappingExecutionError,
  truncateUtf16Safe,
} from "../server/event-mapper.ts";

test("compiles and executes Alertmanager, Grafana, Uptime Kuma, and Gatus mappings", () => {
  const alertmanager = compileCallerMapping(callerMappingSchema.parse({
    title: {
      path: ["commonAnnotations.summary", "commonLabels.alertname", "alerts[0].annotations.summary"],
      truncate: true,
    },
    body: {
      path: ["commonAnnotations.description", "alerts[0].annotations.description", "status"],
      truncate: true,
    },
    severity: {
      path: "commonLabels.severity",
      valueMap: { critical: "critical", warning: "warning", info: "info" },
      default: "warning",
    },
    tags: [{ path: "commonLabels", format: "key-value", keys: ["job", "severity"] }],
  }));

  const amEvent = applyCallerMapping({
    status: "firing",
    commonLabels: { alertname: "HighCPU", job: "api", severity: "critical", secretLabel: "ignored" },
    commonAnnotations: { summary: "CPU high on api-1" },
    alerts: [{ annotations: { description: "95% CPU for 5m" } }],
    conversation: { project: "evil" },
  }, alertmanager);

  assert.deepEqual(amEvent, {
    title: "CPU high on api-1",
    body: "95% CPU for 5m",
    severity: "critical",
    tags: ["job=api", "severity=critical"],
  });

  const uptimeKuma = compileCallerMapping(callerMappingSchema.parse({
    title: { path: ["monitor.name", "msg"], truncate: true },
    body: { path: ["msg", "heartbeat.msg"], truncate: true },
    severity: {
      path: "heartbeat.status",
      valueMap: { "0": "error", "1": "info", "2": "warning", "3": "info" },
      default: "warning",
    },
  }));

  // Numeric zero must be preserved as "0" -> "error"
  const kumaDown = applyCallerMapping({
    heartbeat: { status: 0, msg: "ECONNREFUSED" },
    monitor: { name: "Prod API" },
    msg: "[Prod API] [Down] ECONNREFUSED",
  }, uptimeKuma);
  assert.equal(kumaDown.title, "Prod API");
  assert.equal(kumaDown.severity, "error");

  // Test notification with null heartbeat & monitor falls back cleanly
  const kumaTest = applyCallerMapping({
    heartbeat: null,
    monitor: null,
    msg: "Uptime Kuma test notification",
  }, uptimeKuma);
  assert.equal(kumaTest.title, "Uptime Kuma test notification");
  assert.equal(kumaTest.body, "Uptime Kuma test notification");
  assert.equal(kumaTest.severity, "warning");

  const grafana = compileCallerMapping(callerMappingSchema.parse({
    title: { path: ["title", "commonLabels.alertname"], truncate: true },
    body: { path: ["message", "status"], truncate: true },
    severity: { path: "status", valueMap: { firing: "error", resolved: "info" }, default: "warning" },
  }));
  const grafanaEvent = applyCallerMapping({
    status: "resolved",
    title: "[RESOLVED] Disk space",
    message: "Disk usage back to 60%",
  }, grafana);
  assert.equal(grafanaEvent.severity, "info");

  const gatus = compileCallerMapping(callerMappingSchema.parse({
    title: { template: "[{{state}}] {{name}}", truncate: true },
    body: { path: "description" },
    severity: { path: "state", valueMap: { TRIGGERED: "error", RESOLVED: "info" } },
  }));
  const gatusEvent = applyCallerMapping({
    name: "Checkout API",
    description: "Status 500 != 200",
    state: "TRIGGERED",
  }, gatus);
  assert.equal(gatusEvent.title, "[TRIGGERED] Checkout API");
  assert.equal(gatusEvent.severity, "error");
});

test("rejects forbidden path segments, malformed templates, and unsafe runtime values", () => {
  assert.throws(
    () => compileCallerMapping(callerMappingSchema.parse({
      title: { path: "__proto__.polluted" },
      body: { path: "msg" },
    })),
    MappingCompileError,
  );
  assert.throws(
    () => compileCallerMapping(callerMappingSchema.parse({
      title: { path: "a.constructor.name" },
      body: { path: "msg" },
    })),
    MappingCompileError,
  );
  assert.throws(
    () => compileCallerMapping(callerMappingSchema.parse({
      title: { template: "Hello {{unclosed" },
      body: { path: "msg" },
    })),
    MappingCompileError,
  );

  const strictMapper = compileCallerMapping(callerMappingSchema.parse({
    eventKey: { path: "id" },
    title: { template: "[{{status}}] {{name}}" },
    body: { path: "body" },
    severity: { path: "level", valueMap: { high: "error" } },
    sensitive: { path: "priv" },
  }));

  // Missing required eventKey fails instead of falling back to UUID
  assert.throws(
    () => applyCallerMapping({ status: "ok", name: "a", body: "b" }, strictMapper),
    MappingExecutionError,
  );
  // Unsafe numeric identifier fails
  assert.throws(
    () => applyCallerMapping({ id: 9007199254740993, status: "ok", name: "a", body: "b" }, strictMapper),
    MappingExecutionError,
  );
  // Unknown enum without default fails
  assert.throws(
    () => applyCallerMapping({ id: "1", status: "ok", name: "a", body: "b", level: "unknown" }, strictMapper),
    MappingExecutionError,
  );
  // Non-boolean sensitive without valueMap fails
  assert.throws(
    () => applyCallerMapping({ id: "1", status: "ok", name: "a", body: "b", priv: "false" }, strictMapper),
    MappingExecutionError,
  );
  // Non-scalar title fails
  assert.throws(
    () => applyCallerMapping({ id: "1", status: { nested: true }, name: "a", body: "b" }, strictMapper),
    MappingExecutionError,
  );
});

test("truncates UTF-16 safely without splitting surrogate pairs and only when opt-in", () => {
  const emoji = "🚀"; // 2 UTF-16 code units
  const repeated = emoji.repeat(10); // 20 code units
  const truncated = truncateUtf16Safe(repeated, 6);
  assert.ok(truncated.length <= 6);
  assert.ok(truncated.endsWith("…"));
  // Verify no lone surrogate
  assert.equal(Buffer.from(truncated, "utf8").toString("utf8"), truncated);

  const nonTruncating = compileCallerMapping(callerMappingSchema.parse({
    title: { template: "{{a}}-{{a}}" },
    body: { path: "b" },
  }));
  assert.throws(
    () => applyCallerMapping({ a: "x".repeat(100), b: "ok" }, nonTruncating),
    MappingExecutionError,
  );

  const truncating = compileCallerMapping(callerMappingSchema.parse({
    title: { template: "{{a}}-{{a}}", truncate: true },
    body: { path: "b", truncate: true },
  }));
  const mapped = applyCallerMapping({ a: "x".repeat(100), b: "y".repeat(40_000) }, truncating);
  assert.equal(mapped.title.length, 160);
  assert.equal(mapped.body.length, 32_768);

  // Leading whitespace + emoji right across the 160-unit and 32,768-unit boundaries must remain well-formed UTF-16
  const edgeTemplate = compileCallerMapping(callerMappingSchema.parse({
    title: { template: "{{a}}", truncate: true },
    body: { template: "  {{prefix}}: {{b}}", truncate: true },
  }));
  const edgeMapped = applyCallerMapping({
    a: ` ${"x".repeat(159)}😀`,
    prefix: "alert",
    b: `${"y".repeat(32_760)}🚀tail`,
  }, edgeTemplate);
  assert.ok(edgeMapped.title.length <= 160);
  assert.equal(Buffer.from(edgeMapped.title, "utf8").toString("utf8"), edgeMapped.title);
  assert.ok(edgeMapped.title.endsWith("…"));
  assert.ok(edgeMapped.body.length <= 32_768);
  assert.equal(Buffer.from(edgeMapped.body, "utf8").toString("utf8"), edgeMapped.body);
  assert.ok(edgeMapped.body.endsWith("…"));
});

test("mapping preserves explicit false, defaults unknown labels to sensitive and validates tag shapes", () => {
  const mapping = compileCallerMapping(callerMappingSchema.parse({
    title: { path: "title" },
    body: { path: "body" },
    sensitive: { path: ["visibility", "fallback"], valueMap: { public: false }, default: true },
    tags: [{ path: "tags" }, { path: "meta", format: "key-value", keys: ["region", "count"] }],
  }));
  const input = { title: "Test", body: "Synthetic", fallback: "public" };
  const mapped = applyCallerMapping({
    ...input, visibility: null, tags: ["ops", "  "], meta: { region: null, count: 0, extra: "ignored" },
  }, mapping);
  assert.equal(mapped.sensitive, false);
  assert.deepEqual(mapped.tags, ["ops", "count=0"]);
  assert.equal(applyCallerMapping({ ...input, visibility: "unknown" }, mapping).sensitive, true);
  assert.deepEqual(applyCallerMapping({ ...input, tags: "ops" }, mapping).tags, ["ops"]);
  for (const invalid of [{ tags: ["ok", 1] }, { tags: {} }, { meta: [] }]) {
    assert.throws(() => applyCallerMapping({ ...input, ...invalid }, mapping), MappingExecutionError);
  }
});
