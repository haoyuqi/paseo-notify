import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server.ts";
import { getNotificationTapAction } from "../client/notification-routing.ts";
import { eventDetailRpc, startConversationRpc } from "../shared/rpc.ts";

type Contract = { name: string; input: { parse(value: unknown): unknown }; output: { parse(value: unknown): unknown } };
type Handler = (input: unknown, context: unknown) => Promise<unknown>;

test("the plugin entrypoint requires confirmation and reuses the Agent after restart", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "notify-conversation-"));
  const directory = join(home, "paseo-notify");
  const socketPath = join(directory, "submit.sock");
  const project = join(home, "reports");
  const token = "fixture_owner_token_for_test_only";
  const agentId = "fixture-existing-agent";
  let attempts = 0;
  let providerError = true;
  let cleanup: ReturnType<typeof contribute> | undefined;
  const previousHome = process.env.PASEO_HOME;
  async function stop() {
    const stopPlugin = cleanup;
    cleanup = undefined;
    await stopPlugin?.();
  }
  t.after(async () => {
    try { await stop(); }
    finally {
      if (previousHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previousHome;
      await rm(home, { recursive: true, force: true });
    }
  });

  await mkdir(directory, { mode: 0o700 });
  await mkdir(project, { mode: 0o700 });
  const baseConfig = { tokens: { fixture: token }, conversation: { cwd: directory, provider: "fixture/default" } };
  const fullConfig = {
    ...baseConfig,
    conversationOverrides: {
      projects: { reports: project },
      models: { "fixture/model": { modeIds: ["review"], thinkingOptionIds: ["low"] } },
    },
  };
  const writeConfig = (config: typeof baseConfig) =>
    writeFile(join(directory, "config.json"), JSON.stringify(config), { mode: 0o600 });
  await writeConfig(fullConfig);
  process.env.PASEO_HOME = home;

  function boot() {
    const handlers = new Map<string, { contract: Contract; handler: Handler }>();
    cleanup = contribute({
      handle(contract: Contract, handler: Handler) { handlers.set(contract.name, { contract, handler }); },
      notifications: { async send() { return { status: "sent", notificationId: "fixture" }; } },
    } as unknown as PluginServerContext);

    return async (contract: Contract, input: unknown) => {
      const registered = handlers.get(contract.name);
      assert.ok(registered);
      const result = await registered.handler(registered.contract.input.parse(input), {
        paseo: {
          agents: {
            async create(options: { cwd: string; config: { provider: string; modeId?: string; thinkingOptionId?: string }; idempotencyKey: string; prompt: string }) {
              attempts++;
              assert.equal(options.cwd, project);
              assert.deepEqual(options.config, { provider: "fixture/model", modeId: "review", thinkingOptionId: "low" });
              assert.match(options.idempotencyKey, /^paseo-notify:/);
              assert.match(options.prompt, /Source: fixture\nOccurred at: 2026-01-01T00:00:00Z/);
              assert.ok(options.prompt.endsWith("Synthetic conversation context"));
              if (providerError) throw new Error("Synthetic provider failure");
              return { id: agentId };
            },
          },
        },
      });
      return registered.contract.output.parse(result);
    };
  }

  let invoke = boot();
  for (let attempt = 0; attempt < 50; attempt++) {
    if (await stat(socketPath).then((file) => file.isSocket(), () => false)) break;
    await delay(20);
  }

  const eventId = await new Promise<string>((resolve, reject) => {
    const body = JSON.stringify({
      eventKey: "conversation-fixture", source: "fixture", title: "Test", body: "Synthetic conversation context",
      clickBehavior: "conversation", conversation: { project: "reports", provider: "fixture/model", modeId: "review", thinkingOptionId: "low" }, occurredAt: "2026-01-01T00:00:00Z",
    });
    const req = request({
      socketPath, path: "/v1/notifications", method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": Buffer.byteLength(body) },
    }, (response) => {
      let data = "";
      response.setEncoding("utf8").on("data", (chunk: string) => { data += chunk; });
      response.on("end", () => {
        if (response.statusCode !== 201) return reject(new Error(`Unexpected fixture status: ${response.statusCode}`));
        try { resolve(eventDetailRpc.input.parse({ eventId: JSON.parse(data).id }).eventId); }
        catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.end(body);
  });

  const detail = async () => eventDetailRpc.output.parse(await invoke(eventDetailRpc, { eventId }));
  assert.deepEqual(getNotificationTapAction(await detail()), { kind: "confirm-conversation" });
  await assert.rejects(invoke(startConversationRpc, { eventId, confirmed: false }));
  assert.equal(attempts, 0);

  const confirmed = { eventId, confirmed: true };
  const movedProject = join(home, "reports-moved");
  await rename(project, movedProject);
  await assert.rejects(invoke(startConversationRpc, confirmed), /Conversation workspace or model is unavailable/);
  assert.equal(attempts, 0);
  await rename(movedProject, project);

  await stop();
  await writeConfig(baseConfig);
  invoke = boot();
  await assert.rejects(invoke(startConversationRpc, confirmed), /Conversation workspace or model is unavailable/);
  assert.equal(attempts, 0);
  assert.equal((await detail()).conversationId, null);

  await stop();
  await writeConfig(fullConfig);
  invoke = boot();
  await assert.rejects(invoke(startConversationRpc, confirmed), /Could not start the conversation/);
  assert.equal((await detail()).conversationId, null);

  providerError = false;
  const replies = await Promise.all([
    invoke(startConversationRpc, confirmed),
    invoke(startConversationRpc, confirmed),
  ]);
  assert.equal(attempts, 2);
  assert.ok(replies.every((reply) => startConversationRpc.output.parse(reply).conversationId === agentId));

  await stop();
  invoke = boot();
  assert.deepEqual(getNotificationTapAction(await detail()), { kind: "open-agent", agentId });
  assert.deepEqual(await invoke(startConversationRpc, confirmed), { eventId, conversationId: agentId, reused: true });
  assert.equal(attempts, 2);
});
