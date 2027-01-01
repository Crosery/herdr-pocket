import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { withQaBrowser } from "../../../scripts/verify/ui-qa-clickthrough.mjs";
import {
  LOOPBACK, UX_VIEWPORTS, clickVisibleSelector, evalValue, pressEscape, serveDistStatic, settleFrames, waitUntil,
} from "../../../scripts/verify/scorecard/chromeHarness.mjs";
import { MAX_MODELS, providerRemoval, withModels } from "../src/components/models/modelOrder.ts";

// Independent limit in the relay's configstore.apply: an oversized patch is invalid, not a queue eviction.
const relayCapacity = 12;
const provider = "demo";
const chain = Array.from({ length: relayCapacity }, (_, index) => ({
  provider, model: "demo:" + index, effort: "medium",
}));
const newRef = { provider: "second", model: chain[0]!.model };

test("A provider/model pair can move at capacity; neither appending nor promoting may evict a different pair", () => {
  assert.equal(MAX_MODELS, relayCapacity);
  const before = structuredClone(chain);
  for (const promote of [false, true]) {
    assert.equal(withModels(chain, [newRef], promote).ok, false);
    assert.equal(withModels(chain.slice(1), [newRef, chain[0]!], promote).ok, false);
    const partial = chain.slice(1);
    assert.deepEqual(withModels(partial, [newRef, newRef], promote), {
      ok: true, models: promote ? [newRef, ...partial] : [...partial, newRef],
    });
    for (const entry of chain) {
      const candidate = { provider: entry.provider, model: entry.model };
      const rest = chain.filter(item => item !== entry);
      assert.deepEqual(withModels(chain, [candidate, candidate], promote), {
        ok: true, models: promote ? [entry, ...rest] : [...rest, entry],
      }, "a reselected model retains its existing per-model settings");
    }
  }
  assert.deepEqual(chain, before);
});

test("Removing a provider is safe only if no active model is removed or a different provider remains", () => {
  assert.deepEqual(providerRemoval([], provider), { affected: 0, wouldEmpty: false });
  for (let n = 1; n <= chain.length; n++) {
    const active = chain.slice(0, n);
    assert.deepEqual(providerRemoval(active, provider), { affected: n, wouldEmpty: true });
    assert.deepEqual(providerRemoval([...active, newRef], provider), { affected: n, wouldEmpty: false });
    assert.deepEqual(providerRemoval(active, newRef.provider), { affected: 0, wouldEmpty: false });
  }
});

type Send = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

test("Admin keeps a full order, manual draft and provider editor intact; rejecting the only active provider sends no write", async () => {
  const server = await serveDistStatic(resolve(import.meta.dirname, "../../relay/src/admin/dist"));
  const origin = "http://" + LOOPBACK + ":" + server.address().port;
  const key = { set: false, from: null, hint: null };
  const fixtures = new Map<string, unknown>([
    ["/v1/admin/overview", {
      version: "demo", protocol: 1, startedAt: Date.now(), devices: 0, online: 0, agents: 0, agentList: [],
      joins: [], actions: [], last24h: { warn: 0, error: 0 }, voice: null,
      assistant: { ready: true, models: chain.map(m => m.model), endpoint: "", confirm: "always", busy: false },
    }],
    ["/v1/assistant/config", {
      rev: 1, name: "演示助理", models: chain, edited: true, warnings: [], voice: { provider: null, key },
      providers: [{ id: provider, label: "演示服务商", protocol: "openai", auth: "none",
        baseUrl: "https://pocket.example.com/v1", from: "phone", key }],
    }],
    ["/v1/devices", { devices: [] }],
    ["/v1/assistant/prompts", { prompts: [] }],
  ]);
  let dispatch: Send;
  const violations: string[] = [];
  const quote = JSON.stringify;
  try {
    await withQaBrowser(undefined, async (send: Send) => {
      dispatch = send;
      const read = (expr: string) => evalValue(send, expr);
      const ready = (label: string, expr: string) => waitUntil(label, async () => {
        assert.deepEqual(violations, []);
        return read(expr);
      });
      const click = async (selector: string) => {
        await read(`document.querySelector(${quote(selector)})?.scrollIntoView({block:'center',behavior:'instant'})`);
        await settleFrames(send);
        assert.ok(await read(`(()=>{
          const el=document.querySelector(${quote(selector)});
          if(!el||!el.checkVisibility({visibilityProperty:true,opacityProperty:true}))return false;
          const r=el.getBoundingClientRect();
          return r.top>=0&&r.bottom<=innerHeight&&el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
        })()`), selector);
        assert.ok(await clickVisibleSelector(send, selector), selector);
        await settleFrames(send);
      };
      const load = async (scenario: string, expectedRows = chain.length) => {
        const url = origin + "/?case=" + scenario + "#models";
        await send("Page.navigate", { url });
        await ready(scenario, `location.href===${quote(url)} && document.querySelectorAll('.model-order tr').length===${expectedRows}`);
        await settleFrames(send);
      };
      const unchanged = async (message: string) => {
        await ready("visible refusal", `[...document.querySelectorAll('.toast-item.error')].some(t=>{
          const r=t.getBoundingClientRect();
          return t.innerText.includes(${quote(message)}) && t.checkVisibility({opacityProperty:true,visibilityProperty:true}) &&
            r.top>=0 && r.bottom<=innerHeight && r.left>=0 && r.right<=innerWidth;
        })`);
        assert.deepEqual(await read("[...document.querySelectorAll('.model-reference strong')].map(m=>m.textContent)"), chain.map(m => m.model));
        assert.deepEqual(violations, []);
      };
      await send("Runtime.enable");
      await send("Page.enable");
      await send("Log.enable");
      await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
      const { width, height } = UX_VIEWPORTS[0]!;
      await send("Emulation.setDeviceMetricsOverride", { width, height, mobile: false, deviceScaleFactor: 1 });
      await send("Page.addScriptToEvaluateOnNewDocument", {
        source: `if(location.origin===${quote(origin)})sessionStorage.setItem('herdr-pocket-admin',crypto.randomUUID())`,
      });

      const warning = "模型顺位最多 " + relayCapacity;
      await load("append");
      const input = '.model-add input[aria-label="模型 ID"]';
      const extra = "extra-candidate";
      await click(input);
      await send("Input.insertText", { text: extra });
      await ready("draft", `document.querySelector(${quote(input)}).value===${quote(extra)}`);
      await click(".model-add .pk-btn");
      await unchanged(warning);
      assert.equal(await read(`document.querySelector(${quote(input)}).value`), extra);

      await load("promote");
      await click(".model-providers .pk-card-head button");
      const selected = '.provider-editor .slot-chip[aria-pressed="true"]';
      await ready("preset", `!!document.querySelector(${quote(selected)})`);
      await read("Promise.allSettled(document.getAnimations().filter(a=>a.playState==='running'&&Number.isFinite(a.effect?.getComputedTiming().endTime)).map(a=>a.finished)).then(()=>true)");
      const label = await read(`document.querySelector(${quote(selected)}).innerText`);
      assert.equal(await read("document.querySelector('.provider-actions .primary').innerText.trim()"), "保存并启用模型");
      await click(".provider-actions .primary");
      await unchanged(warning);
      assert.equal(await read(`document.querySelector(${quote(selected)})?.innerText`), label);

      await load("remove");
      await click('.model-provider button[aria-label^="删除"]');
      await unchanged("请先添加其他服务商的模型");
      assert.equal(await read("!!document.querySelector('.pk-dialog-content')"), false);

      // Regression: in the compact QA viewport, feedback clipped the provider
      // button when a primary and two fallbacks were present. Don't scroll it
      // into view for this check: it must survive the status line appearing.
      const order = ["primary", "alternate", "backup"].map(model => ({ provider, model }));
      const configPath = "/v1/assistant/config";
      fixtures.set(configPath, { ...(fixtures.get(configPath) as object), models: order });
      await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, mobile: false, deviceScaleFactor: 1 });
      await load("compact-providers", order.length);
      await read("document.fonts.ready.then(()=>true)");
      await settleFrames(send);
      const addProvider = ".model-providers .pk-card-head button";
      const unobstructed = `(()=>{
        const el = document.querySelector(${quote(addProvider)});
        const r = el.getBoundingClientRect();
        const viewport = el.closest("main").getBoundingClientRect();
        return r.width>0 && r.height>0 && r.left>=viewport.left && r.right<=viewport.right &&
          r.top>=viewport.top && r.bottom<=viewport.bottom &&
          el.contains(document.elementFromPoint(r.x+r.width/2, r.y+r.height/2));
      })()`;
      assert.ok(await read(unobstructed), "provider action should be visible before validation");
      assert.ok(await clickVisibleSelector(send, ".model-add .pk-btn"));
      await ready("missing name", "!!document.querySelector('.toast-item.error')");
      await settleFrames(send);
      assert.ok(await read(unobstructed), "validation feedback must leave the provider action intact");
      assert.ok(await clickVisibleSelector(send, addProvider));
      await ready("open provider from compact layout", "!!document.querySelector('.provider-editor')");
      await pressEscape(send);
      await ready("return to the model chain", "!document.querySelector('.pk-dialog-content')");
      assert.deepEqual(await read("[...document.querySelectorAll('.model-reference strong')].map(m=>m.textContent)"),
        order.map(m=>m.model));
    }, (event: string, params: any) => {
      if (event === "Runtime.exceptionThrown" || (event === "Runtime.consoleAPICalled" && params.type === "error") ||
          (event === "Log.entryAdded" && params.entry.level === "error")) violations.push(event);
      if (event !== "Fetch.requestPaused") return;
      const { requestId, request } = params;
      const { origin: source, pathname } = new URL(request.url);
      const localRead = source === origin && request.method === "GET";
      if (!localRead || (pathname.startsWith("/v1/") && !fixtures.has(pathname))) {
        violations.push("Unexpected write, external request or unknown endpoint");
        dispatch("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(() => violations.push("request blocking"));
        return;
      }
      const reply = fixtures.has(pathname) ? dispatch("Fetch.fulfillRequest", {
        requestId, responseCode: 200, responseHeaders: [{ name: "Content-Type", value: "application/json" }],
        body: Buffer.from(quote(fixtures.get(pathname))).toString("base64"),
      }) : dispatch("Fetch.continueRequest", { requestId });
      reply.catch(() => violations.push("fixture delivery"));
    });
    assert.deepEqual(violations, []);
  } finally {
    server.close();
  }
});
