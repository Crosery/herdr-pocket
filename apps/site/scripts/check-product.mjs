// Exercise the production Pages artifact, including opaque, out-of-process H5 frames.
// No relay, credentials, agent processes, or image-based substitutes for actions.
import assert from "node:assert/strict";
import { preview } from "vite";
import puppeteer from "puppeteer-core";
import { resolveChromeBinary, BROWSER_LAUNCH_TIMEOUT_MS } from "../../../scripts/verify/scorecard/chromeHarness.mjs";

const executablePath = resolveChromeBinary();
assert.ok(executablePath, "Install Chrome or set CHROME_PATH to verify the built website");
const server = await preview({ preview: { port: 0, open: false } });
let browser;
try {
  browser = await puppeteer.launch({ executablePath, pipe: true, headless: true, timeout: BROWSER_LAUNCH_TIMEOUT_MS });
  const page = await browser.newPage();
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  page.on("console", msg => { if (msg.type() === "error") errors.push(msg.text()); });
  page.on("response", res => { if (res.status() >= 400) errors.push(res.status() + " " + new URL(res.url()).pathname); });
  const url = server.resolvedUrls.local[0];
  // Public release discovery is optional and rate-limited, not part of this
  // hermetic demo. Block it in the parent target only (not its OOPIFs).
  await page.evaluateOnNewDocument(() => {
    if (window !== window.top) return;
    const request = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const uri = new URL(input instanceof Request ? input.url : input, location.href);
      return uri.origin === "https://api.github.com" && uri.pathname.endsWith("/releases")
        ? Promise.resolve(Response.json([])) : request(input, init);
    };
  });
  const frame = async kind => {
    const host = '[data-product="' + kind + '"]';
    const load = host + " .product-status button";
    await page.waitForSelector(host + " iframe," + load);
    if (await page.$(load)) await page.click(load);
    const handle = await page.waitForSelector('[data-product="' + kind + '"][data-ready=true] iframe');
    const child = await handle.contentFrame();
    assert.ok(child);
    assert.equal(await child.evaluate(() => window.origin), "null", "must not share site credentials");
    return child;
  };
  // Puppeteer's frame offsets do not include the outer CSS scale. Translate
  // a hit-tested point into a real pointer click through both viewports.
  async function press(kind, selector) {
    const child = await frame(kind);
    await child.waitForSelector(selector, { visible: true });
    const point = await child.$eval(selector, el => {
      const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
      if (!el.contains(document.elementFromPoint(x, y))) throw Error("Obscured demo control");
      return [x / innerWidth, y / innerHeight];
    });
    const [x,y] = await page.$eval('[data-product="' + kind + '"] iframe', (el,[u,v]) => {
      const r = el.getBoundingClientRect(), x = r.left + u * r.width, y = r.top + v * r.height;
      if (document.elementFromPoint(x, y) !== el) throw Error("Obscured demo frame");
      return [x, y];
    }, point);
    await page.mouse.click(x, y);
  }
  for (const screen of [{width:1440,height:900}, {width:960,height:720}, {width:390,height:844}]) {
    await page.goto("about:blank");
    await page.setViewport(screen);
    await page.goto(url, { waitUntil:"domcontentloaded" });
    // Center the cover actions in the band otherwise occupied by the sticky
    // header. Their real hit targets must remain operable while scrolling.
    await page.$eval("#hero-dl-btn", el => scrollBy({top:el.getBoundingClientRect().top,behavior:"instant"}));
    await page.waitForFunction(() => ["#hero-dl-btn", "#watch-film-btn"].every(id => {
      const el = document.querySelector(id), r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }));
    await page.evaluate(() => scrollTo({top:0,behavior:"instant"}));
    const phone = await frame("mobile");
    const switcher = await page.$eval("[data-surface=desk]", el => el.getBoundingClientRect().width > 0);
    if (!switcher) await (await frame("desktop")).waitForSelector(".ask-deck-opt");
    await page.$eval("#live-pair", el => el.scrollIntoView({block:"center",behavior:"instant"}));
    await press("mobile", ".mp-v3-task-row");
    await phone.waitForSelector(".ask-deck-opt", { visible:true });
    await phone.waitForFunction(() => {
      const cancel = document.querySelector(".ask-deck-foot-btn");
      if (!cancel) return false;
      const r = cancel.getBoundingClientRect();
      return cancel.contains(document.elementFromPoint(r.left + r.width/2, r.top + r.height/2));
    });
    const choice = await phone.$eval(".ask-deck-opt-title", el => el.textContent.trim());
    assert.ok(choice);
    await press("mobile", ".ask-deck-opt");
    if (switcher) await page.click("[data-surface=desk]");
    const desk = await frame("desktop");
    for (const f of [desk, phone]) {
      await f.waitForFunction(() => document.body.textContent.includes("演示已选择") && !document.querySelector(".ask-deck-opt"));
      const text = await f.evaluate(() => document.body.innerText);
      assert.ok(text.includes("演示已选择 · " + choice), "both layouts must confirm the exact choice");
      assert.doesNotMatch(text, /演示已选择保留现状/, "affirmative choice is not a refusal");
    }
    await page.click("#lab-mode");
    await desk.waitForSelector("html[data-theme=dark]");
    await page.click("#lab-expand");
    await page.waitForSelector("#live-pair[data-expanded]");
    await page.click("[data-surface=phone]");
    await page.waitForSelector("[data-product=mobile] iframe", {visible:true});
    await page.click("[data-surface=desk]");
    await page.waitForSelector("[data-product=desktop] iframe", {visible:true});
    await page.click("#lab-expand");
    assert.equal(desk, await frame("desktop"), "expand/return must not reload the chat");
    await page.click("#lab-reset");
    const fresh = await frame("desktop");
    assert.notEqual(desk, fresh);
    await fresh.waitForSelector(".ask-deck-opt", { visible:true });
    await page.$eval("#live-pair", el => el.scrollIntoView({block:"center", behavior:"instant"}));
    await press("desktop", ".ask-deck-foot-btn");
    await fresh.waitForSelector(".ask-deck-opt", {hidden:true});
    await page.click(".story-examples > summary");
    for (const scenario of await page.$$("[data-demo-mode]")) {
      await scenario.click();
      assert.equal(await scenario.evaluate(el => el.getAttribute("aria-selected")), "true");
    }
    await page.click(".story-examples > summary");
    await page.$eval("#wb-shell", el => el.scrollIntoView({behavior:"instant",block:"center"}));
    const lower = await frame("workbench");
    for (const [tab, selector] of [
      ["xiaoyang",".asst-composer-wrap"],
      ["tasks",'[data-testid="task-board-view"]'],
      ["terminal",'.ctms-pill[data-mode="term"]'],
      ["workbench",".ask-deck-opt"],
    ]) {
      await page.click("[data-live-tab=" + tab + "]");
      await lower.waitForSelector(selector, { visible:true });
      if (tab === "xiaoyang") {
        for (const [id, phrase] of [["waiting","刚核对过当前演示会话"], ["todos","待办任务"], ["files","已查看演示工作区目录"]]) {
          await page.click("[data-live-prompt=" + id + "]:enabled");
          await lower.waitForFunction(phrase => document.body.innerText.includes(phrase), {}, phrase);
        }
      }
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.evaluate(() => scrollTo({top:0,behavior:"instant"}));
    await page.waitForFunction(() => {
      const lang = document.querySelector("#lang-toggle"), r = lang.getBoundingClientRect();
      return r.top >= 0 && lang.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2));
    });
    const initialIsEn = await page.evaluate(() => document.documentElement.lang === "en");
    const [firstLangSelector, secondLangSelector] = initialIsEn
      ? ["html[lang^=zh]", "html[lang=en]"]
      : ["html[lang=en]", "html[lang^=zh]"];
    await page.click("#lang-toggle");
    await page.waitForSelector(firstLangSelector);
    assert.equal(fresh, await frame("desktop"), "changing the site language preserves the client");
    await page.click("#lang-toggle");
    await page.waitForSelector(secondLangSelector);
    console.log("PASS", screen, "choice, receipt, theme, devices, expand, restore, reset, cancel, examples, 4 chapters, 3 assistant starters and language");
  }
  assert.deepEqual(errors, []);
  await page.close();
} finally {
  await browser?.close();
  await server.close();
}
