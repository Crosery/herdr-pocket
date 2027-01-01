/**
 * Permanent Real-Browser Core Shortcuts & UX Regression E2E Suite (TICK-022 / beta.33):
 *
 * 1. Unit invariants:
 *    - `isBlockingModalDialogOpen` ignores non-modal popovers (`v3-ovis-popover`, `qov-popover`,
 *      `aria-modal="false"`) and catches real blocking modals (`aria-modal="true"`, Radix
 *      `data-state="open"`, `alertdialog`, `.v3-peek`).
 *    - `shouldDesktopShellYieldKeyToMonaco` yields bare `Cmd+D` / `Cmd+Enter` to Monaco while
 *      letting `Cmd+Shift+D` (`splitDown`) and `Cmd+Shift+Enter` (`zoomPane`) reach the shell.
 *    - `matchesCombo` handles CapsLock and non-Latin layouts (`e.code` fallback) while blocking
 *      IME composition (`isComposing`, `keyCode: 229`, `Process`, `Dead`).
 *    - `isNonRepeatableShortcut` guards spawn/close/toggle shortcuts against key-repeat storms.
 *
 * 2. Real Headless Chromium E2E booting the full Desktop app (`demo://local`) with zero console
 *    errors and zero uncaught page errors:
 *    - `Cmd+D` (split right) & `Cmd+Shift+D` (split down) from Terminal & ChatUI composer
 *    - `Cmd+D` works with non-modal `v3-ovis-popover` open; blocked when real modal is open
 *    - `Cmd+D` ignores `repeat: true` and IME `isComposing: true` (strictly single execution)
 *    - `Cmd+Shift+D` works when focus is inside `.monaco-editor`
 *    - `Cmd+E` ChatUI <-> Terminal toggle
 *    - Send message in ChatUI
 *    - `Cmd+T` new tab & `Cmd+W` close split/tab
 *    - `Cmd+K` / `Cmd+P` command palette open/close with focus restoration (not dropped to BODY)
 *    - Window blur/refocus cycle + `Cmd+D`
 *    - Create & rename Space
 *    - Light / Dark theme toggle (`Cmd+Shift+L`)
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";
import { shouldDesktopShellYieldKeyToMonaco } from "../src/lib/monacoSetup.ts";
import { buildShortcutsForPlatform, matchShortcut, matchesCombo } from "../src/shell/shortcuts.ts";
import {
  BLOCKING_MODAL_SELECTOR,
  isBlockingModalDialogOpen,
  isNonRepeatableShortcut,
} from "../src/shell/shortcutGuards.ts";
import { findHeadlessChromeBinary, reserveLoopbackPort } from "./_headlessBrowserHelper.mjs";
import { launchRenderer } from "./_v0347Renderer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const VIEWPORT_W = 1280;
const VIEWPORT_H = 800;

function makeKeyEvent(
  overrides: Partial<KeyboardEvent> & { key: string; code?: string },
): KeyboardEvent {
  return {
    key: overrides.key,
    code: overrides.code ?? "",
    metaKey: Boolean(overrides.metaKey),
    ctrlKey: Boolean(overrides.ctrlKey),
    shiftKey: Boolean(overrides.shiftKey),
    altKey: Boolean(overrides.altKey),
    isComposing: Boolean(overrides.isComposing),
    keyCode: overrides.keyCode ?? 0,
    repeat: Boolean(overrides.repeat),
  } as KeyboardEvent;
}

describe("1. Shortcut guard, Monaco yield, and matching invariants", () => {
  test("isBlockingModalDialogOpen distinguishes real modals from non-modal popovers", () => {
    let seenSelector = "";
    const makeDoc = (hit: boolean) => ({
      querySelector(sel: string) {
        seenSelector = sel;
        return hit ? ({} as Element) : null;
      },
    });
    assert.equal(isBlockingModalDialogOpen(makeDoc(true)), true);
    assert.equal(seenSelector, BLOCKING_MODAL_SELECTOR);
    assert.equal(isBlockingModalDialogOpen(makeDoc(false)), false);
    // Selector must require aria-modal="true", data-state="open", alertdialog, or .v3-peek.
    assert.match(BLOCKING_MODAL_SELECTOR, /aria-modal="true"/);
    assert.match(BLOCKING_MODAL_SELECTOR, /data-state="open"/);
    assert.match(BLOCKING_MODAL_SELECTOR, /role="alertdialog"/);
    assert.match(BLOCKING_MODAL_SELECTOR, /\.v3-peek\[role="dialog"\]/);
  });

  test("shouldDesktopShellYieldKeyToMonaco yields bare Cmd+D/Enter but passes Cmd+Shift+D/Enter", () => {
    const monacoTarget = {
      closest: (sel: string) => (sel.includes(".monaco-editor") ? ({} as Element) : null),
    } as unknown as EventTarget;

    assert.equal(
      shouldDesktopShellYieldKeyToMonaco({
        key: "d", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, target: monacoTarget,
      }),
      true,
    );
    assert.equal(
      shouldDesktopShellYieldKeyToMonaco({
        key: "D", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, target: monacoTarget,
      }),
      false,
    );
    assert.equal(
      shouldDesktopShellYieldKeyToMonaco({
        key: "Enter", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, target: monacoTarget,
      }),
      true,
    );
    assert.equal(
      shouldDesktopShellYieldKeyToMonaco({
        key: "Enter", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, target: monacoTarget,
      }),
      false,
    );
  });

  test("matchesCombo handles CapsLock & non-Latin layouts while blocking IME composition", () => {
    const macTable = buildShortcutsForPlatform(true);
    assert.equal(matchShortcut(makeKeyEvent({ key: "d", code: "KeyD", metaKey: true }), true, macTable), "splitRight");
    assert.equal(matchShortcut(makeKeyEvent({ key: "D", code: "KeyD", metaKey: true }), true, macTable), "splitRight");
    assert.equal(
      matchShortcut(makeKeyEvent({ key: "D", code: "KeyD", metaKey: true, shiftKey: true }), true, macTable),
      "splitDown",
    );
    // Non-Latin layout (e.g. Cyrillic) falls back to physical KeyD.
    assert.equal(matchShortcut(makeKeyEvent({ key: "в", code: "KeyD", metaKey: true }), true, macTable), "splitRight");
    // IME composition must never trigger split/palette shortcuts.
    assert.equal(matchesCombo(makeKeyEvent({ key: "d", code: "KeyD", metaKey: true, isComposing: true }), ["Mod", "D"], true), false);
    assert.equal(matchesCombo(makeKeyEvent({ key: "d", code: "KeyD", metaKey: true, keyCode: 229 }), ["Mod", "D"], true), false);
    assert.equal(matchesCombo(makeKeyEvent({ key: "Process", code: "KeyD", metaKey: true }), ["Mod", "D"], true), false);
    assert.equal(matchesCombo(makeKeyEvent({ key: "Dead", code: "KeyD", metaKey: true }), ["Mod", "D"], true), false);
  });

  test("isNonRepeatableShortcut covers destructive, toggle, and spawn shortcuts", () => {
    for (const id of [
      "splitRight",
      "splitDown",
      "newAgent",
      "newSpace",
      "closeTab",
      "closeWholeTab",
      "togglePaneMode",
      "toggleTheme",
      "palette",
      "jumpAgent",
      "settings",
    ] as const) {
      assert.equal(isNonRepeatableShortcut(id), true, `${id} must be non-repeatable`);
    }
    assert.equal(isNonRepeatableShortcut("nextTab"), false);
    assert.equal(isNonRepeatableShortcut("focusPaneLeft"), false);
  });
});

test("2. Real Headless Chromium E2E: core shortcuts, focus restoration, ChatUI, Space CRUD, and theme toggle", async (t) => {
  const chrome = findHeadlessChromeBinary();
  if (!chrome) {
    assert.ok(!process.env.CI, "desktop CI must have Chromium available");
    t.skip("Chromium unavailable");
    return;
  }

  const port = await reserveLoopbackPort();
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "b33-shortcuts-e2e-vite-"));
  const server = await createViteServer({
    root: DESKTOP_ROOT,
    cacheDir,
    logLevel: "silent",
    server: { host: "127.0.0.1", port, strictPort: true, hmr: false, watch: null },
  });
  await server.listen();
  const page = await launchRenderer(chrome);
  t.after(async () => {
    await page.close().catch(() => {});
    server.httpServer?.closeAllConnections?.();
    await server.close();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  // Track errors inside the page runtime via injected listeners (CDP wrapper handles RPCs).
  const sendChord = async (
    key: string,
    code: string,
    modifiers: number,
    vk: number,
    opts?: { repeat?: boolean },
  ) => {
    await page.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      modifiers,
      key,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
      autoRepeat: Boolean(opts?.repeat),
    });
    await page.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      modifiers,
      key,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
    });
  };
  const META = 4;
  const META_SHIFT = 12;

  const snap = () =>
    page.evalJson<{
      tabs: number;
      panes: number;
      theme: string | null;
      paletteOpen: boolean;
      activeTag: string;
      activeCls: string;
      hasChatComposer: boolean;
      hasXterm: boolean;
      ovisOpen: boolean;
      consoleErrors: string[];
      pageErrors: string[];
    }>(`({
      tabs: document.querySelectorAll('[role="tab"]').length,
      panes: document.querySelectorAll('.v3-tab-layer.is-active .v3-pane').length,
      theme: document.documentElement.getAttribute('data-theme'),
      paletteOpen: Boolean(document.querySelector('.v3-palette')),
      activeTag: document.activeElement?.tagName || '',
      activeCls: (document.activeElement?.className || '').toString(),
      hasChatComposer: Boolean(
        document.querySelector('.v3-tab-layer.is-active .v3-pane.is-focused .chat-pane-layer.is-active'),
      ),
      hasXterm: Boolean(
        document.querySelector('.v3-tab-layer.is-active .v3-pane.is-focused button[aria-label="切换到对话视图"]'),
      ),
      ovisOpen: Boolean(document.querySelector('.v3-ovis-popover')),
      consoleErrors: window.__B33_CONSOLE_ERRORS__ || [],
      pageErrors: window.__B33_PAGE_ERRORS__ || [],
    })`);

  const waitFrames = () =>
    page.evalJson(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))))`);

  await page.send("Emulation.setDeviceMetricsOverride", {
    width: VIEWPORT_W,
    height: VIEWPORT_H,
    deviceScaleFactor: 1,
    mobile: false,
  });

  // Spoof macOS platform/UA so the Linux CI runner verifies the exact macOS Cmd+* bindings too.
  await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel', configurable: true });
      Object.defineProperty(navigator, 'userAgent', {
        get: () => 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
        configurable: true,
      });
      window.__B33_CONSOLE_ERRORS__ = [];
      window.__B33_PAGE_ERRORS__ = [];
      const origErr = console.error.bind(console);
      console.error = (...args) => {
        window.__B33_CONSOLE_ERRORS__.push(args.map((a) => String(a)).join(' '));
        return origErr(...args);
      };
      window.addEventListener('error', (e) => {
        window.__B33_PAGE_ERRORS__.push(String(e.message || e.error || e));
      });
      window.addEventListener('unhandledrejection', (e) => {
        window.__B33_PAGE_ERRORS__.push(String(e.reason?.message || e.reason || e));
      });
      localStorage.clear();
      sessionStorage.clear();
      localStorage.setItem('herdr-pocket-client-session-v1', JSON.stringify({
        server: 'demo://local',
        lastServer: 'demo://local',
        deviceName: 'Shortcuts E2E',
        deviceId: 'demo-viewer',
        token: 'demo',
      }));
      localStorage.setItem('herdr-pocket-client-prefs-v1', JSON.stringify({
        theme: 'light',
        onboarding: 'done',
        tutorialStatus: 2,
        h5LayoutMode: 'desktop',
        showShells: true,
      }));
    `,
  });

  await page.send("Page.navigate", { url: `http://127.0.0.1:${port}/?theme=light` });
  await page.waitFor(
    `Boolean(document.querySelector('button[aria-label="新建终端"]')) && document.querySelectorAll('[role="tab"]').length > 0 && document.querySelectorAll('.v3-tab-layer.is-active .v3-pane').length > 0`,
    25_000,
  );
  await waitFrames();

  const init = await snap();
  assert.equal(init.theme, "light", "initial theme should be light");
  assert.ok(init.panes >= 1, "should render at least 1 active pane");

  // 1) Cmd+D split right & Cmd+Shift+D split down from Terminal
  await page.evalJson(`document.querySelector('.v3-tab-layer.is-active .v3-pane.is-focused .xterm-helper-textarea')?.focus()`);
  await sendChord("d", "KeyD", META, 68);
  await page.waitFor(`document.querySelectorAll('.v3-tab-layer.is-active .v3-pane').length === ${init.panes + 1}`, 10_000);

  await sendChord("D", "KeyD", META_SHIFT, 68);
  await page.waitFor(`document.querySelectorAll('.v3-tab-layer.is-active .v3-pane').length === ${init.panes + 2}`, 10_000);

  // 2) Repeat & IME composing must execute 0 extra splits
  const beforeNoop = (await snap()).panes;
  await sendChord("d", "KeyD", META, 68, { repeat: true });
  await sendChord("D", "KeyD", META_SHIFT, 68, { repeat: true });
  await page.evalJson(`(() => {
    const target = document.activeElement || document.body;
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', code: 'KeyD', metaKey: true, isComposing: true, bubbles: true, cancelable: true }));
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', code: 'KeyD', metaKey: true, keyCode: 229, bubbles: true, cancelable: true }));
  })()`);
  await waitFrames();
  assert.equal((await snap()).panes, beforeNoop, "key repeat and IME composing must not spawn splits");

  // 3) Non-modal popover (v3-ovis-popover) MUST NOT block Cmd+D
  const openedOvis = await page.evalJson<boolean>(`(() => {
    const btn = document.querySelector('.v3-ovis-anchor button');
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  assert.equal(openedOvis, true, "must find and open v3-ovis-popover trigger");
  await page.waitFor(`Boolean(document.querySelector('.v3-ovis-popover'))`, 5_000);
  const panesWithPopover = (await snap()).panes;
  await sendChord("d", "KeyD", META, 68);
  await page.waitFor(`document.querySelectorAll('.v3-tab-layer.is-active .v3-pane').length === ${panesWithPopover + 1}`, 10_000);
  await sendChord("Escape", "Escape", 0, 27);
  await waitFrames();

  // 4) Cmd+Shift+D inside .monaco-editor MUST still split down (while bare Cmd+D yields)
  const panesBeforeMonaco = (await snap()).panes;
  await page.evalJson(`(() => {
    const host = document.createElement('div');
    host.className = 'monaco-editor';
    const ta = document.createElement('textarea');
    host.appendChild(ta);
    document.body.appendChild(host);
    ta.focus();
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'D', code: 'KeyD', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    host.remove();
  })()`);
  await page.waitFor(`document.querySelectorAll('.v3-tab-layer.is-active .v3-pane').length === ${panesBeforeMonaco + 1}`, 10_000);

  // 5) Real blocking modal (Settings via Cmd+,) MUST block Cmd+D
  const panesBeforeModal = (await snap()).panes;
  await sendChord(",", "Comma", META, 188);
  await page.waitFor(`Boolean(document.querySelector('[role="dialog"][data-state="open"]'))`, 5_000);
  await sendChord("d", "KeyD", META, 68);
  await waitFrames();
  assert.equal((await snap()).panes, panesBeforeModal, "blocking Settings modal must suppress Cmd+D");
  await sendChord("Escape", "Escape", 0, 27);
  await page.waitFor(`!document.querySelector('.settings-frame')`, 5_000);
  await waitFrames();

  // 6) Cmd+K / Cmd+P open/close AND focus restoration back to xterm textarea (NOT document.body)
  await page.evalJson(`document.querySelector('.v3-tab-layer.is-active .v3-pane.is-focused .xterm-helper-textarea')?.focus()`);
  await waitFrames();
  const focusedBeforePalette = await snap();
  assert.equal(focusedBeforePalette.activeTag, "TEXTAREA", "xterm textarea should be focused before Cmd+K");

  await sendChord("k", "KeyK", META, 75);
  await page.waitFor(`Boolean(document.querySelector('.v3-palette'))`, 5_000);
  await sendChord("k", "KeyK", META, 75);
  await page.waitFor(`!document.querySelector('.v3-palette')`, 5_000);
  await waitFrames();
  const afterCmdK = await snap();
  assert.notEqual(afterCmdK.activeTag, "BODY", "closing Cmd+K palette must restore focus (not drop to BODY)");
  assert.equal(afterCmdK.activeTag, "TEXTAREA", "closing Cmd+K palette must restore TEXTAREA focus");

  await sendChord("p", "KeyP", META, 80);
  await page.waitFor(`Boolean(document.querySelector('.v3-palette'))`, 5_000);
  await sendChord("Escape", "Escape", 0, 27);
  await page.waitFor(`!document.querySelector('.v3-palette')`, 5_000);
  await waitFrames();
  const afterCmdP = await snap();
  assert.notEqual(afterCmdP.activeTag, "BODY", "closing Cmd+P palette via Escape must restore focus (not drop to BODY)");

  // 7) Cmd+T new tab & Cmd+W close tab
  const tabsBeforeT = (await snap()).tabs;
  await sendChord("t", "KeyT", META, 84);
  await page.waitFor(`document.querySelectorAll('[role="tab"]').length === ${tabsBeforeT + 1}`, 10_000);
  await sendChord("w", "KeyW", META, 87);
  await page.waitFor(`document.querySelectorAll('[role="tab"]').length === ${tabsBeforeT}`, 10_000);

  // 8) Window blur -> refocus -> Cmd+D still works strictly once
  await page.evalJson(`window.dispatchEvent(new Event('blur')); window.dispatchEvent(new Event('focus'));`);
  await waitFrames();
  const panesBeforeBlurSplit = (await snap()).panes;
  await sendChord("d", "KeyD", META, 68);
  await page.waitFor(`document.querySelectorAll('.v3-tab-layer.is-active .v3-pane').length === ${panesBeforeBlurSplit + 1}`, 10_000);

  // 9) Close back down to the initial roomy split via Cmd+W, then test Cmd+E ChatUI <-> Terminal toggle + Cmd+D from ChatUI composer + send message in ChatUI
  for (let i = 0; i < 6; i += 1) {
    const beforeW = (await snap()).panes;
    if (beforeW <= init.panes) break;
    await sendChord("w", "KeyW", META, 87);
    await waitFrames();
  }
  const focusedAgentPane = await page.evalJson<boolean>(`(() => {
    const btn = document.querySelector('.v3-tab-layer.is-active .v3-pane button[aria-label="切换到对话视图"], .v3-tab-layer.is-active .v3-pane button[aria-label="切换到终端视图"]');
    const p = btn?.closest('.v3-pane');
    if (!p) return false;
    p.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    p.click();
    return true;
  })()`);
  assert.equal(focusedAgentPane, true, "must locate a ChatUI-capable agent pane in the active tab");
  await page.waitFor(
    `Boolean(document.querySelector('.v3-tab-layer.is-active .v3-pane.is-focused button[aria-label="切换到对话视图"], .v3-tab-layer.is-active .v3-pane.is-focused button[aria-label="切换到终端视图"]'))`,
    5_000,
  );
  const beforeE = await snap();
  await sendChord("e", "KeyE", META, 69);
  await page.waitFor(
    `Boolean(document.querySelector('.v3-tab-layer.is-active .v3-pane.is-focused .chat-pane-layer.is-active')) === ${JSON.stringify(!beforeE.hasChatComposer)}`,
    5_000,
  );
  const afterFirstE = await snap();
  await sendChord("e", "KeyE", META, 69);
  await page.waitFor(
    `Boolean(document.querySelector('.v3-tab-layer.is-active .v3-pane.is-focused .chat-pane-layer.is-active')) === ${JSON.stringify(!afterFirstE.hasChatComposer)}`,
    5_000,
  );
  const afterSecondE = await snap();
  assert.notEqual(
    afterFirstE.hasChatComposer,
    afterSecondE.hasChatComposer,
    "Cmd+E must toggle cleanly between ChatUI and Terminal views",
  );
  // Ensure we are in ChatUI mode for composer Cmd+D + send test.
  if (!afterSecondE.hasChatComposer) {
    await sendChord("e", "KeyE", META, 69);
    await page.waitFor(
      `Boolean(document.querySelector('.v3-tab-layer.is-active .v3-pane.is-focused .chat-pane-layer.is-active'))`,
      5_000,
    );
  }
  await page.waitFor(
    `Boolean(document.querySelector('.v3-tab-layer.is-active .v3-pane.is-focused .chat-pane-layer.is-active textarea'))`,
    5_000,
  );
  const msgText = "b33-e2e-ping-check";
  const sentMsg = await page.evalJson<boolean>(`(() => {
    const ta = document.querySelector('.v3-tab-layer.is-active .v3-pane.is-focused .chat-pane-layer.is-active textarea');
    if (!ta) return false;
    ta.focus();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
    setter?.call(ta, ${JSON.stringify(msgText)});
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  assert.equal(sentMsg, true, "ChatUI composer textarea should accept input");
  // Cmd+D while focused inside ChatUI composer textarea MUST split right!
  const panesFromComposer = (await snap()).panes;
  await sendChord("d", "KeyD", META, 68);
  await page.waitFor(`document.querySelectorAll('.v3-tab-layer.is-active .v3-pane').length === ${panesFromComposer + 1}`, 10_000);
  // Return focus to the ChatUI pane composer and send the message.
  await page.evalJson(`(() => {
    const ta = document.querySelector('.v3-tab-layer.is-active .chat-pane-layer.is-active textarea');
    ta?.focus();
  })()`);
  await sendChord("Enter", "Enter", 0, 13);
  await page.waitFor(`(document.body.innerText || '').includes(${JSON.stringify(msgText)})`, 10_000);

  // 10) Create Space & Rename Space
  const newSpaceName = "b33-e2e-space";
  const renamedSpaceName = "b33-e2e-space-renamed";
  await page.evalJson(`document.querySelector('button[aria-label="新建空间"]')?.click()`);
  await page.waitFor(`Boolean(document.querySelector('[data-testid="create-space-submit"]'))`, 5_000);
  await page.evalJson(`(() => {
    const input = document.querySelector('[role="dialog"] input[type="text"], [role="dialog"] input:not([type="checkbox"])');
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, ${JSON.stringify(newSpaceName)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await page.evalJson(`document.querySelector('[data-testid="create-space-submit"]')?.click()`);
  await page.waitFor(`(document.querySelector('aside, .v3-sidebar')?.innerText || '').includes(${JSON.stringify(newSpaceName)})`, 10_000);

  // Open context menu on created space and rename it (no silent skip).
  const openedCtx = await page.evalJson<boolean>(`(() => {
    const row = Array.from(document.querySelectorAll('.v3-row.v3-space')).find((el) => (el.textContent || '').includes(${JSON.stringify(newSpaceName)}));
    if (!row) return false;
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 220 }));
    return true;
  })()`);
  assert.equal(openedCtx, true, "must open context menu on newly created space row");
  await page.waitFor(
    `Array.from(document.querySelectorAll('[role="menuitem"], .menu-item, button')).some((el) => /重命名/.test((el.textContent || '').trim()))`,
    5_000,
  );
  const clickedRename = await page.evalJson<boolean>(`(() => {
    const item = Array.from(document.querySelectorAll('[role="menuitem"], .menu-item, button')).find((el) => /重命名/.test((el.textContent || '').trim()));
    if (!item) return false;
    item.click();
    return true;
  })()`);
  assert.equal(clickedRename, true, "must click 重命名 menu item on space context menu");
  await page.waitFor(`Boolean(document.querySelector('[role="dialog"] input'))`, 5_000);
  await page.evalJson(`(() => {
    const input = document.querySelector('[role="dialog"] input');
    if (!input) return;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, ${JSON.stringify(renamedSpaceName)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const confirm = Array.from(document.querySelectorAll('[role="dialog"] button')).find((b) => /确定|保存|确认/.test((b.textContent || '').trim()));
    confirm?.click();
  })()`);
  await page.waitFor(`(document.querySelector('aside, .v3-sidebar')?.innerText || '').includes(${JSON.stringify(renamedSpaceName)})`, 10_000);

  // 11) Light <-> Dark theme toggle via Cmd+Shift+L
  await sendChord("L", "KeyL", META_SHIFT, 76);
  await page.waitFor(`document.documentElement.getAttribute('data-theme') === 'dark'`, 5_000);
  await sendChord("L", "KeyL", META_SHIFT, 76);
  await page.waitFor(`document.documentElement.getAttribute('data-theme') === 'light'`, 5_000);

  // 12) Zero console errors & zero uncaught page errors
  const finalSnap = await snap();
  consoleErrors.push(...finalSnap.consoleErrors);
  pageErrors.push(...finalSnap.pageErrors);
  assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join(" | ")}`);
  assert.deepEqual(consoleErrors, [], `unexpected console errors: ${consoleErrors.join(" | ")}`);
});
