/** Run after the Admin build. Exercise the shipped bundle with synthetic reads, not a live relay. */
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { withQaBrowser } from "../../../scripts/verify/ui-qa-clickthrough.mjs";
import {
  LOOPBACK, UX_THEMES, UX_VIEWPORTS, clickVisibleSelector, evalValue, pressEscape, serveDistStatic,
  settleFrames, waitUntil,
} from "../../../scripts/verify/scorecard/chromeHarness.mjs";

// Same compact H5 viewport as docs/qa/AGENT-UI-UX-ACCEPTANCE-PROMPT.md.
const layouts = [...UX_VIEWPORTS, { width: 390, height: 844 }];
const dialog = '[role="dialog"]';
const items = dialog + " .prompt-item";
const prompts = [
  { id: "rules", group: "示例", title: "对话风格", about: "示例", slots: [], text: "当前草稿", defaultText: "内置模板", edited: true },
  { id: "voice", group: "示例", title: "语音", about: "示例", slots: [], text: "通话", defaultText: "默认通话", edited: false },
];

function readFixtures() {
  const device = { id: "host", name: "演示工作站", kind: "host", online: true, createdAt: Date.now(), lastSeenAt: Date.now() };
  const agent = {
    key: "demo", deviceId: device.id, deviceName: device.name, source: "hc", localId: "demo",
    harness: "hermes", status: "working", title: "整理笔记", isShell: false, updatedAt: Date.now(),
  };
  const devices = [device, { ...device, id: "viewer", kind: "viewer", name: "离线平板", online: false }];
  const agentList = [agent, { ...agent, key: "review", localId: "review", title: "核对草稿", status: "blocked" }];
  const key = { set: false, from: null, hint: null };
  const provider = { id: "demo", label: "本地演示", protocol: "openai", baseUrl: "https://pocket.example.com/v1", key, from: "server" };
  return new Map<string, unknown>([
    ["/v1/admin/overview", {
      version: "demo", protocol: 1, startedAt: Date.now(), devices: devices.length, online: devices.filter(d => d.online).length,
      agents: agentList.length, agentList, joins: [], last24h: { warn: 0, error: 0 }, actions: [], voice: null,
      assistant: { ready: false, models: [], endpoint: "", confirm: "always", busy: false },
    }],
    ["/v1/devices", { devices }],
    ["/v1/assistant/config", {
      rev: 1, name: "小羊", providers: [provider], models: [{ provider: provider.id, model: "demo-text" }],
      voice: { provider: null, key }, edited: false, warnings: [],
    }],
    ["/v1/assistant/prompts", { prompts }],
  ]);
}

// Executed in Chromium. Test every result against the actual scrollport, not just the viewport.
function measureResults() {
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] .prompt-item')];
  const list = buttons[0]?.parentElement;
  if (!list) throw Error("Missing command results");
  const bounds = list.getBoundingClientRect();
  const problems: string[] = [];
  const shown: string[] = [];
  for (const button of buttons) {
    const r = button.getBoundingClientRect();
    const label = button.textContent ?? "";
    if (!button.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || !r.width || !r.height || button.disabled) {
      problems.push("hidden or disabled: " + label);
      continue;
    }
    if (r.top >= bounds.bottom || r.bottom <= bounds.top) continue;
    shown.push(label);
    if (r.top < Math.max(0, bounds.top) || r.bottom > Math.min(innerHeight, bounds.bottom) ||
        r.left < Math.max(0, bounds.left) || r.right > Math.min(innerWidth, bounds.right) ||
        !button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))) {
      problems.push("partial or covered: " + label);
    }
  }
  return { shown, problems, labels: buttons.map(b => b.textContent ?? "") };
}

type Send = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

async function exercise(send: Send, origin: string, theme: string, width: number, height: number) {
  const read = (expr: string) => evalValue(send, expr);
  const wait = (expr: string) => waitUntil(expr, () => read(expr));
  const settle = async () => {
    await settleFrames(send);
    await read("Promise.allSettled(document.getAnimations().filter(a=>a.playState==='running'&&Number.isFinite(a.effect?.getComputedTiming().endTime)).map(a=>a.finished)).then(()=>true)");
    await settleFrames(send);
  };
  const click = async (selector: string) => {
    const point = await read(`(() => {
      const el=document.querySelector(${JSON.stringify(selector)});
      if (!el || el.disabled || !el.checkVisibility({opacityProperty:true,visibilityProperty:true})) return false;
      const r=el.getBoundingClientRect();
      return r.width>0 && r.height>0 && el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    })()`);
    assert.ok(point, "Unreachable control: " + selector);
    assert.ok(await clickVisibleSelector(send, selector));
    await settleFrames(send);
  };
  const key = async (key: string, code: string, windowsVirtualKeyCode: number, modifiers = 0) => {
    for (const type of ["keyDown", "keyUp"]) {
      // Chromium needs the carriage return on keyDown to activate a focused native button.
      const text = type === "keyDown" && key === "Enter" ? { text: "\r", unmodifiedText: "\r" } : {};
      await send("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode, modifiers, ...text });
    }
    await settleFrames(send);
  };
  async function palette() {
    await click(".cmd-trigger");
    await wait("!!document.querySelector('.pk-dialog-content input')");
    await settle();
    assert.equal(await read("document.documentElement.dataset.theme"), theme);
  }
  const closed = () => wait("!document.querySelector('.pk-dialog-content')");
  const jump = async (text: string, route: string) => {
    await palette();
    await click(".pk-dialog-content input");
    await send("Input.insertText", { text });
    await wait("document.querySelectorAll('.pk-dialog-content .prompt-item').length === 1");
    await settle();
    await click(items);
    await closed();
    await wait("location.hash===" + JSON.stringify("#" + route));
    await settle();
  };

  await send("Emulation.setDeviceMetricsOverride", { width, height, mobile: false, deviceScaleFactor: 1 });
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
  await send("Page.navigate", { url: origin + "/?theme=" + theme + "&width=" + width + "#overview" });
  await wait("!!document.querySelector('main .agents-grid') && document.querySelectorAll('main .agent-card').length === 2");
  await settle();
  await palette();
  const { shown, problems, labels } = await read("(" + measureResults.toString() + ")()");
  assert.deepEqual(problems, [], theme + " " + width + ": " + problems.join(", "));
  assert.ok(shown.some((s: string) => s.includes("概览与智能体")));
  for (const text of ["概览与智能体", "设备与配对", "一次性配对", "模型与服务商", "语音与音色", "提示词工作台",
    "实时日志", "切换到", "整理笔记", "核对草稿", "演示工作站", "离线平板"]) {
    assert.ok(labels.some((s: string) => s.includes(text)), "Missing result: " + text);
  }
  await click(".pk-dialog-content input");
  // Tab through all results, including the very last matched device. Enter must execute its action.
  for (const label of labels) {
    await key("Tab", "Tab", 9);
    const focus = await read(`(() => {
      const el=document.activeElement, b=el.getBoundingClientRect(), p=el.parentElement.getBoundingClientRect();
      return { text:el.textContent, reached:b.top>=p.top && b.bottom<=p.bottom && el.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2)) };
    })()`);
    assert.equal(focus.text, label);
    assert.ok(focus.reached, "Tab did not expose " + label);
  }
  await key("Enter", "Enter", 13);
  await closed();
  await wait("location.hash==='#devices' && document.querySelector('main').innerText.includes('离线平板')");

  await jump("提示词工作台", "prompts");
  const edit = 'main [role="tab"]:first-of-type';
  const defaults = 'main [role="tab"]:last-of-type';
  const pane = async (selector: string) => read(`(() => {
    const tab=document.querySelector(${JSON.stringify(selector)});
    const panel=document.getElementById(tab.getAttribute("aria-controls"));
    if (!panel || panel.hidden || panel.getAttribute('aria-labelledby')!==tab.id || tab.getAttribute('aria-selected')!=='true') return null;
    const content=panel.querySelector("textarea,pre"), r=content.getBoundingClientRect();
    if (!content.checkVisibility() || r.bottom>innerHeight || r.left<0 || r.right>innerWidth) return null;
    return content.value ?? content.textContent;
  })()`);
  assert.equal(await pane(edit), prompts[0]!.text);
  await click(defaults);
  assert.equal(await pane(defaults), prompts[0]!.defaultText);
  assert.equal(await pane(edit), null);
  await click(edit);
  assert.equal(await pane(edit), prompts[0]!.text);
  await jump("模型与服务商", "models");
  const stats = await read(`(() => {
    const input=document.querySelector('main input[placeholder="小羊"]');
    const meta=input.closest('.pk-card').querySelector('.faint.num');
    const n=input.getBoundingClientRect(),m=meta.getBoundingClientRect();
    const table=document.querySelector('main table').parentElement;
    const overlapped=n.left<m.right&&m.left<n.right&&n.top<m.bottom&&m.top<n.bottom;
    const buttons=[...document.querySelectorAll('main button')];
    return {overlapped,horizontal:table.scrollWidth>table.clientWidth,
      reachable:['保存名字','恢复服务器默认','测速','加入顺位'].every(t=>{
        const b=buttons.find(b=>b.innerText.includes(t)),r=b.getBoundingClientRect();
        return r.width>0 && r.top>=0 && r.bottom<=innerHeight && b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
      })};
  })()`);
  assert.deepEqual(stats, { overlapped: false, horizontal: false, reachable: true });
  await click("main .pk-card-head button");
  await wait("!!document.querySelector('.pk-dialog-content button[aria-pressed=true]')");
  await settle();
  const nextPreset = await read("document.querySelector('.pk-dialog-content .slot-chip[aria-pressed=false]').innerText");
  await click(".pk-dialog-content .slot-chip[aria-pressed=false]");
  assert.equal(await read("document.querySelector('.pk-dialog-content .slot-chip[aria-pressed=true]').innerText"), nextPreset);
  await click(".provider-actions button");
  await closed();
  await palette();
  await pressEscape(send);
  await closed();
  assert.equal(await read("location.hash"), "#models");
}

test("Admin command results stay whole and keyboard reachable; prompt and model controls remain reversible", async () => {
  const dist = resolve(import.meta.dirname, "../../relay/src/admin/dist");
  const server = await serveDistStatic(dist);
  const origin = "http://" + LOOPBACK + ":" + server.address().port;
  const fixtures = readFixtures();
  const errors: string[] = [];
  let dispatch: Send;
  try {
    await withQaBrowser(undefined, async (send: Send) => {
      dispatch = send;
      await send("Runtime.enable");
      await send("Page.enable");
      await send("Log.enable");
      await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
      await send("Page.addScriptToEvaluateOnNewDocument", {
        source: "if(location.origin===" + JSON.stringify(origin) + "){sessionStorage.setItem('herdr-pocket-admin',crypto.randomUUID())}",
      });
      for (const viewport of layouts) {
        for (const theme of UX_THEMES) {
          await exercise(send, origin, theme, viewport.width, viewport.height);
        }
      }
    }, (event: string, p: any) => {
      if (event === "Runtime.exceptionThrown" || (event === "Runtime.consoleAPICalled" && p.type === "error") ||
          (event === "Log.entryAdded" && p.entry.level === "error")) errors.push(event);
      if (event !== "Fetch.requestPaused") return;
      const { requestId, request } = p;
      const { origin: source, pathname } = new URL(request.url);
      let response;
      if (source !== origin || request.method !== "GET" || (pathname.startsWith("/v1/") && !fixtures.has(pathname))) {
        errors.push("Unexpected external request, write or endpoint");
        response = dispatch("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
      } else if (fixtures.has(pathname)) {
        response = dispatch("Fetch.fulfillRequest", {
          requestId, responseCode: 200, responseHeaders: [{ name: "Content-Type", value: "application/json" }],
          body: Buffer.from(JSON.stringify(fixtures.get(pathname))).toString("base64"),
        });
      } else {
        response = dispatch("Fetch.continueRequest", { requestId });
      }
      response.catch(e => errors.push(e.message));
    });
    assert.deepEqual(errors, []);
  } finally {
    server.close();
  }
});
