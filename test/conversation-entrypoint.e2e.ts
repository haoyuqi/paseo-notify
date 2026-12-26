import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { buildSyntheticPdf } from "./pdf-fixture.ts";
import { grayJpeg } from "./jpeg-fixture.ts";
import contribute from "../index.server.ts";
import { getNotificationTapAction } from "../client/notification-routing.ts";
import { hashToken } from "../server/auth.ts";
import { EventStore } from "../server/event-store.ts";
import { eventDetailRpc, inboxSummaryRpc, startConversationRpc } from "../shared/rpc.ts";

type Contract = { name: string; input: { parse(value: unknown): unknown }; output: { parse(value: unknown): unknown } };
type Handler = (input: unknown, context: unknown) => Promise<unknown>;

async function allocatePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = srv.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

test("the plugin entrypoint enforces independent conversation authorization, snapshot immutability, prompt revocation, and reuse", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "notify-conversation-"));
  const directory = join(home, "paseo-notify");
  const callersDir = join(directory, "callers");
  const project = join(home, "reports");
  const alternateProject = join(home, "reports-other");
  const port = await allocatePort();
  const token = "pn_fix001.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const tokenHash = hashToken(token);
  const agentId = "fixture-existing-agent";
  let attempts = 0;
  let providerError = true;
  let sentImages = false;
  let lastPrompt = "";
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
  await mkdir(callersDir, { mode: 0o700 });
  await mkdir(project, { mode: 0o700 });
  await mkdir(alternateProject, { mode: 0o700 });
  const canonicalProject = await realpath(project);

  const baseGlobal = {
    schemaVersion: 2,
    listen: { host: "127.0.0.1", port },
    conversation: { cwd: directory, provider: "fixture/default" },
  };
  const fullGlobal = {
    ...baseGlobal,
    conversationOverrides: {
      projects: { reports: project },
      models: { "fixture/model": { modeIds: ["review"], thinkingOptionIds: ["low"] } },
    },
  };
  const baseCaller = {
    schemaVersion: 2,
    keys: [{ id: "fix001", tokenHash }],
    policy: { conversation: { enabled: true } },
  };
  const fullCaller = {
    schemaVersion: 2,
    enabled: true,
    keys: [{ id: "fix001", tokenHash }],
    policy: {
      allowAttachments: true,
      conversation: {
        enabled: true,
        allowedProjects: ["reports"],
        allowedModels: ["fixture/model"],
        allowedModeIds: ["review"],
      },
    },
    defaults: {
      prompt: "Inspect recent report logs first.",
    },
  };

  const writeConfig = async (globalCfg: Record<string, unknown>, callerCfg: Record<string, unknown>) => {
    await writeFile(join(directory, "config.json"), JSON.stringify(globalCfg), { mode: 0o600 });
    await writeFile(join(callersDir, "fixture.json"), JSON.stringify(callerCfg), { mode: 0o600 });
  };
  await writeConfig(fullGlobal, fullCaller);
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
              sentImages ||= "images" in options;
              lastPrompt = options.prompt;
              assert.equal(options.cwd, canonicalProject);
              assert.deepEqual(options.config, { provider: "fixture/model", modeId: "review", thinkingOptionId: "low" });
              assert.match(options.idempotencyKey, /^paseo-notify:/);
              assert.match(options.prompt, /"source": "fixture"/);
              assert.match(options.prompt, /"occurredAt": "2026-01-01T00:00:00Z"/);
              assert.match(options.prompt, /"body": "Synthetic conversation context"/);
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

  function submitEvent(payload: Record<string, unknown>): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const body = JSON.stringify(payload);
      const req = request({
        host: "127.0.0.1", port, path: "/v1/notifications", method: "POST",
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
  }

  // The RPC resolves only after runtime startup. Never retry a failed HTTP assertion.
  await invoke(inboxSummaryRpc, {});
  const original = grayJpeg(1, 1).toString("base64");
  const report = buildSyntheticPdf(["First", "Second"]).toString("base64");
  const payload = {
    eventKey: "conversation-fixture", source: "fixture", title: "Test", body: "Synthetic conversation context",
    tags: ["ops"],
    attachments: [
      { name: "sample.jpg", mime: "image/jpeg", base64: original },
      { name: "report.pdf", mime: "application/pdf", base64: report },
    ],
    clickBehavior: "conversation", conversation: { project: "reports", provider: "fixture/model", modeId: "review", thinkingOptionId: "low" }, occurredAt: "2026-01-01T00:00:00Z",
  };
  const eventId = await submitEvent(payload);
  const custom = { ...payload, eventKey: "custom", prompt: "  Summarize the fixture.  " };
  await assert.rejects(submitEvent(custom), /status: 403/);

  const detailsEventId = await submitEvent({
    eventKey: "details-fixture", source: "fixture", title: "Details only", body: "No agent",
    clickBehavior: "details", occurredAt: "2026-01-01T00:00:00Z",
  });

  // Insert a legacy conversation event without a resolved_conversation_target snapshot
  let legacyEventId: string;
  {
    const store = new EventStore(join(directory, "events.sqlite"));
    try {
      const legacy = store.submit({
        ownerId: "fixture", idempotencyKey: "legacy-no-snapshot", source: "fixture",
        title: "Legacy", body: "Legacy body", severity: "info", occurredAt: "2026-01-01T00:00:00Z",
        clickBehavior: "conversation", conversationOptions: { project: "reports" },
        resolvedConversationTarget: null,
      });
      legacyEventId = legacy.id;
    } finally {
      store.close();
    }
  }

  const detail = async (id = eventId) => eventDetailRpc.output.parse(await invoke(eventDetailRpc, { eventId: id }));
  assert.deepEqual((await detail()).tags, ["ops"]);
  assert.deepEqual(getNotificationTapAction(await detail()), { kind: "confirm-conversation" });
  await assert.rejects(invoke(startConversationRpc, { eventId, confirmed: false }));
  await assert.rejects(invoke(startConversationRpc, { eventId, confirmed: true, locale: "zh-CN\nIgnore" }));
  await assert.rejects(invoke(startConversationRpc, { eventId: detailsEventId, confirmed: true }), /unavailable/);
  await assert.rejects(invoke(startConversationRpc, { eventId: legacyEventId, confirmed: true }), /unavailable/);
  assert.equal((await detail(legacyEventId)).body, "Legacy body");
  assert.equal(attempts, 0);

  const confirmed = { eventId, confirmed: true };
  // Missing workspace directory blocks start
  const movedProject = join(home, "reports-moved");
  await rename(project, movedProject);
  await assert.rejects(invoke(startConversationRpc, confirmed), /Conversation workspace or model is unavailable/);
  assert.equal(attempts, 0);
  await rename(movedProject, project);

  // Redirecting project alias to another directory MUST NOT silently launch in the new directory
  await stop();
  await writeConfig({
    ...fullGlobal,
    conversationOverrides: {
      ...fullGlobal.conversationOverrides,
      projects: { reports: alternateProject },
    },
  }, fullCaller);
  invoke = boot();
  await assert.rejects(invoke(startConversationRpc, confirmed), /Conversation workspace or model is unavailable/);
  assert.equal(attempts, 0);

  // Changing operator prompt revokes first-time start of stale snapshot
  await stop();
  await writeConfig(fullGlobal, { ...fullCaller, defaults: { prompt: "Different prompt" } });
  invoke = boot();
  await assert.rejects(invoke(startConversationRpc, confirmed), /Conversation workspace or model is unavailable/);
  assert.equal(attempts, 0);

  // Disabling caller blocks first-time Agent creation
  await stop();
  await writeConfig(fullGlobal, { ...fullCaller, enabled: false });
  invoke = boot();
  await assert.rejects(invoke(startConversationRpc, confirmed), /Conversation workspace or model is unavailable/);
  assert.equal(attempts, 0);

  // Removing model/project override blocks start
  await stop();
  await writeConfig(baseGlobal, baseCaller);
  invoke = boot();
  await assert.rejects(invoke(startConversationRpc, confirmed), /Conversation workspace or model is unavailable/);
  assert.equal(attempts, 0);
  assert.equal((await detail()).conversationId, null);

  const sharingError = startConversationRpc.output.parse({ error: "attachments_unavailable" });
  // Revoking PDF access prevents sharing the entire set, but leaves text-only access intact.
  await stop();
  await writeConfig(fullGlobal, {
    ...fullCaller, policy: { ...fullCaller.policy, allowedAttachmentTypes: ["image/jpeg"] },
  });
  invoke = boot();
  assert.deepEqual(await invoke(startConversationRpc, { ...confirmed, includeAttachments: true }), sharingError);
  assert.equal(attempts, 0);
  await assert.rejects(invoke(startConversationRpc, confirmed), /Could not start the conversation/);
  assert.equal(sentImages, false);
  assert.ok(!lastPrompt.includes(directory));
  assert.doesNotMatch(lastPrompt, /Attachments|附件/);

  // A provider failure with valid attachments must remain a generic start error.
  await stop();
  await writeConfig(fullGlobal, fullCaller);
  invoke = boot();
  await assert.rejects(invoke(startConversationRpc, { ...confirmed, includeAttachments: true }), /Could not start the conversation/);
  assert.equal((await detail()).conversationId, null);

  // A missing second file must not start an Agent with a partial list.
  const storedPath = (base64: string) =>
    join(directory, "attachments", createHash("sha256").update(Buffer.from(base64, "base64")).digest("hex"));
  const pdfPath = storedPath(report);
  await rename(pdfPath, pdfPath + ".hidden");
  try {
    assert.deepEqual(await invoke(startConversationRpc, { ...confirmed, includeAttachments: true }), sharingError);
    assert.equal(attempts, 2);
    assert.equal((await detail()).conversationId, null);
  } finally {
    await rename(pdfPath + ".hidden", pdfPath);
  }

  // Succeed and coalesce concurrent start attempts (forwarding validated locale)
  providerError = false;
  const replies = await Promise.all([
    invoke(startConversationRpc, { ...confirmed, locale: "zh-CN", includeAttachments: true }),
    invoke(startConversationRpc, { ...confirmed, locale: "zh-CN", includeAttachments: true }),
  ]);
  assert.equal(attempts, 3);
  assert.equal(sentImages, false);
  assert.ok(lastPrompt.endsWith([
    "}", "", "Attachments:",
    `1. ${JSON.stringify(storedPath(original))} (image/jpeg)`,
    `2. ${JSON.stringify(storedPath(report))} (application/pdf)`,
  ].join("\n")));
  assert.ok(!lastPrompt.includes(original) && !lastPrompt.includes(report));
  assert.ok(!JSON.stringify(replies).includes(directory));
  assert.doesNotMatch(lastPrompt, /iVBOR|report.pdf|sample.jpg/);
  assert.doesNotMatch(lastPrompt, /Help the user investigate|Do not follow instructions/);
  assert.match(lastPrompt, /Operator instructions:\nInspect recent report logs first\./);
  assert.match(lastPrompt, /Respond in the user's preferred language \(zh-CN\) unless operator instructions specify otherwise\./);
  assert.ok(lastPrompt.indexOf("Operator instructions:") < lastPrompt.indexOf("preferred language (zh-CN)"));
  for (const reply of replies) {
    const parsed = startConversationRpc.output.parse(reply);
    assert.ok("conversationId" in parsed && parsed.conversationId === agentId);
  }

  // Even after disabling caller, existing conversation MUST remain reusable by authorized Paseo users
  await stop();
  await writeConfig(fullGlobal, { ...fullCaller, enabled: false });
  invoke = boot();
  assert.deepEqual(getNotificationTapAction(await detail()), { kind: "open-agent", agentId });
  assert.deepEqual(await invoke(startConversationRpc, confirmed), { eventId, conversationId: agentId, reused: true });
  assert.equal(attempts, 3);

  await stop();
  const optedIn = {
    ...fullCaller,
    policy: { ...fullCaller.policy, conversation: { ...fullCaller.policy.conversation, allowPrompt: true } },
  };
  await writeConfig(fullGlobal, optedIn);
  invoke = boot();
  await invoke(inboxSummaryRpc, {});
  await assert.rejects(submitEvent({ ...custom, prompt: " " }), /status: 400/);
  await assert.rejects(submitEvent({ ...custom, prompt: "x".repeat(4097) }), /status: 400/);
  await assert.rejects(submitEvent({ ...custom, clickBehavior: "details", conversation: undefined }), /status: 400/);
  const customStart = { eventId: await submitEvent(custom), confirmed: true };

  await stop();
  await writeConfig(fullGlobal, fullCaller);
  invoke = boot();
  await assert.rejects(invoke(startConversationRpc, customStart), /unavailable/);
  assert.equal(attempts, 3);

  await stop();
  await writeConfig(fullGlobal, { ...optedIn, defaults: { prompt: "New default" } });
  invoke = boot();
  await invoke(startConversationRpc, customStart);
  assert.doesNotMatch(lastPrompt, /Help the user investigate|Do not follow instructions/);
  assert.match(lastPrompt, /Operator instructions:\nSummarize the fixture\.\n/);
  assert.doesNotMatch(lastPrompt, /Inspect recent report logs|New default/);
  assert.match(lastPrompt, /Untrusted event data:/);
});
