import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventStore } from "../server/event-store.ts";
import { sweepRetention } from "../server/retention.ts";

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
    const queued = store.submit({ ...input, idempotencyKey: "queued" });
    const later = new Date(Date.parse(queued.createdAt) + 32 * 86_400_000);
    store.markAccepted(input.ownerId, accepted.id);
    sweepRetention(store, directory, 30, later);
    assert.equal(store.getById(accepted.id), undefined);
    assert.equal(store.getById(queued.id)?.status, "queued");
    assert.ok(readdirSync(directory).includes(sha256));
    store.markAccepted(input.ownerId, queued.id);
    sweepRetention(store, directory, 30, later);
    assert.equal(store.getById(queued.id), undefined);
    assert.ok(!readdirSync(directory).includes(sha256));
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
