const assert = require('node:assert/strict');
const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  try {
    await page.setContent(`<!doctype html>
      <html><head><meta charset="utf-8"><title>Synthetic CI failure</title>
      <style>body{font:16px system-ui;background:#f4f6f8;color:#18212b;margin:0;padding:64px}
      main{max-width:760px;margin:auto;background:white;border:1px solid #d6dce3;border-radius:12px;padding:32px}
      h1{color:#a32125}code{background:#f1f3f5;padding:3px 6px;border-radius:4px}</style></head>
      <body><main><h1>Synthetic integration check failed</h1>
      <p>Playwright opened this generated page in Chromium.</p>
      <p>Expected: <code>PASS</code> · Observed: <code>FAIL</code></p>
      <p>No production data or external application was used.</p></main></body></html>`);

    try {
      const observed = await page.locator('code').last().textContent();
      assert.equal(observed, 'PASS', 'synthetic browser assertion must fail');
    } catch (error) {
      await page.screenshot({ path: `${process.env.WORKSPACE}/jenkins-failure.png`, fullPage: true });
      throw error;
    }
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
