/**
 * Permanent deterministic regression & real Headless Chromium acceptance suite for v0.3.46-beta.31:
 * Minimal 1-2 step "Create Space" UX across Desktop & H5:
 * - 0ms SWR seeding: stalled/slow `spaces.list` RPC NEVER disables Create Space button or swallows Enter
 * - Mode isolation: New Space always starts on `"shell"` even if `hp-last-create-launcher` was `"claude"`
 * - 1-step folder pick direct creation when "更多选项" is collapsed; fill-only when advanced/Worktree is open
 * - Typing plain space name + Enter immediately creates space at 0ms
 * - Expanding "更多选项" preserves full Worktree, target host, launcher, and first task workflow
 * - Collapsed ShellSidebar `+` button, ShellWork `tabs-new-popup` entry, and MobileSidebarDrawer `+` entry
 * - Real browser Light + Dark verification: 0 clipping, 0 `elementFromPoint` occlusion, 0 native controls, 0 console errors
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";
import {
  buildProjectQuickRows,
  canSubmitCreateSpaceNow,
  clearSpaceCreateCache,
  formatMoreOptionsSummary,
  resolveInitialLauncher,
  resolvePrimaryInputIntent,
  seedHostCreateSnapshot,
  shouldDirectCreateOnFolderPick,
  writeHostCreateSnapshot,
} from "../src/components/createSpace/spaceCreateCache.ts";

const EMOJI_RE = /\p{Extended_Pictographic}/u;

test("spaceCreateCache: 0ms SWR seed, mode-isolated launcher, smart name/path intent, and 1-step folder pick rules", () => {
  clearSpaceCreateCache();
  const liveSpaces = {
    "host-1": [
      { id: "sp-1", name: "demo", folder: "/workspace/demo", tabs: 1 },
    ],
  };

  // Cold cache still seeds synchronously from liveStore spaces + default shell launcher.
  const seeded = seedHostCreateSnapshot("host-1", liveSpaces);
  assert.equal(seeded.spaces.length, 1);
  assert.equal(seeded.folders[0], "/workspace/demo");
  assert.equal(seeded.launchers[0]?.id, "shell");
  assert.equal(seeded.canCreate, true);
  assert.equal(canSubmitCreateSpaceNow({ hostId: "host-1", launcher: "shell", busy: false, canCreate: true }), true);

  // Mode isolation: New Space ignores `hp-last-create-launcher = "claude"`, New Agent honors it.
  const launchers = [
    { id: "claude", label: "Claude", takesTask: true },
    { id: "shell", label: "终端", takesTask: false },
  ];
  assert.equal(
    resolveInitialLauncher({ preferNewSpace: true, hasExplicitSpace: false, launchers, savedLauncher: "claude" }),
    "shell",
  );
  assert.equal(
    resolveInitialLauncher({ preferNewSpace: false, hasExplicitSpace: false, launchers, savedLauncher: "claude" }),
    "claude",
  );

  // Smart single-line input: plain name vs path.
  const nameIntent = resolvePrimaryInputIntent("api", ["/workspace/demo"], liveSpaces["host-1"]);
  assert.equal(nameIntent.isPath, false);
  assert.equal(nameIntent.folder, "");
  assert.equal(nameIntent.inferredSpaceName, "api");

  const pathIntent = resolvePrimaryInputIntent("/workspace/demo", ["/workspace/demo"], liveSpaces["host-1"]);
  assert.equal(pathIntent.isPath, true);
  assert.equal(pathIntent.folder, "/workspace/demo");
  assert.equal(pathIntent.inferredSpaceName, "demo-2");

  // 1-step direct create on folder pick only when collapsed + default shell + no worktree/task.
  assert.equal(
    shouldDirectCreateOnFolderPick({ isCreatingSpace: true, moreOptionsOpen: false, useWorktree: false, launcher: "shell", hasTask: false }),
    true,
  );
  assert.equal(
    shouldDirectCreateOnFolderPick({ isCreatingSpace: true, moreOptionsOpen: true, useWorktree: false, launcher: "shell", hasTask: false }),
    false,
  );
  assert.equal(
    shouldDirectCreateOnFolderPick({ isCreatingSpace: true, moreOptionsOpen: false, useWorktree: true, launcher: "shell", hasTask: false }),
    false,
  );

  writeHostCreateSnapshot("host-1", {
    spaces: liveSpaces["host-1"],
    launchers,
    folders: ["/workspace/demo", "/workspace/new-app"],
    canCreate: true,
  });
  const rows = buildProjectQuickRows({
    folders: ["/workspace/demo", "/workspace/new-app"],
    spaces: liveSpaces["host-1"],
    query: "",
  });
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.existing?.id, "sp-1");
  assert.equal(rows[1]?.existing, undefined);

  const summaryDefault = formatMoreOptionsSummary({
    hostLabel: "本机",
    showHost: true,
    launcherId: "shell",
    launcherLabel: "终端",
    useWorktree: false,
    hasCustomName: false,
    hasTask: false,
  });
  assert.equal(summaryDefault.highlighted, false);
  assert.equal(EMOJI_RE.test(summaryDefault.text), false);

  const summaryAdvanced = formatMoreOptionsSummary({
    hostLabel: "本机",
    showHost: false,
    launcherId: "claude",
    launcherLabel: "Claude",
    useWorktree: true,
    hasCustomName: false,
    hasTask: true,
  });
  assert.equal(summaryAdvanced.highlighted, true);
  assert.ok(summaryAdvanced.text.includes("Worktree"));
  clearSpaceCreateCache();
});

const createSpaceBrowserEntry = String.raw`
import { createElement as h, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { Provider } from "@radix-ui/react-tooltip";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { CreateAgentModal } from "/src/views/AgentsView.tsx";
import { clearSpaceCreateCache } from "/src/components/createSpace/spaceCreateCache.ts";
import { MobileSidebarDrawer } from "/src/mobile/MobileSidebarDrawer.tsx";
import { ShellSidebar } from "/src/shell/ShellSidebar.tsx";
import { ShellTabs } from "/src/shell/ShellWork.tsx";
import { DEMO_URL, mockApi } from "/src/lib/mock.ts";
import { native } from "/src/lib/native.ts";
import { localHostIdStore } from "/src/lib/fonts.ts";
import { liveStore, settingsStore } from "/src/lib/store.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import "/src/styles/mobile-phone.css";

const root = createRoot(document.getElementById("test"));
const origMockCall = mockApi.call.bind(mockApi);
const origNativeAvail = native.available;
const origPickFolder = native.pickFolder;

window.__state = {
  createCalls: [],
  createdInfos: [],
  enteredSpaces: [],
  drawerNewSpaceClicks: 0,
  sidebarCollapsedNewSpaceClicks: 0,
  tabsPopupNewSpaceClicks: 0,
  nextPickedFolder: "/workspace/instant-app",
  stallSpacesList: true,
};

function installStubs() {
  localStorage.setItem("hp-last-create-launcher", "claude");
  settingsStore.set({ server: DEMO_URL, deviceId: "desktop-test" });
  localHostIdStore.set("host-local");
  liveStore.set({
    ...liveStore.get(),
    devices: {
      "host-local": { id: "host-local", kind: "host", name: "本机开发机", online: true, lastSeen: Date.now() },
    },
    spaces: {
      "host-local": [
        { id: "sp-existing", name: "existing-app", folder: "/workspace/existing-app", tabs: 1 },
      ],
    },
  });
  native.available = () => true;
  native.pickFolder = async () => window.__state.nextPickedFolder;
  mockApi.call = async (to, method, params) => {
    if (method === "spaces.list") {
      if (window.__state.stallSpacesList) {
        return new Promise(() => {});
      }
      return {
        spaces: [{ id: "sp-existing", name: "existing-app", folder: "/workspace/existing-app", tabs: 1 }],
        launchers: [
          { id: "shell", label: "终端" },
          { id: "claude", label: "Claude" },
        ],
        folders: ["/workspace/existing-app", "/workspace/fresh-repo"],
        canCreate: true,
      };
    }
    if (method === "agent.create") {
      window.__state.createCalls.push({ to, params });
      return {
        agent: to + "/hc:term-" + window.__state.createCalls.length,
        terminal: "term-" + window.__state.createCalls.length,
        space: params.space || ("sp-" + window.__state.createCalls.length),
        tab: "tb-" + window.__state.createCalls.length,
        folder: params.folder || "/workspace/home",
      };
    }
    return origMockCall(to, method, params);
  };
}

function Harness({ mode, preferNewSpace = true }) {
  const [open, setOpen] = useState(true);
  const hosts = [
    { id: "host-local", kind: "host", name: "本机开发机", online: true, lastSeen: Date.now() },
  ];
  if (mode === "sidebar") {
    return h(
      "div",
      { className: "v3 collapsed", style: { height: "100vh", "--v3-sidebar-effective": "48px" } },
      h(ShellSidebar, {
        collapsed: true,
        canToggle: true,
        onToggle: () => {},
        onConnectRelay: () => {},
        onPairPhone: () => {},
        onNewAgent: () => {},
        onNewSpace: () => { window.__state.sidebarCollapsedNewSpaceClicks += 1; },
        onNewTerminal: () => {},
      }),
    );
  }
  if (mode === "drawer") {
    return h(
      "div",
      { className: "mp-shell", style: { height: "100vh" } },
      h(MobileSidebarDrawer, {
        open: true,
        onClose: () => {},
        hosts,
        hostCounts: { "host-local": 1 },
        allCount: 1,
        hostFilter: null,
        onSelectHost: () => {},
        spaces: [["existing-app", 1]],
        scopeCount: 1,
        spaceFilter: null,
        onSelectSpace: () => {},
        onNewInSpace: () => {},
        onNewSpace: () => { window.__state.drawerNewSpaceClicks += 1; },
        onOpenDevices: () => {},
        onOpenSettings: () => {},
      }),
    );
  }
  if (mode === "tabs") {
    return h(
      "div",
      { className: "v3", style: { height: "100vh", display: "flex", flexDirection: "column" } },
      h(ShellTabs, {
        onNewTerminal: () => {},
        onNewAgent: () => {},
        onNewSpace: () => { window.__state.tabsPopupNewSpaceClicks += 1; },
        padForLights: false,
      }),
    );
  }
  return h(CreateAgentModal, {
    open,
    onOpenChange: setOpen,
    hosts,
    defaultHost: "host-local",
    defaultSpace: null,
    preferNewSpace,
    onCreated: (info) => { window.__state.createdInfos.push(info); },
    onOpenExistingSpace: (hostId, sp) => { window.__state.enteredSpaces.push({ hostId, name: sp.name }); },
  });
}

window.mountCreateSpace = (opts = {}) => {
  flushSync(() => root.render(null));
  clearSpaceCreateCache();
  window.__state.createCalls = [];
  window.__state.createdInfos = [];
  window.__state.enteredSpaces = [];
  window.__state.stallSpacesList = opts.stallSpacesList !== false;
  window.__state.nextPickedFolder = opts.nextPickedFolder || "/workspace/instant-app";
  installStubs();
  flushSync(() =>
    root.render(h(Provider, null, h(ToastProvider, null, h(Harness, { key: String(Math.random()), mode: "modal", preferNewSpace: opts.preferNewSpace !== false })))),
  );
};

window.mountDrawer = () => {
  flushSync(() => root.render(null));
  window.__state.drawerNewSpaceClicks = 0;
  installStubs();
  flushSync(() =>
    root.render(h(Provider, null, h(ToastProvider, null, h(Harness, { key: String(Math.random()), mode: "drawer" })))),
  );
};

window.mountCollapsedSidebar = () => {
  flushSync(() => root.render(null));
  window.__state.sidebarCollapsedNewSpaceClicks = 0;
  installStubs();
  flushSync(() =>
    root.render(h(Provider, null, h(ToastProvider, null, h(Harness, { key: String(Math.random()), mode: "sidebar" })))),
  );
};

window.mountShellTabs = () => {
  flushSync(() => root.render(null));
  window.__state.tabsPopupNewSpaceClicks = 0;
  installStubs();
  flushSync(() =>
    root.render(h(Provider, null, h(ToastProvider, null, h(Harness, { key: String(Math.random()), mode: "tabs" })))),
  );
};

window.restoreStubs = () => {
  mockApi.call = origMockCall;
  native.available = origNativeAvail;
  native.pickFolder = origPickFolder;
};
window.run = window.mountCreateSpace;
`;

test("real browser Light + Dark: 0ms submit under stalled spaces.list, 1-step folder pick, Worktree foldout, zero clip/occlusion", async (t) => {
  await runRendererProbe(
    t,
    { entry: createSpaceBrowserEntry, entries: ["src/views/AgentsView.tsx", "src/components/createSpace/CreateSpaceForm.tsx", "src/mobile/MobileSidebarDrawer.tsx", "src/shell/ShellSidebar.tsx", "src/shell/ShellWork.tsx"] },
    async (page) => {
      await page.setViewport(1280, 820);

      const auditGeometry = async (label: string) => {
        const res = await page.evalJson(`(() => {
          const modal = document.querySelector('[data-tour="create-agent-modal"]');
          if (!modal) return { ok: false, reason: "modal missing" };
          const nativeSelects = modal.querySelectorAll("select").length;
          const nativeChecks = modal.querySelectorAll('input[type="checkbox"]').length;
          const buttons = Array.from(modal.querySelectorAll("button")).filter((b) => {
            const r = b.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });
          const clipped = [];
          const occluded = [];
          for (const b of buttons) {
            const r = b.getBoundingClientRect();
            if (r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) {
              clipped.push(b.textContent?.trim() || b.getAttribute("aria-label") || "btn");
            }
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            const hit = document.elementFromPoint(cx, cy);
            if (!hit || (!b.contains(hit) && !hit.contains(b))) {
              occluded.push((b.textContent?.trim() || b.getAttribute("aria-label") || "btn") + "<-" + (hit ? hit.tagName + "." + String(hit.className) : "null"));
            }
          }
          return { ok: nativeSelects === 0 && nativeChecks === 0 && clipped.length === 0 && occluded.length === 0, nativeSelects, nativeChecks, clipped, occluded, buttonCount: buttons.length };
        })()`);
        assert.equal(res.ok, true, `${label}: ${JSON.stringify(res)}`);
      };

      const clickSelector = async (sel: string) => {
        const pt = await page.evalJson(`(() => {
          const el = document.querySelector(${JSON.stringify(sel)});
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`);
        assert.ok(pt, `element ${sel} must exist`);
        for (const type of ["mousePressed", "mouseReleased"]) {
          await page.send("Input.dispatchMouseEvent", { type, x: pt.x, y: pt.y, button: "left", clickCount: 1 });
        }
      };

      for (const theme of ["light", "dark"] as const) {
        await page.evalJson(`document.documentElement.dataset.theme = "${theme}"`);

        // 1. Stalled spaces.list RPC -> 0ms enabled Create Space button, hidden advanced panel, Enter submits immediately!
        await page.evalJson(`mountCreateSpace({ stallSpacesList: true })`);
        await page.waitFor(`Boolean(document.querySelector('[data-testid="create-space-submit"]'))`);
        const initialSnap = await page.evalJson(`(() => {
          const submit = document.querySelector('[data-testid="create-space-submit"]');
          const adv = document.querySelector('[data-testid="create-space-advanced-panel"]');
          const toggle = document.querySelector('[data-testid="create-space-more-toggle"]');
          return {
            disabled: submit?.disabled,
            label: submit?.textContent?.trim(),
            hasAdv: Boolean(adv),
            toggleText: toggle?.textContent?.trim(),
          };
        })()`);
        assert.equal(initialSnap.disabled, false, `${theme}: Create button must be enabled at 0ms even when spaces.list stalls`);
        assert.equal(initialSnap.label, "创建空间");
        assert.equal(initialSnap.hasAdv, false, `${theme}: Advanced options must start collapsed`);
        assert.ok(initialSnap.toggleText.includes("终端"), `${theme}: New Space must stay on shell despite saved claude`);
        await auditGeometry(`${theme}: collapsed stalled modal`);

        // Type plain space name "api" and press Enter -> instant create without waiting for spaces.list!
        await page.evalJson(`(() => {
          const input = document.querySelector('[data-tour="create-agent-modal"] input');
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
          setter.call(input, "api");
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        })()`);
        await page.waitFor(`window.__state.createdInfos.length === 1`);
        const enterCall = await page.evalJson(`window.__state.createCalls[0]`);
        assert.equal(enterCall.params.spaceName, "api");
        assert.equal(enterCall.params.launcher, "shell");
        assert.equal(enterCall.params.folder, undefined);

        // 2. 1-step folder pick while collapsed -> creates immediately without extra confirmation!
        await page.evalJson(`mountCreateSpace({ stallSpacesList: false, nextPickedFolder: "/workspace/instant-app" })`);
        await page.waitFor(`Boolean(document.querySelector('[data-testid="create-space-quick-create"]') && document.querySelector('[data-testid="create-space-pick-folder"]'))`);
        await clickSelector('[data-testid="create-space-pick-folder"]');
        await page.waitFor(`window.__state.createdInfos.length === 1`);
        const pickCall = await page.evalJson(`window.__state.createCalls[0]`);
        assert.equal(pickCall.params.folder, "/workspace/instant-app");
        assert.equal(pickCall.params.spaceName, "instant-app");
        assert.equal(pickCall.params.launcher, "shell");

        // 3. Expand "更多选项" -> Worktree + AI launcher preserved; folder pick fills instead of auto-submitting!
        await page.evalJson(`mountCreateSpace({ stallSpacesList: false, nextPickedFolder: "/workspace/wt-repo" })`);
        await page.waitFor(`Boolean(document.querySelector('[data-testid="create-space-quick-create"]') && document.querySelector('[data-testid="create-space-more-toggle"]'))`);
        await clickSelector('[data-testid="create-space-more-toggle"]');
        await page.waitFor(`Boolean(document.querySelector('[data-testid="create-space-advanced-panel"]'))`);
        await auditGeometry(`${theme}: expanded advanced panel`);
        await clickSelector('[data-testid="create-space-pick-folder"]');
        await page.waitFor(`document.querySelector('[data-tour="create-agent-modal"] input')?.value === "/workspace/wt-repo"`);
        const callsAfterOpenPick = await page.evalJson(`window.__state.createCalls.length`);
        assert.equal(callsAfterOpenPick, 0, `${theme}: folder pick with More Options open must fill instead of auto-submitting`);
        await clickSelector('[data-tour="create-agent-modal"] [role="switch"]');
        await page.waitFor(`document.querySelector('[data-testid="create-space-submit"]')?.textContent?.includes("Worktree")`);
        await clickSelector('[data-testid="create-space-submit"]');
        await page.waitFor(`window.__state.createdInfos.length === 1`);
        const wtCall = await page.evalJson(`window.__state.createCalls[0]`);
        assert.equal(wtCall.params.folder, "/workspace/wt-repo");
        assert.ok(String(wtCall.params.worktreeBranch || "").startsWith("feat/"));
      }

      // 4. Collapsed desktop ShellSidebar exposes visible, unclipped + New Space button
      await page.setViewport(1280, 820);
      await page.evalJson(`mountCollapsedSidebar()`);
      await page.waitFor(`Boolean(document.querySelector('[data-testid="sidebar-collapsed-new-space"]'))`);
      const sideBtnCheck = await page.evalJson(`(() => {
        const el = document.querySelector('[data-testid="sidebar-collapsed-new-space"]');
        const r = el.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { ok: r.width > 0 && r.left >= 0 && r.right <= innerWidth && el.contains(hit) };
      })()`);
      assert.equal(sideBtnCheck.ok, true, "collapsed sidebar + New Space button must be visible, unclipped, unoccluded");
      await clickSelector('[data-testid="sidebar-collapsed-new-space"]');
      const sidebarClicks = await page.evalJson(`window.__state.sidebarCollapsedNewSpaceClicks`);
      assert.equal(sidebarClicks, 1);

      // 5. Recent project row 1-click "创建" and "进入" actions work immediately
      await page.evalJson(`mountCreateSpace({ stallSpacesList: false })`);
      await page.waitFor(`Boolean(document.querySelector('[data-testid="create-space-quick-create"]'))`);
      await clickSelector('[data-testid="create-space-quick-create"]');
      await page.waitFor(`window.__state.createCalls.length === 1`);
      const quickCall = await page.evalJson(`window.__state.createCalls[0]`);
      assert.equal(quickCall.params.folder, "/workspace/fresh-repo");

      // 6. ShellTabs tabs-new-popup exposes 新建空间… and triggers onNewSpace
      await page.setViewport(1280, 820);
      await page.evalJson(`mountShellTabs()`);
      await page.waitFor(`Boolean(document.querySelector('[data-tour="tabs-new-dropdown-btn"]'))`);
      await clickSelector('[data-tour="tabs-new-dropdown-btn"]');
      await page.waitFor(`Boolean(document.querySelector('[data-tour="tabs-new-popup"]'))`);
      const newSpaceMenuFound = await page.evalJson(`(() => {
        const items = Array.from(document.querySelectorAll('[data-tour="tabs-new-popup"] button'));
        const item = items.find((b) => b.textContent && b.textContent.includes("新建空间"));
        if (!item) return false;
        item.click();
        return true;
      })()`);
      assert.equal(newSpaceMenuFound, true, "tabs-new-popup must render 新建空间… menu item");
      assert.equal(await page.evalJson(`window.__state.tabsPopupNewSpaceClicks`), 1);

      // 7. H5 MobileSidebarDrawer renders visible + New Space button cleanly at 390x844
      await page.setViewport(390, 844);
      await page.evalJson(`mountDrawer()`);
      await page.waitFor(`Boolean(document.querySelector('[data-testid="mp-drawer-new-space"]'))`);
      await clickSelector('[data-testid="mp-drawer-new-space"]');
      const drawerClicks = await page.evalJson(`window.__state.drawerNewSpaceClicks`);
      assert.equal(drawerClicks, 1);

      await page.evalJson(`restoreStubs()`);
      assert.deepEqual(page.pageErrors, []);
      assert.deepEqual(page.consoleErrors, []);
    },
  );
});
