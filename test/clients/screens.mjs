import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";

const home = process.env.PASEO_NOTIFY_TEST_HOME;
const endpoint = process.env.PASEO_NOTIFY_TEST_ENDPOINT;
const serverId = (await readFile(join(home, "server-id"), "utf8")).trim();
const desktop = process.argv[2] === "desktop";
let app;
let browser;

async function launchDesktop() {
  const port = 19231;
  app = spawn(process.env.PASEO_TEST_DESKTOP, [], {
    stdio: "ignore",
    env: {
      HOME: home, PATH: process.env.PATH, DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY,
      LANG: "en_US.UTF-8", PASEO_HOME: home, PASEO_LISTEN: endpoint,
      PASEO_ELECTRON_USER_DATA_DIR: join(home, "profile"),
      PASEO_ELECTRON_FLAGS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port} --disable-gpu`,
    },
  });
  for (let n = 0; n < 120; n++) {
    assert.equal(app.exitCode, null, "Paseo desktop exited during startup");
    const address = `http://127.0.0.1:${port}`;
    const status = await fetch(address + "/json/version").catch(() => null);
    if (status?.ok) {
      browser = await chromium.connectOverCDP(address);
      const context = browser.contexts()[0];
      for (let i = 0; i < 120; i++) {
        const page = context.pages().find(p => !p.url().startsWith("about:") && !p.url().startsWith("devtools:"));
        if (page && new URL(page.url()).hostname === "app") return page;
        await delay(250);
      }
      break;
    }
    await delay(250);
  }
  throw new Error("Desktop window did not appear");
}

async function openInbox(page) {
  page.setDefaultTimeout(30000);
  await page.addInitScript(({ serverId, endpoint }) => {
    const now = new Date().toISOString();
    const id = "direct:" + endpoint;
    localStorage.setItem("@paseo:daemon-registry", JSON.stringify([{
      serverId, label: "fixture", connections: [{ id, type: "directTcp", endpoint }],
      preferredConnectionId: id, createdAt: now, updatedAt: now,
    }]));
    localStorage.setItem("@paseo:onboarding", JSON.stringify({ completedAt: now }));
  }, { serverId, endpoint });
  if (desktop) {
    await page.waitForFunction(() => document.body?.innerText.length > 10);
    await page.evaluate(() => location.reload());
  }
  else await page.goto("http://" + endpoint);
  const prompt = page.getByTestId("plugin-execution-approval-plugin");
  await prompt.waitFor();
  assert.ok((await prompt.innerText()).includes("paseo-notify"));
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  const sidebarBtn = page.getByTestId("plugin-sidebar-paseo-notify-notifications");
  if (await sidebarBtn.count()) {
    await sidebarBtn.click();
  } else {
    await page.getByText("Paseo Notify", { exact: true }).first().click();
  }
  await page.getByText("Inbox", { exact: true }).waitFor();
  await page.getByText("Build completed", { exact: true }).waitFor();
  await page.getByText("Sensitive content. Open to view.", { exact: true }).waitFor();
  assert.equal(await page.getByText("Synthetic detail only").count(), 0);
}

try {
  let page;
  let peer;
  if (desktop) {
    page = await launchDesktop();
  } else {
    browser = await chromium.launch({ executablePath: process.env.PASEO_TEST_CHROMIUM });
    page = await browser.newPage();
    peer = await browser.newPage();
    await openInbox(peer);
  }
  await openInbox(page);
  const search = page.getByPlaceholder("Search title or body");
  await search.fill("build");
  await page.getByText("Private report", { exact: true }).waitFor({ state: "detached" });
  await page.getByText("Build completed", { exact: true }).click();
  await page.getByText("Synthetic summary", { exact: true }).first().waitFor();
  assert.equal(await page.getByTestId("pdf-preview-0").count(), 0);
  await page.getByTestId("image-preview-1").waitFor();
  await page.waitForFunction(() => {
    const preview = document.querySelector('[data-testid="image-preview-1"]');
    if (!preview) return false;
    const { width, height } = preview.getBoundingClientRect();
    return width > 0 && Math.abs(height - width * 9 / 16) < 1;
  }, undefined, { timeout: 8000 }).catch(async error => {
    console.log("preview-size", await page.getByTestId("image-preview-1").evaluate(el => {
      const rect = el.getBoundingClientRect();
      return [rect.width, rect.height, getComputedStyle(el).aspectRatio, el.querySelector("img")?.naturalWidth];
    }));
    throw error;
  });
  await page.getByTestId("pdf-expand-0").click();
  await page.getByTestId("pdf-preview-0").waitFor();
  assert.equal(await page.locator("iframe").count(), 0);
  await page.getByTestId("pdf-page-indicator-0").getByText("1 / 2", { exact: true }).waitFor();
  await page.getByTestId("pdf-next-0").click();
  await page.getByTestId("pdf-page-indicator-0").getByText("2 / 2", { exact: true }).waitFor();
  await page.getByTestId("pdf-fullscreen-open-0").click();
  await page.getByTestId("pdf-modal-page-0-0").waitFor();
  await page.getByTestId("pdf-modal-page-0-1").waitFor();
  await page.keyboard.press("Escape");
  await page.getByTestId("pdf-collapse-0").click();
  assert.equal(await page.getByTestId("pdf-preview-0").count(), 0);
  const start = page.getByRole("button", { name: "Start conversation", exact: true });
  await start.click();
  const share = page.getByRole("checkbox", { name: /Share attachment paths on this host/ });
  await share.waitFor();
  assert.equal(await share.isChecked(), false);
  await share.click();
  await share.getByText("☑", { exact: true }).waitFor();
  await page.getByRole("checkbox", { name: /Share attachment paths on this host/, checked: true }).waitFor();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await start.click();
  assert.equal(await share.isChecked(), false);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  if (peer) await peer.getByText("Build completed", { exact: true }).waitFor({ state: "detached" });
  await page.getByText("Clear filters", { exact: true }).first().click();
  await page.getByText("Private report", { exact: true }).click();
  await page.getByText("Synthetic detail only", { exact: true }).waitFor();
  if (peer) await peer.getByText("No unread notifications", { exact: true }).waitFor();
  console.log("Inbox search, read-on-open sync and private detail passed");
} finally {
  await browser?.close();
  app?.kill();
}
