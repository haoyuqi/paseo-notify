import assert from "node:assert/strict";
import { test } from "node:test";
import { createConversations } from "../server/conversations.ts";

const event = { id: "fixture", source: "sample", occurredAt: "2026-01-01T00:00:00Z", body: "Test", conversationId: null };
const config = { cwd: "/tmp", provider: "example/model" };

test("creates one conversation with context for simultaneous confirmations", async () => {
  const conversations = createConversations();
  let created = 0;
  let stored = 0;
  const start = () => conversations.start(event, config, async ({ prompt, idempotencyKey }) => {
    created++;
    assert.match(prompt, /Source: sample/);
    assert.ok(prompt.endsWith("Test"));
    assert.equal(idempotencyKey, "paseo-notify:fixture");
    return { id: "new" };
  }, () => { stored++; });
  assert.deepEqual(await Promise.all([start(), start()]), ["new", "new"]);
  assert.equal(created, 1);
  assert.equal(stored, 1);
});

test("reuses the persisted conversation without a provider call", async () => {
  const conversations = createConversations();
  const id = await conversations.start({ ...event, conversationId: "existing" }, config,
    async () => assert.fail("unexpected provider call"), () => assert.fail("unexpected save"));
  assert.equal(id, "existing");
});

test("retries with the same upstream creation key when local association fails", async () => {
  const existing = new Map<string, { id: string }>();
  const attempts: string[] = [];
  const create = async ({ idempotencyKey }: { idempotencyKey: string }) => {
    attempts.push(idempotencyKey);
    const previous = existing.get(idempotencyKey);
    if (previous) return previous;
    const agent = { id: "created-agent" };
    existing.set(idempotencyKey, agent);
    return agent;
  };
  await assert.rejects(createConversations().start(event, config, create, () => {
    throw new Error("Synthetic association write failure");
  }), /association write failure/);
  let associated: string | undefined;
  const recovered = await createConversations().start(event, config, create, (id) => { associated = id; });
  assert.equal(associated, recovered);
  assert.deepEqual(attempts, ["paseo-notify:fixture", "paseo-notify:fixture"]);
  assert.equal(existing.size, 1);
});
