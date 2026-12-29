import assert from "node:assert/strict";
import test from "node:test";
import { ACTION_CHAIN_FULL_PROBE_MS } from "@herdr-pocket/protocol";
import { actionChainGallery } from "./_actionChainGallery.mjs";
import { findHeadlessChromeBinary, HeadlessCdpSession } from "./_headlessBrowserHelper.mjs";

test("shared capabilities: one browser, truthful model badges, compact switch hit targets and explicit slow retry", async t => {
  const chrome = findHeadlessChromeBinary();
  assert.ok(chrome, "the desktop gallery guard needs Chromium");
  const gallery = await actionChainGallery();
  t.after(() => gallery.close());
  const browser = await HeadlessCdpSession.launch(chrome);
  t.after(() => browser.close());
  await browser.goto(gallery.url);
  const selector = (id: string) => `document.querySelector('[data-testid="${id}"]')`;
  const click = async (id: string) => {
    await browser.waitFor(selector(id));
    await browser.evalJson(selector(id) + ".click()");
  };
  await click("marketplace-audience-shared");
  await browser.waitFor("!document.querySelector('[data-testid=\"mkt-section-assistant-sdk\"]')");
  assert.equal(await browser.evalJson("[...document.querySelectorAll('.mkt-card-title')].filter(e => e.textContent.includes('AI 浏览器')).length"), 1);
  for (const id of ["herdr", "uniflo", "workspace"]) {
    const text = await browser.evalJson<string>(selector("sdk-plugin-card-" + id) + ".textContent");
    assert.match(text, /已就绪 · 内置能力/);
    assert.doesNotMatch(text, /小羊模型|联网测试/);
  }
  const badge = selector("action-chain-model-label") + ".textContent";
  assert.match(await browser.evalJson<string>(badge), /已自动复用小羊模型/);
  for (const [width, height] of [[1440, 1080], [390, 844]] as const) {
    await browser.setViewport(width, height);
    for (const theme of ["light", "dark"]) {
      const failures = await browser.evalJson(`(async () => {
        document.documentElement.dataset.theme = "${theme}";
        const bad = [];
        for (const b of document.querySelectorAll('.mkt-pack-tools button, .mkt-card-actions button')) {
          b.scrollIntoView({block:"center", behavior:"instant"});
          await new Promise(requestAnimationFrame);
          const rect = b.getBoundingClientRect(), card = b.closest('.mkt-card').getBoundingClientRect();
          const hit = document.elementFromPoint(rect.x + rect.width/2, rect.y + rect.height/2);
          if (rect.left < Math.max(card.left,0) || rect.right > Math.min(card.right,innerWidth) ||
              rect.top < 0 || rect.bottom > innerHeight || !b.contains(hit)) bad.push(b.outerHTML);
        }
        return bad;
      })()`);
      assert.deepEqual(failures, [], theme + " " + width);
    }
  }
  // Pre-marketplace clients only persisted an enabled flag. Switching off
  // must preserve a record and allow switching back on without a reinstall.
  for (const id of ["ext-plugin-card-computer-use", "sdk-plugin-card-browser"]) {
    const toggle = selector(id) + `?.querySelector('[role="switch"]')`;
    for (const state of [false, true]) {
      await browser.waitFor(toggle + "?.disabled === false");
      await browser.evalJson(toggle + ".click()");
      await browser.waitFor(toggle + `?.getAttribute("aria-checked") === "${state}"`);
    }
  }
  await click("sdk-plugin-params-btn-browser");
  await browser.waitFor(selector("sdk-plugin-detail-page"));
  await browser.evalJson('window.dispatchEvent(new KeyboardEvent("keydown", { key:"ArrowLeft", altKey:true, bubbles:true }))');
  await click("action-chain-card-config-btn");
  await browser.evalJson("window.slowDecision = true");
  await click("action-chain-probe-inherited-btn");
  await browser.waitFor(selector("action-chain-probe-inherited-btn") + "?.textContent.includes('完整测试')");
  assert.match(await browser.evalJson<string>(selector("action-chain-probe-result") + ".textContent"), /不影响模型设置/);
  await click("action-chain-probe-inherited-btn");
  await browser.waitFor(selector("action-chain-probe-result") + "?.textContent.includes('连通正常')");
  assert.deepEqual(await browser.evalJson("window.probes"), [{ backend: null }, { backend: null, timeoutMs: ACTION_CHAIN_FULL_PROBE_MS }]);
  await browser.evalJson('window.dispatchEvent(new KeyboardEvent("keydown", { key:"ArrowLeft", altKey:true, bubbles:true }))');
  await browser.waitFor(selector("action-chain-model-label"));
  assert.match(await browser.evalJson<string>(badge), /已联网测通/);
  await browser.evalJson("window.setDecision(true)");
  await browser.waitFor(badge + ".includes('独立快决策模型')");
  assert.doesNotMatch(await browser.evalJson<string>(badge), /已联网测通|已自动复用/);
  assert.deepEqual(await browser.evalJson("window.errors"), []);
  assert.deepEqual(browser.consoleErrors, []);
  assert.deepEqual(browser.pageErrors, []);
});
