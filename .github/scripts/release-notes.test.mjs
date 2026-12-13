import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { collectChanges, makeNotes, previewVersion, validateTag } from "./release-notes.mjs";

function fixtureRepository(t) {
  const cwd = mkdtempSync(join(tmpdir(), "paseo-release-test-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const git = (...args) => execFileSync("git", args, {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  }).trimEnd();
  git("init", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.test");
  git("config", "commit.gpgsign", "false");
  git("config", "tag.gpgsign", "false");
  const commit = (version, message) => {
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ version }));
    git("add", "package.json");
    git("commit", "-m", message);
    return git("rev-parse", "HEAD");
  };
  return { git, commit };
}

test("validates annotated and lightweight tags and binds them to the push commit", (t) => {
  const { git, commit } = fixtureRepository(t);
  const original = commit("0.1.0", "send plain text alerts");
  git("tag", "-a", "v0.1.0", "-m", "Release");
  const annotated = git("rev-parse", "refs/tags/v0.1.0");
  const next = commit("0.2.0", "retry notifications");
  git("tag", "v0.2.0");
  git("update-ref", "refs/remotes/origin/main", next);

  assert.equal(validateTag("v0.1.0", annotated, git), original);
  assert.equal(validateTag("v0.2.0", next, git), next);
  assert.throws(() => validateTag("v0.2.0", original, git), /does not match/u);
  assert.throws(() => validateTag("v0.2.0", "refs/heads/main", git), /does not match/u);
});

test("rejects unsafe tag input, tags outside main, and package version mismatch", (t) => {
  const { git, commit } = fixtureRepository(t);
  const main = commit("0.1.0", "send plain text alerts");
  git("update-ref", "refs/remotes/origin/main", main);
  git("tag", "v0.2.0");
  commit("0.3.0", "unmerged change");
  git("tag", "v0.3.0");
  assert.throws(() => validateTag("v0.2.0", "", git), /versions differ/u);
  assert.throws(() => validateTag("v0.3.0", "", git), /merge-base/u);
  for (const tag of ["--help", "v00.2.0", "v0.3.0-rc.1", "v0.2.0\nsha=other", "v0.2.0\n"]) {
    assert.throws(() => validateTag(tag, "", git), /Expected a stable/u);
  }
});

test("previews the package version and pinned main commit without creating a tag", async (t) => {
  const { git, commit } = fixtureRepository(t);
  const sha = commit("0.1.0", "send custom notifications");
  git("update-ref", "refs/remotes/origin/main", sha);
  const unmerged = commit("0.2.0", "preview only main");

  assert.deepEqual(previewVersion(sha, git), { tag: "v0.1.0", sha });
  assert.equal(git("tag", "--list"), "");
  assert.throws(() => previewVersion(unmerged, git), /merge-base/u);
  const { markdown } = await makeNotes({
    repository: "haoyuqi/paseo-notify",
    tag: "v0.1.0",
    ref: sha,
    changes: collectChanges("v0.1.0", sha, git),
  });
  assert.ok(markdown.includes(`**Full Changelog**: https://github.com/haoyuqi/paseo-notify/commits/${sha}`));
  assert.ok(!markdown.includes("README.md"));
});

test("uses only the prior reachable stable tag and includes the initial release history", (t) => {
  const { git, commit } = fixtureRepository(t);
  const first = commit("0.2.0", "send plain text alerts");
  git("tag", "v0.2.0");
  git("tag", "v9.0.0");
  const previous = commit("0.10.0", "open alert details");
  git("tag", "v0.10.0");
  const latest = commit("0.11.0", "retry delivery");
  git("tag", "v0.11.0");
  git("tag", "v0.11.0-rc.1");
  commit("0.10.1", "change after the target");
  git("tag", "v0.10.1");

  assert.deepEqual(collectChanges("v0.2.0", first, git), {
    previous: undefined,
    commits: [{ sha: first, subject: "send plain text alerts" }],
    truncated: false,
  });
  assert.equal(collectChanges("v0.10.0", previous, git).previous, "v0.2.0");
  assert.deepEqual(collectChanges("v0.11.0", latest, git), {
    previous: "v0.10.0",
    commits: [{ sha: latest, subject: "retry delivery" }],
    truncated: false,
  });
});

const input = {
  repository: "haoyuqi/paseo-notify",
  tag: "v0.1.0",
  changes: { commits: [{ sha: "a".repeat(40), subject: "Send [alerts] to @fixture" }] },
  config: {
    baseUrl: "https://example.test/gateway/v1/",
    token: "non-credential-test-fixture",
    model: "fixture/model",
  },
};

function response(entries, finish_reason = "stop") {
  return Response.json({ choices: [{ finish_reason, message: { content: JSON.stringify({ entries }) } }] });
}

test("uses the existing AI contract and publishes only validated bilingual text", async () => {
  const { markdown, warning } = await makeNotes({ ...input, fetchImpl: async (url, request) => {
    assert.equal(url, "https://example.test/gateway/v1/chat/completions");
    assert.equal(request.method, "POST");
    assert.equal(request.redirect, "error");
    assert.equal(request.headers.Authorization, `Bearer ${input.config.token}`);
    assert.ok(request.signal instanceof AbortSignal);
    const body = JSON.parse(request.body);
    assert.equal(body.model, input.config.model);
    assert.equal(body.reasoning_effort, "high");
    assert.equal(body.stream, false);
    assert.deepEqual(JSON.parse(body.messages[1].content), ["Send [alerts] to @fixture"]);
    return response([{ en: "Send <alerts> to @fixture.", zh: "发送通知。" }]);
  } });
  assert.equal(warning, undefined);
  assert.match(markdown, /Send &#60;alerts&#62; to &#64;fixture\./u);
  assert.match(markdown, /发送通知。/u);
  assert.ok(markdown.includes("**Full Changelog**: https://github.com/haoyuqi/paseo-notify/commits/v0.1.0"));
  assert.ok(!markdown.includes("README.md"));
  assert.ok(!markdown.includes(input.config.token));
});

test("uses linked Git history when config is unavailable or the gateway fails", async (t) => {
  const cases = [
    { name: "missing secrets", config: {} },
    { name: "cleartext endpoint", config: { ...input.config, baseUrl: "http://example.test" } },
    { name: "embedded credentials", config: { ...input.config, baseUrl: "https://user@example.test" } },
    { name: "network failure", fetchImpl: async () => { throw new Error(input.config.token); } },
    { name: "HTTP error", fetchImpl: async () => new Response(input.config.token, { status: 429 }) },
    { name: "truncated completion", fetchImpl: async () => response([{ en: "a", zh: "b" }], "length") },
    { name: "oversized response", fetchImpl: async () => new Response("x".repeat(192 * 1024 + 1)) },
    { name: "non-JSON output", fetchImpl: async () => new Response("invalid") },
    { name: "reflected token", fetchImpl: async () => response([{ en: input.config.token, zh: "b" }]) },
    { name: "link in completion", fetchImpl: async () => response([{ en: "Go to https://example.test", zh: "b" }]) },
  ];
  for (const { name, ...overrides } of cases) {
    await t.test(name, async () => {
      let fetched = false;
      const { markdown, warning } = await makeNotes({ ...input, ...overrides, fetchImpl: async (...args) => {
        fetched = true;
        return overrides.fetchImpl(...args);
      } });
      assert.equal(fetched, Boolean(overrides.fetchImpl));
      assert.match(markdown, /Send \\\[alerts\\\] to &#64;fixture/u);
      assert.match(markdown, /\/commit\/a{40}\)/u);
      assert.match(warning, /Using Git changes/u);
      assert.ok(!warning.includes(input.config.token));
      assert.ok(!markdown.includes(input.config.token));
    });
  }
});
