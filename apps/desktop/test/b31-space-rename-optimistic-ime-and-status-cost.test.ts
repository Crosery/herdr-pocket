/**
 * Permanent deterministic regression & real Headless Chromium tests for v0.3.46-beta.31 (`#129`/`#131`):
 * 1. Space rename 0ms optimistic update + instant modal close under 15s stalled RPC, 8s stale `spaces.list`
 *    protection window, clean rollback on failure, and CJK IME composition Enter guard.
 * 2. Optimistic Space create protection against late `spaces.list` responses.
 * 3. Bottom status bar eliminates duplicate `$32.6` across `StatusQuotaStrip` + `StatusRightTelemetry`
 *    and labels rolling 24h estimates honestly (`24h 估值`) instead of misleading `今日`.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";
import { liveStore } from "../src/lib/store.ts";
import {
  clearOptimisticSpaceState,
  reconcileHostSpacesWithOptimistic,
  registerOptimisticSpaceCreate,
  runOptimisticSpaceRename,
} from "../src/lib/optimisticSpaceState.ts";

test("optimisticSpaceState: 0ms rename survives late stale spaces.list, rolls back cleanly on RPC failure, and protects optimistic creates", async () => {
  clearOptimisticSpaceState();
  const baseNow = 1_700_000_000_000;
  liveStore.set({
    ...liveStore.get(),
    spaces: {
      "host-a": [{ id: "sp-1", name: "旧空间", folder: "/workspace/old", tabs: 1 }],
    },
    agents: {
      "host-a": [
        {
          key: "host-a/hc:t1",
          deviceId: "host-a",
          source: "hc",
          localId: "t1",
          harness: "zsh",
          title: "终端",
          where: "旧空间 / 终端",
          status: "idle",
          statusSince: baseNow,
          isShell: true,
        },
      ],
    },
  });

  const shellRenames: Array<[string, string, string, string]> = [];
  const toasts: Array<{ msg: string; err: boolean }> = [];
  let rejectRpc!: (e: Error) => void;
  const slowRpc = new Promise<never>((_res, rej) => {
    rejectRpc = rej;
  });

  const { optimisticName, settled } = runOptimisticSpaceRename({
    target: { deviceId: "host-a", spaceId: "sp-1", name: "旧空间", folder: "/workspace/old" },
    draft: "语音播控",
    renameInShellStore: (h, id, o, n) => shellRenames.push([h, id, o, n]),
    sendRenameRpc: () => slowRpc,
    onToast: (msg, isError) => toasts.push({ msg, err: Boolean(isError) }),
    now: () => baseNow,
  });

  // 0ms immediate update BEFORE slow RPC settles!
  assert.equal(optimisticName, "语音播控");
  assert.equal(liveStore.get().spaces["host-a"]?.[0]?.name, "语音播控");
  assert.equal(liveStore.get().agents["host-a"]?.[0]?.where, "语音播控 / 终端");
  assert.deepEqual(shellRenames[0], ["host-a", "sp-1", "旧空间", "语音播控"]);

  // Late/stale spaces.list returning old name within 8s MUST NOT overwrite the optimistic rename!
  const staleMerged = reconcileHostSpacesWithOptimistic(
    "host-a",
    [{ id: "sp-1", name: "旧空间", folder: "/workspace/old", tabs: 1 }],
    baseNow + 3_000,
  );
  assert.equal(staleMerged[0]?.name, "语音播控");

  // RPC eventually fails -> rolls back cleanly to original name and shows non-blocking error toast.
  rejectRpc(new Error("rpc timeout"));
  const outcome = await settled;
  assert.equal(outcome.ok, false);
  assert.equal(liveStore.get().spaces["host-a"]?.[0]?.name, "旧空间");
  assert.equal(liveStore.get().agents["host-a"]?.[0]?.where, "旧空间 / 终端");
  assert.deepEqual(shellRenames[1], ["host-a", "sp-1", "语音播控", "旧空间"]);
  assert.equal(toasts.some((t) => t.err && t.msg.includes("timeout")), true);

  // Optimistic create survives stale spaces.list lacking the new space and retires once confirmed.
  registerOptimisticSpaceCreate(
    "host-a",
    { id: "sp-new", name: "新空间", folder: "/workspace/new", tabs: 1 },
    baseNow,
  );
  const afterStaleCreate = reconcileHostSpacesWithOptimistic(
    "host-a",
    [{ id: "sp-1", name: "旧空间", folder: "/workspace/old", tabs: 1 }],
    baseNow + 2_000,
  );
  assert.equal(afterStaleCreate.some((s) => s.id === "sp-new" && s.name === "新空间"), true);

  const afterConfirm = reconcileHostSpacesWithOptimistic(
    "host-a",
    [
      { id: "sp-1", name: "旧空间", folder: "/workspace/old", tabs: 1 },
      { id: "sp-new", name: "新空间", folder: "/workspace/new", tabs: 1 },
    ],
    baseNow + 2_500,
  );
  assert.equal(afterConfirm.filter((s) => s.id === "sp-new").length, 1);
  clearOptimisticSpaceState();
});

const browserEntry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { Provider } from "@radix-ui/react-tooltip";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { ShellSidebar } from "/src/shell/ShellSidebar.tsx";
import { StatusQuotaStrip } from "/src/components/StatusQuotaStrip.tsx";
import { StatusRightTelemetry } from "/src/components/StatusRightTelemetry.tsx";
import { SpendOverviewPanel } from "/src/components/SpendOverviewPanel.tsx";
import { clearOptimisticSpaceState, reconcileHostSpacesWithOptimistic } from "/src/lib/optimisticSpaceState.ts";
import { DEMO_URL, mockApi } from "/src/lib/mock.ts";
import { liveStore, settingsStore } from "/src/lib/store.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";

const root = createRoot(document.getElementById("test"));
const origMockCall = mockApi.call.bind(mockApi);

window.__state = {
  renameRpcCalls: [],
};

function installEnv() {
  clearOptimisticSpaceState();
  settingsStore.set({ server: DEMO_URL, deviceId: "viewer-test" });
  const now = Date.now();
  liveStore.set({
    ...liveStore.get(),
    devices: {
      "host-1": { id: "host-1", kind: "host", name: "本机Mac", online: true, lastSeen: now },
    },
    spaces: {
      "host-1": [{ id: "sp-rename", name: "旧空间", folder: "/workspace/voice", tabs: 1 }],
    },
    agents: {
      "host-1": [
        {
          key: "host-1/hc:agy1",
          deviceId: "host-1",
          source: "hc",
          localId: "agy1",
          harness: "antigravity",
          title: "运营平台分析",
          where: "旧空间 / 终端",
          status: "working",
          statusSince: now,
          contextTokens: 105_000,
          contextLimit: 1_048_576,
          costUsd: 32.6,
          model: "gemini-helium",
        },
      ],
    },
  });
  mockApi.call = async (to, method, params) => {
    if (method === "herdr.command" && params?.command === "space.rename") {
      window.__state.renameRpcCalls.push({ to, params });
      // Permanently stall to simulate 15s blocked hostd RPC!
      return new Promise(() => {});
    }
    if (method === "host.usage") {
      return {
        window: params?.window || "24h",
        available: true,
        total: { costUsd: 4802, input: 10_000_000, output: 1_500_000, sessions: 347 },
        byProject: [{ key: "vod", label: "vod-dev", costUsd: 4200, input: 9_000_000, output: 1_000_000, sessions: 200 }],
        byHarness: [{ key: "antigravity", label: "Antigravity", costUsd: 2476.32, input: 6_000_000, output: 900_000, sessions: 322 }],
        byModel: [{ key: "gemini-helium", label: "gemini-helium", costUsd: 2476.32, input: 6_000_000, output: 900_000, sessions: 322 }],
        byDay: [{ key: "2026-12-31", costUsd: 1228.33, input: 2_000_000, output: 300_000, sessions: 80 }],
      };
    }
    if (method === "host.quotas") {
      return { available: true, accounts: [], groups: [], updatedAt: now };
    }
    return origMockCall(to, method, params);
  };
}

window.mountSidebar = () => {
  flushSync(() => root.render(null));
  window.__state.renameRpcCalls = [];
  installEnv();
  flushSync(() =>
    root.render(
      h(Provider, null, h(ToastProvider, null, h("div", { className: "v3", style: { height: "100vh", "--v3-sidebar-effective": "268px" } },
        h(ShellSidebar, {
          collapsed: false,
          canToggle: true,
          onToggle: () => {},
          onConnectRelay: () => {},
          onPairPhone: () => {},
          onNewAgent: () => {},
          onNewSpace: () => {},
          onNewTerminal: () => {},
        }))))
    ),
  );
};

window.applyStaleSpacesList = () => {
  const merged = reconcileHostSpacesWithOptimistic("host-1", [
    { id: "sp-rename", name: "旧空间", folder: "/workspace/voice", tabs: 1 },
  ]);
  liveStore.set((prev) => ({ ...prev, spaces: { ...prev.spaces, "host-1": merged }, rev: prev.rev + 1 }));
};

window.mountStatusBar = () => {
  flushSync(() => root.render(null));
  installEnv();
  const hosts = [{ id: "host-1", name: "本机Mac" }];
  const focused = liveStore.get().agents["host-1"][0];
  const sampleUsage = {
    available: true,
    loading: false,
    anyLoaded: true,
    total: { costUsd: 4802, input: 10_000_000, output: 1_500_000, sessions: 347 },
    byProject: [{ key: "vod", label: "vod-dev", costUsd: 4200, input: 9_000_000, output: 1_000_000, sessions: 200 }],
    byHarness: [{ key: "antigravity", label: "Antigravity", costUsd: 2476.32, input: 6_000_000, output: 900_000, sessions: 322 }],
    byModel: [{ key: "gemini-helium", label: "gemini-helium", costUsd: 2476.32, input: 6_000_000, output: 900_000, sessions: 322 }],
    byDay: [{ key: "2026-12-31", costUsd: 1228.33, input: 2_000_000, output: 300_000, sessions: 80 }],
  };
  flushSync(() =>
    root.render(
      h(Provider, null, h(ToastProvider, null, h("div", { className: "v3", style: { height: "100vh", display: "flex", flexDirection: "column", justifyContent: "space-between", padding: 16 } },
        h(SpendOverviewPanel, { window: "24h", onWindowChange: () => {}, usage: sampleUsage, compact: false }),
        h("div", { className: "v3-status", style: { display: "flex", alignItems: "center", gap: 10 } },
          h("div", { className: "v3-status-left-telemetry" },
            h(StatusQuotaStrip, { hostId: "host-1", hosts, focusedAgent: focused }),
            h(StatusRightTelemetry, { hosts, focusedAgentKey: focused.key }),
          ),
        ),
      ))),
    ),
  );
};

window.restoreStubs = () => {
  mockApi.call = origMockCall;
};
window.run = window.mountSidebar;
`;

test("real browser Light + Dark: space rename closes at 0ms under stalled RPC, IME Enter guarded, and status bar never duplicates $32.6", async (t) => {
  await runRendererProbe(
    t,
    {
      entry: browserEntry,
      entries: [
        "src/shell/ShellSidebar.tsx",
        "src/components/StatusQuotaStrip.tsx",
        "src/components/StatusRightTelemetry.tsx",
        "src/components/SpendOverviewPanel.tsx",
      ],
    },
    async (page) => {
      await page.setViewport(1280, 820);

      for (const theme of ["light", "dark"] as const) {
        await page.evalJson(`document.documentElement.dataset.theme = "${theme}"`);

        // 1. Space rename modal: CJK IME Enter blocked, real Enter closes modal at 0ms despite stalled RPC!
        await page.evalJson(`mountSidebar()`);
        await page.waitFor(`Array.from(document.querySelectorAll('.v3-space')).some(el => el.textContent?.includes("旧空间"))`);
        await page.evalJson(`(() => {
          const sp = Array.from(document.querySelectorAll('.v3-space')).find(el => el.textContent?.includes("旧空间"));
          sp.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 80, clientY: 160 }));
        })()`);
        await page.waitFor(`Array.from(document.querySelectorAll('.v3-menu-item, button')).some(el => el.textContent?.includes("重命名空间"))`);
        await page.evalJson(`(() => {
          const item = Array.from(document.querySelectorAll('button')).find(el => el.textContent?.includes("重命名空间"));
          item.click();
        })()`);
        await page.waitFor(`Boolean(document.querySelector('[role="dialog"] input'))`);

        // Simulate CJK IME composition Enter -> MUST NOT submit or close modal!
        await page.evalJson(`(() => {
          const input = document.querySelector('[role="dialog"] input');
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
          setter.call(input, "语音播控");
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
          input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }));
        })()`);
        const afterIme = await page.evalJson(`({ open: Boolean(document.querySelector('[role="dialog"]')), calls: window.__state.renameRpcCalls.length })`);
        assert.equal(afterIme.open, true, `${theme}: CJK IME Enter must not submit prematurely`);
        assert.equal(afterIme.calls, 0, `${theme}: CJK IME Enter must not send rename RPC`);

        // Finish composition & wait past Safari/macOS post-compositionend echo window before pressing real Enter ->
        // modal closes IMMEDIATELY at 0ms even though RPC never resolves!
        await page.evalJson(`new Promise((resolve) => {
          const input = document.querySelector('[role="dialog"] input');
          input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
          setTimeout(() => {
            input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
            resolve(true);
          }, 120);
        })`);
        await page.waitFor(`!document.querySelector('[role="dialog"]')`);
        const afterSubmit = await page.evalJson(`({
          calls: window.__state.renameRpcCalls.length,
          hasNewName: Array.from(document.querySelectorAll('.v3-space')).some(el => el.textContent?.includes("语音播控")),
        })`);
        assert.equal(afterSubmit.calls, 1, `${theme}: background rename RPC should fire`);
        assert.equal(afterSubmit.hasNewName, true, `${theme}: sidebar must show new space name at 0ms`);

        // Late stale spaces.list MUST NOT bounce the name back to 旧空间!
        await page.evalJson(`applyStaleSpacesList()`);
        const afterStale = await page.evalJson(`Array.from(document.querySelectorAll('.v3-space')).some(el => el.textContent?.includes("语音播控"))`);
        assert.equal(afterStale, true, `${theme}: stale spaces.list must not revert optimistic rename`);

        // 2. Status bar: zero duplicate $32.6 & honest 24h 估值 copy
        await page.evalJson(`mountStatusBar()`);
        await page.waitFor(`Boolean(document.querySelector('[data-testid="status-active-agent-pill"]') && document.querySelector('[data-testid="status-today-spend-pill"]'))`);
        const statusSnap = await page.evalJson(`(() => {
          const spendChip = document.querySelector('[data-testid="status-spend-chip"]')?.textContent?.trim() || "";
          const ctxPill = document.querySelector('[data-testid="status-active-agent-pill"]')?.textContent?.trim() || "";
          const totalPill = document.querySelector('[data-testid="status-today-spend-pill"]')?.textContent?.trim() || "";
          const heroMeta = document.querySelector('.spend-hero-meta')?.textContent?.trim() || "";
          const statusBarText = document.querySelector('.v3-status')?.textContent || "";
          const dollarMatches = statusBarText.match(/\\$32\\.6/g) || [];
          return { spendChip, ctxPill, totalPill, heroMeta, duplicateCount: dollarMatches.length };
        })()`);
        assert.ok(statusSnap.spendChip.includes("$32.6"), `${theme}: StatusQuotaStrip displays focused AGY $32.6`);
        assert.ok(statusSnap.ctxPill.includes("CTX 10%"), `${theme}: StatusRightTelemetry displays CTX 10%`);
        assert.equal(statusSnap.ctxPill.includes("$32.6"), false, `${theme}: CTX pill must NOT duplicate $32.6`);
        assert.equal(statusSnap.duplicateCount, 1, `${theme}: $32.6 must appear at most once in status bar`);
        assert.ok(statusSnap.totalPill.includes("24h 估值"), `${theme}: rolling 24h pill must honestly say 24h 估值`);
        assert.equal(statusSnap.totalPill.includes("今日"), false, `${theme}: rolling 24h pill must not mislabel as 今日`);
        assert.ok(statusSnap.heroMeta.includes("折算估值"), `${theme}: SpendOverviewPanel hero clarifies API equivalent estimate`);
      }

      await page.evalJson(`restoreStubs()`);
      assert.deepEqual(page.pageErrors, []);
      assert.deepEqual(page.consoleErrors, []);
    },
  );
});
