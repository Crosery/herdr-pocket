import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { createElement as h, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { runRendererProbe } from "./_v0347Renderer.mjs";
import { findHeadlessChromeBinary } from "./_headlessBrowserHelper.mjs";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "export default '';", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const source = readFileSync(new URL(url), "utf8");
    const out = ts.transpileModule(source, {
      fileName: url,
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        verbatimModuleSyntax: false,
      },
    });
    return { format: "module", source: out.outputText, shortCircuit: true };
  },
});

const { ChatTerminalModeSwitch } = await import("../src/components/ChatTerminalModeSwitch.tsx");
const { PaneHeadOverflowMenuItems, resolveRuntimeAnchorRect } = await import("../src/components/paneHeadOverflowMenu.tsx");
const { clearFloatingPortalLayer, floatingDockStore, updateFloatingPortalLayer } = await import("../src/lib/floatingDock.ts");

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");
const readCss = (file: string) => readFileSync(resolve(DESKTOP_ROOT, "src/styles", file), "utf8");

// The original 960×720 split-pane audit caught the disappearing tuck button;
// 210 CSS px is the final panehead breakpoint before the action moves to More.
const AUDIT_WIDTH = 960;
const AUDIT_HEIGHT = 720;
const DOCK_OVERFLOW_MAX_WIDTH = 210;
const FIRST_INLINE_DOCK_WIDTH = DOCK_OVERFLOW_MAX_WIDTH + 1;
const EMOJI_RE = /\p{Extended_Pictographic}/u;

interface ButtonProps {
  "data-testid"?: string;
  "aria-label"?: string;
  "aria-selected"?: boolean;
  "aria-pressed"?: boolean;
  disabled?: boolean;
  className?: string;
  onClick?: () => void;
  children?: ReactNode;
}

function collectButtonsByTestId(node: ReactNode, out: Map<string, ReactElement<ButtonProps>>): void {
  if (!node) return;
  if (Array.isArray(node)) {
    for (const child of node) collectButtonsByTestId(child, out);
    return;
  }
  if (!isValidElement(node)) return;
  const props = node.props as ButtonProps;
  if (node.type === "button" && props["data-testid"]) {
    out.set(props["data-testid"], node as ReactElement<ButtonProps>);
  }
  collectButtonsByTestId(props.children, out);
}

function extractBlock(css: string, headerPattern: RegExp): string {
  const match = headerPattern.exec(css);
  assert.ok(match, `missing CSS block matching ${headerPattern}`);
  const openIdx = css.indexOf("{", match.index);
  assert.ok(openIdx >= 0, `missing opening brace for ${headerPattern}`);
  let depth = 0;
  for (let i = openIdx; i < css.length; i += 1) {
    if (css[i] === "{") depth += 1;
    else if (css[i] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(openIdx + 1, i);
    }
  }
  assert.fail(`unclosed CSS block matching ${headerPattern}`);
}

function extractPx(block: string, prop: string): number {
  const re = new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*(-?\\d+(?:\\.\\d+)?)px`, "m");
  const m = re.exec(block);
  assert.ok(m, `missing px property "${prop}" in block:\n${block}`);
  return Number(m[1]);
}

function extractContainerBlock(css: string, maxWidthPx: number): string {
  return extractBlock(css, new RegExp(`@container\\s+panehead\\s*\\(\\s*max-width:\\s*${maxWidthPx}px\\s*\\)`));
}

function computePaneHeadBudget(paneWidth: number, railCells: 0 | 3 | 4) {
  const isCompactHead = paneWidth <= 580;
  const padX = isCompactHead ? 8 + 6 : 10 + 8;
  const gap = 6;
  const hasIcon = paneWidth > 160;
  const iconCost = hasIcon ? 16 + gap : 0;

  // Sub-path collapses at <= 520px so it never eats a phantom flex gap.
  const subCollapsed = paneWidth <= 520;
  const subPhantomGap = subCollapsed ? 0 : gap;

  const hasTriggers = paneWidth > DOCK_OVERFLOW_MAX_WIDTH;
  const hasOverlaysBtn = hasTriggers;
  const hasSegRail = paneWidth > 360 && railCells > 0;
  const overlaysBtnWidth = hasOverlaysBtn ? 33 : 0;
  const railWidth = hasSegRail ? (railCells === 4 ? 128 : 98) : 0;
  const triggersGap = hasOverlaysBtn && hasSegRail ? 3 : 0;
  const triggersWidth = overlaysBtnWidth + triggersGap + railWidth;

  const hasModeSwitch = paneWidth > 130;
  const modeIconOnly = paneWidth <= 420;
  const modeWidth = !hasModeSwitch ? 0 : modeIconOnly ? 52 : paneWidth <= 500 ? 96 : 102;

  const hasZoom = paneWidth > 420;
  const actionCount = (hasZoom ? 1 : 0) + 2; // zoom? + more + close
  const actionGap = paneWidth <= DOCK_OVERFLOW_MAX_WIDTH ? 1 : 2;
  const actionsWidth = actionCount * 24 + Math.max(0, actionCount - 1) * actionGap;

  const rightGap = paneWidth <= 580 ? 3 : 5;
  const rightItems = [triggersWidth, modeWidth, actionsWidth].filter((w) => w > 0);
  const rightWidth = rightItems.reduce((sum, w) => sum + w, 0) + Math.max(0, rightItems.length - 1) * rightGap;

  const innerWidth = paneWidth - padX;
  const leftoverForName = innerWidth - iconCost - subPhantomGap - rightWidth - gap;
  return { innerWidth, rightWidth, leftoverForName, hasOverlaysBtn, hasModeSwitch, modeIconOnly, hasSegRail };
}

// Execute the real main → App → DesktopShell module graph. Node has neither
// a renderer nor the browser-only xterm addons. Capture the root render and
// stylesheet evaluation order, not import declarations or source positions.
async function checkEntryCascade() {
  const styles: string[] = [];
  let mounted = false;
  const host = {
    render(node: ReactNode) { mounted = isValidElement(node); },
  };
  const documentBefore = globalThis.document;
  const frameBefore = globalThis.requestAnimationFrame;
  const browserAdapters = registerHooks({
    resolve(id, context, next) {
      if (id === "react-dom/client" && context.parentURL === new URL("../src/main.tsx", import.meta.url).href) {
        return {url:"data:text/javascript,export const createRoot = host => host", shortCircuit:true};
      }
      return next(id, context);
    },
    load(url, context, next) {
      if (url.endsWith(".css")) {
        return {format:"module", source:"document.styles.push(import.meta.url);", shortCircuit:true};
      }
      if (url.includes("/@xterm/") && url.endsWith(".js")) {
        return {format:"module", shortCircuit:true, source:
          "export class Terminal{}; export class FitAddon{}; export class ImageAddon{}; export class Unicode11Addon{}; export class WebglAddon{}"};
      }
      return next(url, context);
    },
  });
  try {
    globalThis.document = Object.assign(new EventTarget(), {
      styles, hasFocus: () => true, getElementById: (id:string) => id === "root" ? host : null,
    }) as unknown as Document;
    globalThis.requestAnimationFrame = () => 0;
    await import("../src/main.tsx");
    assert.ok(mounted, "the actual app entry must hand a React element to the renderer");
    const shell = styles.indexOf(new URL("../src/styles/shell.css", import.meta.url).href);
    const polish = styles.indexOf(new URL("../src/styles/ui-flagship-polish.css", import.meta.url).href);
    assert.ok(shell >= 0 && polish > shell, "entry must evaluate shell.css before ui-flagship-polish.css");
  } finally {
    browserAdapters.deregister();
    globalThis.requestAnimationFrame = frameBefore;
    globalThis.document = documentBefore;
  }
}

// Match the narrow split-pane regression with the real shell, not a replica
// of its header. Only size the containing fixture: panehead queries use the
// *content box*, not the border-box width of the pane or the viewport.
const paneEntry = String.raw`
import {createElement as h} from "react";
import {createRoot} from "react-dom/client";
import {flushSync} from "react-dom";
import {Provider} from "@radix-ui/react-tooltip";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import {ToastProvider} from "/src/components/PocketUI";
import {ShellMain, PeekOverlay} from "/src/shell/ShellWork";
import {openAgentTab, setPeek} from "/src/shell/shellStore";
import {settingsStore, liveStore} from "/src/lib/store";
import {mockApi, DEMO_URL} from "/src/lib/mock";
import {canUseChatUi} from "/src/shell/agentInfo";
import {updateFloatingAiBrowserLayer, selectFloatingOverlaySummary, floatingDockStore} from "/src/lib/floatingDock";
import {clampPopoverPos} from "/src/lib/popoverLayout";
import "/src/styles/ui-flagship-polish.css";

const q = selector => document.querySelector(selector);
const host = q("#test");
const head = () => q(".v3-tab-layer.is-active .v3-pane-head");
const trigger = () => head().querySelector(".inst-triggers");
const dock = () => head().querySelector('[data-testid="inst-overlays-dock-btn"]');
const menu = () => [...document.querySelectorAll('[role="menuitem"]')];
const click = element => flushSync(() => element.click());
let key;
window.run = async () => {
  document.documentElement.dataset.calm = "";
  settingsStore.set({server:DEMO_URL, deviceId:"viewer"});
  mockApi.connect();
  const {agents, devices, spaces} = liveStore.get();
  const agent = Object.values(agents).flat().find(a => devices[a.deviceId]?.online && canUseChatUi(a) && a.sessionKey);
  // Isolate the fixture on a fresh mock host: the demo hosts already have
  // their own open handoff windows. Keep space membership independent of cwd.
  const space = spaces[agent.deviceId][0];
  const deviceId = agent.deviceId + "-pane";
  key = agent.key.replace(agent.deviceId, deviceId);
  const session = {...agent, key, deviceId, spaceId:space.id, spaceName:space.name, cwd:"", where:""};
  liveStore.set({agents:{[deviceId]:[session]}, spaces:{[deviceId]:[space]},
    devices:{[deviceId]:{...devices[agent.deviceId], id:deviceId}}});
  openAgentTab(key, "chat");
  const noop = () => {};
  const root = createRoot(host);
  flushSync(() => root.render(h(Provider,null,h(ToastProvider,null,
    h("div",{className:"v3",style:{width:"100%",minWidth:0}},
      h(ShellMain,{onNewTerminal:noop,onNewAgent:noop,onSplitNewTerminal:noop}),h(PeekOverlay))))));
  await document.fonts.ready;
  flushSync(() => setPeek(key));
  const labels = [...document.querySelectorAll(".v3-peek .v3-mode-btn")].map(btn=>btn.ariaLabel);
  click(q('.v3-peek [aria-label="关闭预览"]'));
  return {labels, emptyPath:!head().querySelector(".v3-pane-sub"),
    before:trigger().classList.contains("has-overlays"), closed:!q(".v3-peek")};
};

window.fit = width => {
  const contentWidth = () => {
    const css = getComputedStyle(head());
    return head().clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
  };
  host.style.width = (host.clientWidth + width - contentWidth()) + "px";
  // The shell publishes the AI layer independently of the session portal
  // component. Portal resize notifications must not race the controlled layer.
  flushSync(() => updateFloatingAiBrowserLayer(key, {
    count:1, height:head().offsetHeight, expanded:false, urgentHandoff:false, paneWidth:width
  }));
  const box = dock().getBoundingClientRect();
  return {width:contentWidth(), active:trigger().classList.contains("has-overlays"),
    visible:box.width > 0 && box.height > 0,
    hit:dock().contains(document.elementFromPoint(box.x + box.width/2,box.y + box.height/2))};
};
window.overlay = () => ({
  label:dock().ariaLabel, pressed:dock().getAttribute("aria-pressed"),
  tucked:selectFloatingOverlaySummary(floatingDockStore.get(),key).tucked
});
window.toggleDock = () => click(dock());
window.more = () => {
  click(head().querySelector(".v3-act-more"));
  return menu().map(el=>el.textContent);
};
window.choose = label => click(menu().find(el=>el.textContent === label));
window.anchor = () => {
  const panel = q('[role="dialog"][aria-label="实例运行态检查器"]');
  const header = head().getBoundingClientRect();
  const expected = clampPopoverPos(header,parseFloat(panel.style.width));
  return {top:parseFloat(panel.style.top), expected:expected.top, bottom:header.bottom};
};
`;

describe("b33 pane head: ChatTerminalModeSwitch accessibility & bidirectional switching", () => {
  test("preserves verb-object aria-label contract with aria-selected, aria-pressed & icon-mode tooltips", () => {
    for (const mode of ["chat", "term"] as const) {
      const html = renderToStaticMarkup(
        h(ChatTerminalModeSwitch, { mode, onChange: () => {}, termAttention: true }),
      );
      assert.equal(EMOJI_RE.test(html), false, "mode switch must not contain emoji");

      const chatLabel = mode === "chat" ? "对话模式" : "切换到对话视图";
      const termLabel = mode === "term" ? "终端模式" : "切换到终端视图";

      const chatTag = /<button[^>]*data-testid="chat-term-mode-switch-chat"[^>]*>/.exec(html)?.[0] ?? "";
      const termTag = /<button[^>]*data-testid="chat-term-mode-switch-term"[^>]*>/.exec(html)?.[0] ?? "";
      assert.ok(chatTag && termTag, "both mode tab buttons must render");

      assert.match(chatTag, new RegExp(`aria-label="${chatLabel}"`), `mode=${mode} chat button must keep ${chatLabel}`);
      assert.match(termTag, new RegExp(`aria-label="${termLabel}"`), `mode=${mode} term button must keep ${termLabel}`);
      assert.match(chatTag, /title="[^"]*对话模式[^"]*⌘E[^"]*"/, "chat button must expose descriptive shortcut tooltip");
      assert.match(termTag, /title="[^"]*终端模式[^"]*⌘E[^"]*"/, "term button must expose descriptive shortcut tooltip");
      assert.match(chatTag, new RegExp(`aria-selected="${mode === "chat"}"`));
      assert.match(chatTag, new RegExp(`aria-pressed="${mode === "chat"}"`));
      assert.match(termTag, new RegExp(`aria-selected="${mode === "term"}"`));
      assert.match(termTag, new RegExp(`aria-pressed="${mode === "term"}"`));

      // Attention dot appears only when terminal is NOT active.
      assert.equal(html.includes("term-attn-dot"), mode !== "term");
    }
  });

  test("triggers onChange strictly on inactive mode click and stays disabled when disabled=true", () => {
    const calls: string[] = [];
    const onChange = (next: "chat" | "term") => calls.push(next);

    const chatTree = ChatTerminalModeSwitch({ mode: "chat", onChange });
    const chatBtns = new Map<string, ReactElement<ButtonProps>>();
    collectButtonsByTestId(chatTree, chatBtns);
    chatBtns.get("chat-term-mode-switch-chat")?.props.onClick?.();
    assert.deepEqual(calls, [], "clicking already-active chat tab must be a no-op");
    chatBtns.get("chat-term-mode-switch-term")?.props.onClick?.();
    assert.deepEqual(calls, ["term"], "clicking inactive term tab must switch to term");

    const termTree = ChatTerminalModeSwitch({ mode: "term", onChange });
    const termBtns = new Map<string, ReactElement<ButtonProps>>();
    collectButtonsByTestId(termTree, termBtns);
    termBtns.get("chat-term-mode-switch-term")?.props.onClick?.();
    assert.deepEqual(calls, ["term"], "clicking already-active term tab must be a no-op");
    termBtns.get("chat-term-mode-switch-chat")?.props.onClick?.();
    assert.deepEqual(calls, ["term", "chat"], "clicking inactive chat tab must switch back to chat");

    const disabledTree = ChatTerminalModeSwitch({ mode: "chat", onChange, disabled: true });
    const disabledBtns = new Map<string, ReactElement<ButtonProps>>();
    collectButtonsByTestId(disabledTree, disabledBtns);
    assert.equal(disabledBtns.get("chat-term-mode-switch-chat")?.props.disabled, true);
    assert.equal(disabledBtns.get("chat-term-mode-switch-term")?.props.disabled, true);
  });

  test("matches ModeSwitchIcons aria-label contract and mounts PaneHeadOverflowMenuItems in ShellWork.tsx", async (t) => {
    assert.ok(findHeadlessChromeBinary(), "real Chromium is required for container queries");
    await runRendererProbe(t, {entry:paneEntry, entries:["src/shell/ShellWork.tsx"]}, async (page) => {
      await page.setViewport(AUDIT_WIDTH, AUDIT_HEIGHT);
      assert.deepEqual(await page.evalJson("run()"), {
        labels:["对话模式","终端模式"], emptyPath:true, before:false, closed:true,
      });
      assert.deepEqual(await page.evalJson(`fit(${FIRST_INLINE_DOCK_WIDTH})`), {width:FIRST_INLINE_DOCK_WIDTH,active:true,visible:true,hit:true});
      const expanded = {label:"将 1 个悬浮窗口收入顶栏（0 遮挡）",pressed:"false",tucked:false};
      assert.deepEqual(await page.evalJson("overlay()"), expanded);
      await page.evalJson("toggleDock()");
      assert.deepEqual(await page.evalJson("overlay()"), {
        label:"展开 1 个已收纳悬浮窗口",pressed:"true",tucked:true,
      });
      assert.deepEqual(await page.evalJson(`fit(${DOCK_OVERFLOW_MAX_WIDTH})`), {width:DOCK_OVERFLOW_MAX_WIDTH,active:true,visible:false,hit:false});
      const labels = await page.evalJson("more()");
      for (const label of ["打开运行态检查器", "展开 1 个悬浮窗口", "切换到终端视图"]) {
        assert.ok(labels.includes(label), `missing pane overflow action: ${label}`);
      }
      await page.evalJson('choose("展开 1 个悬浮窗口")');
      assert.deepEqual(await page.evalJson("overlay()"), expanded);
      await page.evalJson('more(); choose("打开运行态检查器")');
      await page.waitFor('document.querySelector(\'[role="dialog"][aria-label="实例运行态检查器"]\')');
      const {top, expected, bottom} = await page.evalJson("anchor()");
      assert.equal(top, expected, "a hidden runtime trigger must anchor the dialog to the pane head");
      assert.ok(top >= bottom, "dialog may not cover the pane head");
    });
  });

  test("PaneHeadOverflowMenuItems exposes equivalent runtime, overlay & mode actions when narrow pane hides inline triggers", () => {
    const testAgentKey = "test-dev/hc:overflow-pane-1";
    const prevDock = floatingDockStore.get();
    try {
      updateFloatingPortalLayer(testAgentKey, { count: 1, paneWidth: 250 });
      const clicked: string[] = [];
      let closed = 0;
      const items: Array<{ label: string; onClick: () => void }> = [];
      const CaptureItem = ({ label, onClick }: { label: string; onClick: () => void }) => {
        items.push({ label, onClick });
        return h("button", { type: "button" }, label);
      };

      const html = renderToStaticMarkup(
        h(PaneHeadOverflowMenuItems, {
          agentKey: testAgentKey,
          mode: "term",
          canSwitchMode: true,
          onModeChange: (next) => clicked.push(`mode:${next}`),
          onToggleOverlays: (key) => clicked.push(`overlay:${key}`),
          onCloseMenu: () => {
            closed += 1;
          },
          MenuItem: CaptureItem,
        }),
      );
      assert.equal(EMOJI_RE.test(html), false);
      assert.deepEqual(
        items.map((i) => i.label),
        ["打开运行态检查器", "收纳 1 个悬浮窗口", "切换到对话视图"],
      );
      items[1]!.onClick();
      items[2]!.onClick();
      assert.deepEqual(clicked, [`overlay:${testAgentKey}`, "mode:chat"]);
      assert.equal(closed, 2);

      // Anchor fallback when inline trigger is display:none (0x0 rect).
      const headRect = { x: 10, y: 40, left: 10, top: 40, right: 260, bottom: 70, width: 250, height: 30, toJSON: () => ({}) } as DOMRect;
      const fakeHiddenEl = {
        getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) } as DOMRect),
        closest: (sel: string) => (sel === ".v3-pane-head" ? { getBoundingClientRect: () => headRect } : null),
      } as unknown as HTMLElement;
      assert.equal(resolveRuntimeAnchorRect(fakeHiddenEl), headRect);
    } finally {
      clearFloatingPortalLayer(testAgentKey);
      floatingDockStore.set(prevDock);
    }
  });
});

describe("b33 pane head: narrow layout flex/container invariants & WCAG 2.2", () => {
  const polishCss = readCss("ui-flagship-polish.css");
  const onboardingCss = readCss("onboarding-unified.css");
  const runtimeDockCss = readCss("runtime-dock.css");
  const shellCss = readCss("shell.css");

  test("pane name yields cleanly (flex: 1 1 0; min-width: 0) and right group preserves overflow guard", () => {
    const nameBlock = extractBlock(polishCss, /\.v3-pane-head\s*>\s*\.v3-pane-name\s*\{/);
    assert.match(nameBlock, /flex:\s*1\s+1\s+0\s*;/);
    assert.match(nameBlock, /min-width:\s*0\s*;/);
    assert.match(nameBlock, /overflow:\s*hidden\s*;/);
    assert.match(nameBlock, /text-overflow:\s*ellipsis\s*;/);
    assert.doesNotMatch(nameBlock, /min-width:\s*48px/, "rigid 48px min-width caused left-edge clipping on inst-overlays-dock-btn");

    const rightBlock = extractBlock(polishCss, /\.v3-pane-head\s*>\s*\.v3-pane-right\s*\{/);
    assert.match(rightBlock, /flex:\s*0\s+1\s+auto\s*;/);
    assert.match(rightBlock, /min-width:\s*0\s*;/);
    assert.match(rightBlock, /overflow:\s*hidden\s*;/);

    const headBlock = extractBlock(shellCss, /^\.v3-pane-head\s*\{/m);
    assert.equal(extractPx(headBlock, "height"), 30, "baseline .v3-pane-head height must stay 30px for floatingDock geometry");
  });

  test("container queries cascade cleanly and keep inst-overlays-dock-btn visible down to 211px without specificity conflict", async () => {
    const breakpoints = [580, 520, 500, 420, 360, DOCK_OVERFLOW_MAX_WIDTH, 160];
    let lastPos = -1;
    for (const bp of breakpoints) {
      const pos = polishCss.search(new RegExp(`@container\\s+panehead\\s*\\(\\s*max-width:\\s*${bp}px\\s*\\)`));
      assert.ok(pos > lastPos, `@container panehead (max-width: ${bp}px) must appear in descending cascade order`);
      lastPos = pos;
    }

    const q520 = extractContainerBlock(polishCss, 520);
    assert.match(q520, /\.v3-pane-head\s*>\s*\.v3-pane-sub\s*\{\s*display:\s*none;/);

    const q420 = extractContainerBlock(polishCss, 420);
    assert.match(q420, /\.v3-pane-head\s+\.ctms-btn\s*>\s*span:not\(\.term-attn-dot\)\s*\{\s*display:\s*none;/);
    assert.match(q420, /\.v3-pane-head\s+\.ctms-btn\s*\{[^}]*width:\s*24px;/s);
    assert.doesNotMatch(q420, /\.ctms-btn\s*\{\s*display:\s*none/, "icon-only mode buttons must stay visible & focusable");

    const q580 = extractContainerBlock(polishCss, 580);
    assert.match(q580, /\.v3-pane-head\s+\.inst-triggers\s+\.inst-rail-btn\b/, "specificity (0,3,0) must beat shell.css (0,2,0)");

    await checkEntryCascade();

    const q360 = extractContainerBlock(polishCss, 360);
    assert.match(q360, /\.inst-triggers\.has-overlays\s*\{\s*display:\s*inline-flex;/);
    assert.match(q360, /\.inst-seg-rail\s*\{\s*display:\s*none;/);
    assert.equal(/:has\s*\(/.test(polishCss), false, "ui-flagship-polish.css must stay free of :has()");

    // Specificity guard: max-width 210px must match or exceed .has-overlays specificity so triggers actually hide below 210px.
    const q210 = extractContainerBlock(polishCss, DOCK_OVERFLOW_MAX_WIDTH);
    assert.match(q210, /\.inst-triggers\.has-overlays/);
    assert.match(q210, /display:\s*none;/);
  });

  test("WCAG 2.2 SC 2.5.8 target size (>= 24px) and aligned 26px outer capsule height", () => {
    const ctmsPill = extractBlock(onboardingCss, /\.ctms-pill\s*\{/);
    const ctmsBtn = extractBlock(onboardingCss, /\.ctms-btn\s*\{/);
    const overlaysBtn = extractBlock(runtimeDockCss, /\.inst-btn\.overlays\s*\{/);
    const segRail = extractBlock(runtimeDockCss, /\.inst-btn\.inst-dyn-capsule\.inst-seg-rail\s*\{/);
    const railBtn = extractBlock(runtimeDockCss, /\.inst-rail-btn\s*\{/);
    const paneActionBtn = extractBlock(polishCss, /\.v3-pane-head\s+\.v3-pane-actions\s+\.v3-icon-btn\.small\s*\{/);

    assert.equal(extractPx(ctmsPill, "height"), 26);
    assert.equal(extractPx(overlaysBtn, "height"), 26);
    assert.equal(extractPx(segRail, "height"), 26);

    assert.ok(extractPx(ctmsBtn, "height") >= 24);
    assert.ok(extractPx(ctmsBtn, "min-width") >= 24);
    assert.ok(extractPx(overlaysBtn, "min-width") >= 24);
    assert.ok(extractPx(railBtn, "height") >= 24);
    assert.ok(extractPx(railBtn, "min-width") >= 24);
    assert.ok(extractPx(paneActionBtn, "width") >= 24);
    assert.ok(extractPx(paneActionBtn, "height") >= 24);

    // Even at <= 210px, action buttons must stay >= 24x24px.
    const q210 = extractContainerBlock(polishCss, DOCK_OVERFLOW_MAX_WIDTH);
    const q210Btn = extractBlock(q210, /\.v3-icon-btn\.small\s*\{/);
    assert.ok(extractPx(q210Btn, "width") >= 24);
    assert.ok(extractPx(q210Btn, "height") >= 24);
  });

  test("WCAG 2.2 SC 2.4.11 focus rings are inset (outline-offset < 0) so overflow:hidden never clips them", () => {
    const ctmsFocus = extractBlock(onboardingCss, /\.ctms-btn:focus-visible\s*\{/);
    assert.ok(extractPx(ctmsFocus, "outline-offset") < 0, ".ctms-btn:focus-visible must use inset outline-offset");

    const overlaysFocus = extractBlock(runtimeDockCss, /\.inst-btn\.overlays:focus-visible\s*\{/);
    assert.ok(extractPx(overlaysFocus, "outline-offset") < 0, ".inst-btn.overlays:focus-visible must use inset outline-offset");

    const railFocus = extractBlock(runtimeDockCss, /\.inst-rail-btn:focus-visible\s*\{/);
    assert.ok(extractPx(railFocus, "outline-offset") < 0, ".inst-rail-btn:focus-visible must use inset outline-offset");

    const paneHeadFocus = extractBlock(polishCss, /\.v3-pane-head\s+:is\([^)]+\):focus-visible\s*\{/);
    assert.ok(extractPx(paneHeadFocus, "outline-offset") < 0, "pane-head focus rings must be inset");
  });

  test("parametric width budget leaves positive headroom (0px clipping) across narrow & wide split panes", () => {
    const widths = [130, 160, DOCK_OVERFLOW_MAX_WIDTH, FIRST_INLINE_DOCK_WIDTH, 250, 300, 360, 361, 420, 421, 451, 500, 521, 581, 700, 900];
    for (const width of widths) {
      for (const railCells of [0, 3, 4] as const) {
        const budget = computePaneHeadBudget(width, railCells);
        assert.ok(
          budget.rightWidth <= budget.innerWidth,
          `pane=${width}px railCells=${railCells}: rightWidth (${budget.rightWidth}) exceeded innerWidth (${budget.innerWidth})`,
        );
        assert.ok(
          budget.leftoverForName >= 0,
          `pane=${width}px railCells=${railCells}: leftoverForName (${budget.leftoverForName}) went negative`,
        );
      }
    }

    // Key baseline regressions from full-audit at 960x720:
    const split960 = computePaneHeadBudget(451, 3);
    assert.equal(split960.hasOverlaysBtn, true);
    assert.equal(split960.hasSegRail, true);
    assert.equal(split960.modeIconOnly, false, "960x720 2-split should preserve labeled 对话|终端 pill");
    assert.ok(split960.leftoverForName >= 80, `expected >= 80px title space at 451px, got ${split960.leftoverForName}`);

    const splitDrawer960 = computePaneHeadBudget(250, 3);
    assert.equal(splitDrawer960.hasOverlaysBtn, true, "drawer-open 250px pane must keep overlay tuck trigger");
    assert.equal(splitDrawer960.hasModeSwitch, true, "drawer-open 250px pane must keep mode switch");
    assert.equal(splitDrawer960.modeIconOnly, true);
    assert.equal(splitDrawer960.hasSegRail, false);
    assert.ok(splitDrawer960.leftoverForName >= 50, `expected >= 50px title space at 250px, got ${splitDrawer960.leftoverForName}`);
  });
});
