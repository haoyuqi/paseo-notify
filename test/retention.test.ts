import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventStore } from "../server/event-store.ts";
import { ONE_SHOT_FAILED_RETENTION_MS, sweepRetention } from "../server/retention.ts";

test("retention removes unreferenced plugin files only", () => {
  const directory = mkdtempSync(join(tmpdir(), "notify-retention-"));
  const retained = "a".repeat(64);
  try {
    for (const name of [retained, "b".repeat(64), `${"c".repeat(64)}.tmp`, "notes.txt"]) {
      writeFileSync(join(directory, name), "fixture");
    }
    const cutoffs: string[] = [];
    const storage = {
      purgeExpired(cutoff: string) { cutoffs.push(cutoff); },
      attachmentHashes() { return new Set([retained]); },
    };
    sweepRetention(storage, directory, 30, new Date("2026-03-15T12:00:00Z"));
    assert.deepEqual(cutoffs, ["2026-02-13T12:00:00.000Z"]);
    assert.deepEqual(readdirSync(directory).sort(), [retained, "notes.txt"]);
    assert.throws(() => sweepRetention(storage, directory, 0), RangeError);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("expired accepted events release attachments only after the last live reference", () => {
  const directory = mkdtempSync(join(tmpdir(), "notify-retention-store-"));
  const store = new EventStore(join(directory, "events.sqlite"));
  const sha256 = "d".repeat(64);
  try {
    writeFileSync(join(directory, sha256), "fixture");
    const input = {
      ownerId: "fixture", source: "fixture", title: "Test", body: "Synthetic body",
      severity: "info", occurredAt: "2026-01-01T00:00:00Z",
      attachments: [{ name: "fixture.png", mime: "image/png", size: 7, sha256 }],
    };
    const accepted = store.submit({ ...input, idempotencyKey: "accepted" });
    const failed = store.submit({ ...input, idempotencyKey: "failed" });
    const later = new Date(Date.parse(failed.createdAt) + 32 * 86_400_000);
    store.markAccepted(input.ownerId, accepted.id);
    sweepRetention(store, directory, 30, later);
    assert.equal(store.getById(accepted.id), undefined);
    assert.equal(store.getById(failed.id)?.status, "failed");
    assert.ok(readdirSync(directory).includes(sha256));
    store.markAccepted(input.ownerId, failed.id);
    sweepRetention(store, directory, 30, later);
    assert.equal(store.getById(failed.id), undefined);
    assert.ok(!readdirSync(directory).includes(sha256));
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("retention sweeps orphaned unaccepted one-shot events while preserving explicit-key failed events", () => {
  const directory = mkdtempSync(join(tmpdir(), "notify-retention-oneshot-"));
  const store = new EventStore(join(directory, "events.sqlite"));
  try {
    const base = {
      ownerId: "fixture", source: "fixture", title: "Test", body: "Synthetic body",
      severity: "info", occurredAt: "2026-01-01T00:00:00Z",
    };
    const oneShotFailed = store.submit({ ...base, idempotencyKey: "gen-1", explicitEventKey: false });
    const explicitFailed = store.submit({ ...base, idempotencyKey: "exp-1", explicitEventKey: true });

    // Before TTL passes, both remain
    sweepRetention(store, directory, 30, new Date(Date.parse(oneShotFailed.createdAt) + 60_000));
    assert.equal(store.getById(oneShotFailed.id)?.status, "failed");
    assert.equal(store.getById(explicitFailed.id)?.status, "failed");

    // After ONE_SHOT_FAILED_RETENTION_MS passes, in-flight one-shot is preserved while orphaned one-shot is purged
    const inFlight = store.submit({ ...base, idempotencyKey: "gen-inflight", explicitEventKey: false });
    sweepRetention(
      store,
      directory,
      30,
      new Date(Date.parse(inFlight.createdAt) + ONE_SHOT_FAILED_RETENTION_MS + 1_000),
      new Set([inFlight.id]),
    );
    assert.equal(store.getById(oneShotFailed.id), undefined);
    assert.equal(store.getById(inFlight.id)?.status, "failed");
    assert.equal(store.getById(explicitFailed.id)?.status, "failed");
    assert.deepEqual(store.countFailedEvents("fixture"), {
      caller: 1,
      global: 1,
      oneShotCaller: 1,
      oneShotGlobal: 1,
    });
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
