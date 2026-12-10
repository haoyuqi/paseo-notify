import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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
