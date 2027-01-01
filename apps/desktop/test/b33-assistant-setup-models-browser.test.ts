import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

// Real catalog, settings clients, controlled component and Pocket controls. All HTTP responses live
// in this browser instance, including test and save acknowledgements. No account or API key is used.
const entry = `
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { PROVIDER_PRESETS } from "@herdr-pocket/protocol";
import "/src/styles/tokens.css";
import "/src/styles/app.css";

const csp = document.createElement("meta");
csp.httpEquiv = "Content-Security-Policy";
csp.content = "default-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; connect-src 'self'";
document.head.append(csp);
const calls = [], unexpected = [], choices = [], writes = [];
const host = { id: "studio", name: "电脑", kind: "host", online: true };
const preset = PROVIDER_PRESETS.find(p => p.auth !== "none");
const custom = { id: "custom", label: "测试服务", baseUrl: location.origin + "/gateway", protocol: "openai",
  key: {set: false, hint: null}, auth: "none", from: "phone" };
const builtin = { ...preset, key: {set: true, hint: null}, from: "server" };
const original = { rev: 1, providers: [custom, builtin], models: [
  {provider: custom.id, model:"same", effort:"high"}, {provider:builtin.id, model:"same"}] };
const family = { id:"codex", label:"Codex", available:true, supportsModelSelect:true, supportsSessionResume:true };
const blocked = { ...family, id:"claude", label:"Claude", authRequired:true };
let failCloud = false, failTest = false, failSave = false, denyTool = false;
window.fetch = async (url, init) => {
  const {origin, pathname, searchParams} = new URL(url, location.href);
  const body = init?.body && JSON.parse(init.body);
  if (origin !== location.origin) { unexpected.push("external"); throw new Error("non-local request"); }
  calls.push(pathname);
  const json = value => Response.json(value);
  const fail = () => Response.json({error:{code:"unavailable"}}, {status:503});
  if (pathname === "/v1/assistant/acp/harnesses") return json({ deviceId: host.id, harnesses:[family, blocked] });
  if (pathname === "/v1/assistant/acp/models" && searchParams.get("harness") === family.id) {
    return json({ deviceId:host.id, harness:family.id, health:denyTool ? "quota_exhausted" : "healthy",
      models: denyTool ? [] : [{id:"family/one",label:"Sibling"}, {id:"family/two",label:"Sibling"}] });
  }
  if (pathname === "/v1/assistant/config/models" && (searchParams.get("provider") === custom.id || body?.provider?.auth === "none"))
    return failCloud ? fail() : json({models:["same", "added", "added"]});
  if (pathname === "/v1/assistant/config/test" && body?.provider?.auth === "none") return json({ok:!failTest});
  if (pathname === "/v1/assistant/config" && init.method === "POST" && body.providers?.[0]?.auth === "none") {
    writes.push(body);
    if (failSave) return fail();
    return json({...original,rev:original.rev+1,providers:[...original.providers,{...body.providers[0],key:{set:false}}]});
  }
  unexpected.push(pathname);
  return fail();
};
const { settingsStore } = await import("/src/lib/store.ts");
settingsStore.set({ server: location.origin, deviceId: "fixture" });
const { fetchAcpHarnesses, clearAcpDiscoveryCache } = await import("/src/lib/assistant.ts");
const { MAX_MODELS } = await import("/src/views/settings/modelTests.ts");
const { AssistantSetupModels } = await import("/src/components/AssistantSetupModels.tsx");
const root = createRoot(document.getElementById("test"));
const by = id => document.querySelector('[data-testid="setup-' + id + '"]');
const frame = () => new Promise(done => requestAnimationFrame(() => done()));
let generation = 0;
window.run = {
  by, choices, calls, writes, unexpected, original, preset: preset.id,
  flags(opts) {
    failCloud = !!opts.cloud;
    failTest = !!opts.test;
    failSave = !!opts.save;
    denyTool = !!opts.deny;
  },
  async mount(theme, state) {
    document.documentElement.dataset.theme = theme;
    flushSync(() => root.render(null));
    clearAcpDiscoveryCache();
    const offline = state === "offline";
    const harnesses = offline ? [] : (await fetchAcpHarnesses(host.id, true)).harnesses;
    const cfg = state === "full" ? { ...original, models: Array.from({length:MAX_MODELS},(_,i) =>
      i ? {provider:custom.id, model:"another-"+i} : original.models[0]) } : original;
    const selected = offline ? null : {mode:"acp",harnessId:family.id,modelId:"",recommended:true};
    choices.length = writes.length = calls.length = 0;
    const props = { key: ++generation, cfg, selected, onlineHosts:offline ? [] : [host],
      deviceId:offline ? "" : host.id, harnesses, scanning:state === "scanning",
      onSelect:choice => choices.push(choice), onRefresh:()=>calls.push("refresh"), onDeviceChange:()=>{} };
    window.run.update = patch => flushSync(() => root.render(h("div", { className:"pk-dialog", style:{maxWidth: "28rem"} },
      h(AssistantSetupModels, {...props, ...patch}))));
    window.run.update({});
    await document.fonts.ready;
    await Promise.all(document.getAnimations().filter(a => a.effect.getTiming().iterations !== Infinity).map(a => a.finished));
    await frame();
  },
  options: () => [...document.querySelectorAll('[data-testid="setup-model-option"]')].map(b => b.dataset.modelId),
  async target(id, model) {
    await frame();
    const el = model === undefined ? (by(id)?.querySelector('[role="combobox"]') ?? by(id)) : [...document.querySelectorAll('[data-model-id]')].find(b => b.dataset.modelId === model);
    if (!el) throw new Error("Missing " + id + ": " + document.body.innerText);
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width/2, y = rect.top + rect.height/2;
    return { x, y, visible: !el.disabled && el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}) &&
      rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight,
      hit: el.contains(document.elementFromPoint(x,y)),
      fits:[document.documentElement,by("models"),el].every(e => e.scrollWidth <= e.clientWidth) };
  },
};
`;

test("assistant setup only offers discovered models; drafts are reversible and cannot overwrite services or truncate the chain", async t => {
  await runRendererProbe(t, {
    entry, entries: ["src/components/AssistantSetupModels.tsx", "src/components/AssistantAvatarChooser.tsx"],
  }, async page => {
    const read = (expr: string) => page.evalJson("run." + expr);
    const click = async (id: string, model?: string) => {
      const target = await read(`target(${JSON.stringify(id)},${JSON.stringify(model)})`);
      assert.ok(target.visible && target.hit && target.fits, id + ": " + JSON.stringify(target));
      for (const type of ["mousePressed", "mouseReleased"]) {
        await page.send("Input.dispatchMouseEvent", { type, x:target.x, y:target.y, button:"left", clickCount:1 });
      }
    };
    const type = async (id: string, text: string) => {
      await click(id);
      await page.send("Input.insertText", { text });
    };
    for (const [width, height] of [[390, 844], [1440, 900]]) {
      await page.setViewport(width, height);
      for (const theme of ["light", "dark"]) {
        await read(`mount("${theme}")`);
        assert.equal(await read('by("harness-claude").disabled'), true);
        await click("harness-codex");
        await page.waitFor("run.options().length > 0");
        assert.deepEqual(await read("options().sort()"), ["family/one", "family/two"]);
        await type("model-search", "Sibling");
        for (const type of ["rawKeyDown", "keyUp"]) {
          await page.send("Input.dispatchKeyEvent", { type, key:"Enter", code:"Enter", windowsVirtualKeyCode:13 });
        }
        assert.deepEqual(await read("choices"), [], "ambiguous results must never pick the first model");
        await click("model-option", "family/two");
        await click("model-auto");
        const picks = await read("choices");
        assert.deepEqual(picks.map(c => [c.harnessId, c.modelId, c.recommended]), [["codex","family/two",false],["codex","",false]]);
        await read("update({selected:run.choices[0],manual:true})");
        assert.equal(await page.evalJson('document.querySelector(\'[aria-current="true"]\').dataset.modelId'), "family/two");
        await read("flags({deny:true})");
        await click("refresh");
        await page.waitFor('!run.by("model-auto") && !run.by("refresh").disabled');
        assert.deepEqual(await read("options()"), []);
        await read("flags({})");
        await click("refresh");
        await page.waitFor('run.options().length === 2');
        await click("model-back");
        assert.equal(await page.evalJson('document.activeElement === run.by("harness-codex")'), true);
        await click("source-builtin");
        await click("provider-" + await read("preset"));
        await click("model-option", "same");
        await click("model-back");
        await click("source-custom");
        await click("provider-custom");
        await click("model-option", "same");
        assert.deepEqual(await read("choices.slice(-2).map(c => c.apiModel)"), (await read("original.models")).reverse());
        await read("flags({cloud:true})");
        await click("refresh");
        await page.waitFor('!run.by("refresh").disabled');
        assert.deepEqual(await read("options()"), ["same"]);
        await read("flags({})");
        await click("refresh");
        await page.waitFor("run.options().includes('added')");
        assert.deepEqual(await read("options().sort()"), ["added","same"]);
        await click("model-option", "added");
        assert.deepEqual(await read("choices.at(-1).apiModel"), {provider:"custom",model:"added"});
        assert.deepEqual(await read("writes"), []);
      }
    }

    await read('mount("dark")');
    await click("harness-codex");
    await page.waitFor("run.options().length > 0");
    await read('update({onlineHosts:[]})');
    assert.deepEqual(await read("options()"), []);
    await click("model-back");
    await click("source-custom");
    await click("provider-custom");
    await read('update({cfg:{...run.original,providers:[]}})');
    assert.deepEqual(await read("options()"), []);
    await click("model-back");
    assert.deepEqual(await read("choices"), []);

    await read('mount("dark","scanning")');
    assert.equal(await read('by("refresh").disabled'), true);
    assert.equal(await read('by("harness-codex")'), null);
    await read('mount("dark","full")');
    await click("source-custom");
    await click("provider-custom");
    await click("refresh");
    await page.waitFor('run.options().includes("added")');
    assert.ok(await page.evalJson('document.querySelector(\'[data-model-id="added"]\').disabled'));
    await click("model-back");
    await click("add-provider");
    assert.equal(await read('by("service-save")'), null);
    await click("model-back");
    await page.setViewport(390,844);
    await read('mount("light","offline")');
    await click("source-acp");
    assert.equal(await read('by("harness-codex")'), null);
    await click("source-builtin");
    await click("add-provider");
    assert.equal(await read('by("service-preset").innerText.trim()'), "选择服务平台", "An empty select must explain what to pick");
    await click("service-preset");
    await page.waitFor('document.querySelector(\'[role="option"]\')');
    for (const type of ["rawKeyDown", "keyUp"]) {
      await page.send("Input.dispatchKeyEvent", {type, key:"Enter", code:"Enter", windowsVirtualKeyCode:13});
    }
    await page.waitFor('run.by("service-key") && !document.querySelector(".pk-select-content")');
    assert.equal(await read('by("service-key").type'), "password");
    assert.equal(await read('by("service-test").disabled'), true);
    await click("model-back");
    await click("source-custom");
    await click("add-provider");
    await type("service-name", "新服务");
    await type("service-url", "https://pocket.example.com/v1");
    await click("service-anonymous");
    assert.deepEqual(await read("calls"), [], "typing must not send draft data");
    await click("service-scan");
    await page.waitFor('run.by("service-catalog")');
    assert.equal(await read('by("service-catalog").innerText.trim()'), "从列表选择");
    await type("service-model", "added");
    await read("flags({test:true})");
    await click("service-test");
    await page.waitFor('!run.by("service-test").disabled');
    assert.equal(await read('by("service-save").disabled'), true);
    await read("flags({save:true})");
    await click("service-test");
    await page.waitFor('!run.by("service-save").disabled');
    await click("service-save");
    await page.waitFor('!run.by("service-save").disabled');
    assert.deepEqual(await read("choices"), [], "failed save cannot claim selection");
    await read("flags({})");
    await click("service-save");
    await page.waitFor("run.choices.length === 1");
    const [failed, saved] = await read("writes");
    assert.deepEqual(failed, saved);
    assert.deepEqual(Object.keys(saved).sort(), ["providers","rev"]);
    assert.notEqual(saved.providers[0].id, "custom");
    assert.deepEqual(await read("choices[0].apiModel"), {provider:saved.providers[0].id, model:"added"});
    assert.deepEqual(await read("unexpected"), []);
  });
});
