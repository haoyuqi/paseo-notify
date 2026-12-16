import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createAuthenticator, hashToken } from "../server/auth.ts";
import { loadConfig } from "../server/config.ts";

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "notify-migration-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const token = randomBytes(32).toString("base64url");
  const source = join(directory, "config.json");
  const backup = join(directory, "config.v0.1.bak");
  const callers = join(directory, "callers");
  const job = join(callers, "job.json");
  const original = JSON.stringify({
    tokens: { job: token, other: randomBytes(32).toString("hex") },
    socketPath: join(directory, "old.sock"), retentionDays: 12,
    conversation: { cwd: directory, provider: "test/model" },
  });
  writeFileSync(source, original, { mode: 0o600 });
  return { directory, token, source, backup, callers, job, original };
}

test("upgrades unversioned tokens once and honors key revocation", t => {
  const { directory, token, source, backup, callers, job, original } = fixture(t);
  const config = loadConfig(directory);
  assert.equal(config.retentionDays, 12);
  assert.equal(config.conversation?.cwd, directory);
  assert.equal(config.callers.job?.policy?.conversation?.enabled, true);
  assert.equal(config.listen.port, 6766);
  assert.equal(statSync(callers).mode & 0o777, 0o700);
  for (const file of [source, backup, job]) assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(readFileSync(backup, "utf8") === original);
  assert.equal(readFileSync(source, "utf8").includes("tokens"), false);
  assert.equal(readFileSync(source, "utf8").includes("socketPath"), false);
  assert.equal(readFileSync(job, "utf8").includes(token), false);
  assert.ok(config.callers.job?.keys[0]?.tokenHash === hashToken(token));
  assert.deepEqual(loadConfig(directory), config);
  const header = ["Bearer " + token];
  assert.ok(createAuthenticator(config).authenticate(header).ok);
  config.callers.job!.keys[0]!.revokedAt = new Date().toISOString();
  assert.equal(createAuthenticator(config).authenticate(header).ok, false);
});

test("resumes a partial publication without overwriting existing callers", t => {
  const { directory, source, backup, callers, job } = fixture(t);
  const config = loadConfig(directory);
  unlinkSync(source);
  linkSync(backup, source);
  unlinkSync(join(callers, "other.json"));
  const inode = statSync(job).ino;
  assert.deepEqual(loadConfig(directory), config);
  assert.equal(statSync(job).ino, inode);
});

test("conflicting files and invalid legacy tokens leave the original intact", t => {
  const { directory, source, backup, callers, job, original } = fixture(t);
  mkdirSync(callers, { mode: 0o700 });
  writeFileSync(job, "{}", { mode: 0o600 });
  assert.throws(() => loadConfig(directory), /CONFIG_MIGRATION_FAILED/);
  assert.ok(readFileSync(source, "utf8") === original);
  assert.equal(readFileSync(job, "utf8"), "{}");
  assert.equal(existsSync(backup), false);
  unlinkSync(job);
  writeFileSync(source, JSON.stringify({ tokens: { job: "invalid" } }));
  assert.throws(() => loadConfig(directory), /CONFIG_MIGRATION_FAILED/);
  assert.equal(existsSync(backup), false);
  assert.equal(existsSync(job), false);
});
