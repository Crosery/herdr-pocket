import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

// All input stays in the shipped, local-only guided scene. Never attach a real PTY.
const entry = `
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import { DesktopShell } from "/src/shell/DesktopShell.tsx";
import { getActivePointerCount } from "/src/lib/focusGuard.ts";
import { ToastProvider, overlayStore } from "/src/components/PocketUI.tsx";
import { liveStore, settingsStore } from "/src/lib/store.ts";
import { beginGuidedDemo, DEMO_URL, mockApi } from "/src/lib/mock.ts";
import { shellStore, openAgentTab, reconcileHostHerdrDoc, focusedLeafOfTab, tabLeaves } from "/src/shell/shellStore.ts";
import "/src/styles/ui-flagship-polish.css";
import "/src/styles/radio-tokens.css";
import "/src/styles/chat-craft.css";

// Observe the demo RPC boundary without replacing its terminal implementation.
const inputs = [];
const originalCall = mockApi.call.bind(mockApi);
mockApi.call = async (to, method, params) => {
  const result = await originalCall(to, method, params);
  if (method === "terminal.input" && !params.auto) inputs.push([to, params.agent, params.data]);
  return result;
};

const stage = () => document.querySelector(".v3-tab-layer.is-active .v3-split-stage");
const active = () => shellStore.get().tabs.find(t => t.id === shellStore.get().active);
const agents = () => Object.values(liveStore.get().agents).flat();

async function mount(theme, hasNeighbor) {
  document.documentElement.dataset.theme = theme;
  const root = document.getElementById("test");
  root.removeAttribute("style");
  root.id = "root";
  const cancel = beginGuidedDemo();
  const viewer = mockApi.pair("", "分屏验收", "desktop");
  cancel();
  settingsStore.set({ server: DEMO_URL, token: viewer.token, deviceId: viewer.device.id, showShells: true, theme });
  mockApi.connect();
  const agent = agents()[0];
  const call = (method, data) => mockApi.call(agent.deviceId, method, data);
  const doc = async () => (await call("herdr.doc.get", {})).value;
  const space = (await doc()).spaces[0];
  // A neighboring leaf makes splitting the wrong pane observable. A separate tab
  // lets the test leave and return through the actual tab strip.
  if (hasNeighbor) {
    await call("herdr.command", { command: "pane.split", args: { pane: space.tabs[0].root.id, direction: "right" } });
  }
  await call("agent.create", { launcher: "shell", space: space.id });
  reconcileHostHerdrDoc(agent.deviceId, await doc());
  openAgentTab(agent.key, "term");
  const unexpected = () => { throw new Error("Unexpected connection or setup action"); };
  createRoot(root).render(h(ToastProvider, null, h("div", { className: "v3-root" },
    h(DesktopShell, { collapsed: false, canToggleSidebar: false, onToggleSidebar: unexpected,
      onPairPhone: unexpected, onConnectRelay: unexpected, onReopenGuide: unexpected }))));
  return agent.key;
}

const trace = [];
function traceFocus(type) {
  const el = document.activeElement;
  trace.push([type, el?.tagName, el?.className, el?.closest("[data-pane-id]")?.dataset.paneId, getActivePointerCount(), overlayStore.get().open]);
}
for (const event of ["pointerdown", "focusin", "pointerup", "click"]) {
  document.addEventListener(event, () => {
    traceFocus(event);
    if (event === "pointerdown" || event === "click") requestAnimationFrame(() => traceFocus(event + " / frame"));
  }, true);
}

function snapshot() {
  const tab = active();
  const all = agents();
  const leaves = tab ? tabLeaves(tab) : [];
  const panes = [...(stage()?.querySelectorAll("[data-pane-id]") ?? [])].map(el => {
    const id = el.dataset.paneId;
    const key = leaves.find(leaf => leaf.id === id)?.content.agentKey;
    const agent = all.find(a => a.key === key);
    const { left, top, right, bottom } = el.getBoundingClientRect();
    return { id, key, host: agent?.deviceId, shell: !!agent?.isShell, left, top, right, bottom,
      terminal: !!el.querySelector(".tp-term-host[data-ready=true] .xterm-helper-textarea"),
      focused: el.classList.contains("is-focused"), keyboard: el.querySelector(".xterm-helper-textarea") === document.activeElement };
  }).sort((a, b) => a.left - b.left);
  return { tab: tab?.id, focus: tab && focusedLeafOfTab(tab).id, panes,
    demo: settingsStore.get().server === DEMO_URL, keys: all.map(a => a.key),
    theme: document.documentElement.dataset.theme };
}

function ready(count) {
  const root = stage();
  if (!root || root.dataset.splitAnimating || root.getAnimations({ subtree: true })
      .some(a => a.effect?.target?.matches(".v3-split-slot") && a.playState === "running")) return false;
  const s = snapshot();
  return s.panes.length === count && s.panes.every(p => p.key && p.right > p.left && p.bottom > p.top)
    && s.panes.some(p => p.focused && p.id === s.focus && p.terminal);
}

function point(action, id) {
  const pane = [...stage().querySelectorAll("[data-pane-id]")].find(el => el.dataset.paneId === id);
  const el = action === "direct" ? pane.querySelector('[aria-label="向右分屏"]')
    : action === "more" ? pane.querySelector(".v3-act-more")
    : action === "find" ? pane.querySelector('[aria-label="在终端中搜索"]')
    : action === "menu" ? [...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent.includes("向右分屏"))
    : document.querySelector('.v3-tab[role="tab"][aria-selected="false"]');
  if (!el || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return null;
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height) return null;
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  return { x, y, hit: !el.disabled && el.contains(document.elementFromPoint(x, y)),
    inside: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight };
}
window.run = { inputs, mount, ready, snapshot, point, trace, epoch: performance.timeOrigin };
`;

interface Pane {
  id: string; key: string; host: string; left: number; top: number; right: number; bottom: number;
  shell: boolean; terminal: boolean; focused: boolean; keyboard: boolean;
}

test("向右分屏在锚点旁新建并聚焦终端，切换标签后仍保留布局与焦点", async t => {
  await runRendererProbe(t, { entry, entries: ["src/shell/DesktopShell.tsx"] }, async page => {
    const click = async (action: string, id = "") => {
      const expr = `run.point(${JSON.stringify(action)}, ${JSON.stringify(id)})`;
      await page.waitFor(`${expr}?.hit`);
      const p = await page.evalJson(expr);
      assert.ok(p.hit && p.inside, action + " clipped or blocked: " + JSON.stringify(p));
      for (const type of ["mousePressed", "mouseReleased"]) {
        await page.send("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, button: "left", clickCount: 1 });
      }
    };
    const read = async (count: number) => {
      try {
        await page.waitFor(`run.ready(${count})`);
      } catch (error) {
        t.diagnostic(JSON.stringify(await page.evalJson("run.snapshot()")));
        throw error;
      }
      return page.evalJson("new Promise(resolve => requestAnimationFrame(() => resolve(run.snapshot())))");
    };

    let previous = null;
    for (const [width, height] of [[1440, 900], [960, 720]]) {
      for (const theme of ["light", "dark"]) {
        await page.setViewport(width, height);
        if (previous !== null) {
          await page.evalJson("localStorage.clear()");
          await page.send("Page.reload");
          await page.waitFor(`window.run && run.epoch !== ${previous}`);
        }
        previous = await page.evalJson("run.epoch");
        const compact = width === 960;
        const key = await page.evalJson(`run.mount("${theme}", ${compact})`);
        const before = await read(compact ? 2 : 1);
        assert.equal(before.theme, theme);
        assert.ok(before.demo);
        const anchor: Pane = before.panes[0];
        assert.equal(anchor.key, key);
        const direct = await page.evalJson(`run.point("direct", ${JSON.stringify(anchor.id)})`);
        t.diagnostic(`${width}×${height} ${theme} · ${direct ? "窗格按钮" : "更多菜单"}`);
        if (direct) await click("direct", anchor.id);
        else {
          await click("more", anchor.id);
          await click("menu");
        }
        const split = await read(before.panes.length + 1);
        const added: Pane = split.panes[1];
        assert.ok(!before.keys.includes(added.key), "必须是全新的演示终端");
        assert.equal(added.host, anchor.host);
        assert.equal(added.shell, true);
        const verify = async (state: typeof split) => {
          assert.ok(state.demo);
          assert.equal(state.tab, before.tab);
          assert.equal(state.focus, added.id);
          const expected: Pane[] = [...before.panes];
          expected.splice(1, 0, added);
          const panes: Pane[] = state.panes;
          assert.deepEqual(panes.map(p => [p.id, p.key]), expected.map(p => [p.id, p.key]));
          assert.deepEqual(panes.filter(p => p.focused).map(p => p.id), [added.id]);
          assert.ok(panes[1].terminal);
          if (!panes[1].keyboard) t.diagnostic(JSON.stringify(await page.evalJson("run.trace")));
          assert.ok(panes[1].keyboard, state === split ? "新终端没有键盘焦点" : "返回后新终端未恢复键盘焦点");
          for (const [index, pane] of panes.entries()) {
            assert.ok(pane.left >= 0 && pane.top >= 0 && pane.right <= width && pane.bottom <= height);
            assert.equal(pane.top, panes[0].top);
            assert.equal(pane.bottom, panes[0].bottom);
            if (index) assert.ok(panes[index - 1].right <= pane.left, "左右不重叠");
          }
        };
        const typeIntoNewTerminal = async (text: string) => {
          assert.ok(await page.evalJson("run.snapshot().demo"), "only type into the isolated demo");
          await page.evalJson("run.inputs.length = 0");
          await page.send("Input.insertText", { text });
          await page.waitFor("run.inputs.length > 0");
          assert.deepEqual(await page.evalJson("run.inputs"), [[added.host, added.key, text]],
            "输入只送到当前右侧新终端，不得串到原窗格或别的标签");
        };
        await verify(split);
        await typeIntoNewTerminal("r");
        await click("other-tab");
        const away = await read(1);
        assert.notEqual(away.tab, before.tab);
        await click("other-tab");
        const back = await read(split.panes.length);
        await verify(back);
        await typeIntoNewTerminal("b");
        const geometry = (p: Pane) => [p.id, p.left, p.top, p.right, p.bottom];
        assert.deepEqual(back.panes.map(geometry), split.panes.map(geometry), "返回后分屏尺寸未变化");

        // The original tab bar guard still protects the terminal find field.
        if (!compact) {
          await click("other-tab");
          const single = await read(1);
          await click("find", single.panes[0].id);
          const search = `document.querySelector('.v3-tab-layer.is-active [data-testid="terminal-find-bar"] input')`;
          await page.waitFor(`${search} === document.activeElement`);
          await click("other-tab");
          await verify(await read(split.panes.length));
          await click("other-tab");
          const searching = await read(1);
          assert.equal(searching.tab, single.tab);
          assert.ok(await page.evalJson(`${search}?.checkVisibility()`));
          assert.ok(!searching.panes[0].keyboard, "搜索栏打开时不应把输入交给终端");
        }
      }
    }
  });
});
