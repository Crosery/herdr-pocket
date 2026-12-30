/**
 * H5 Mobile Quick Session Resume Strip & 1-Tap Horizontal Session Filter Bar Regression Suite.
 *
 * Verifies:
 *  1. Pure selector (`selectWebQuickSessions`): priority (desktop > pinned > recent),
 *     deduplication, max 5 cap, filtering deleted/dormant/shell/exitedToShell, status dots.
 *  2. Persistence (`mobileQuickSessions.ts`): per-server localStorage isolation, max 8 recents /
 *     max 6 pinned, reload hydration, and graceful QuotaExceededError in-memory fallback.
 *  3. Filtering & high-count noise reduction (`mobileSessionFilters.ts`): [全部 N], [仅活跃 M],
 *     space filter chips ordering & counts, auto-collapse idle/offline ONLY when >= 12 & active > 0
 *     & no search/filter (small lists < 12 remain 100% expanded).
 *  4. Real Vite + Headless Chrome E2E across 390x844 Dark and 320x680 Light:
 *     - Real MobileAppShell + MobileAgentsTab + mobile-quick-sessions.css rendering
 *     - Zero clipping, zero elementFromPoint occlusion, zero horizontal page overflow
 *     - 1-tap [仅活跃], space capsule toggle, [全部] reset, large-list idle fold & 1-tap expand
 *     - 1-tap quick pill open (records recent to localStorage) + 1-tap pin toggle (no navigation)
 *     - Page reload restores persisted pinned & recent sessions scoped by server.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";
import type { Agent, Device } from "@herdr-pocket/protocol";
import {
  MAX_WEB_PINNED_AGENTS,
  MAX_WEB_RECENT_AGENTS,
  MAX_WEB_QUICK_SESSION_PILLS,
  getWebQuickSessionBucket,
  isWebPinnedAgentKey,
  recordWebRecentAgentKey,
  resetWebQuickSessionMemoryForTests,
  selectWebQuickSessions,
  toggleWebPinnedAgentKey,
} from "../src/mobile/mobileQuickSessions.ts";
import {
  AUTO_COLLAPSE_IDLE_THRESHOLD,
  buildSpaceFilterChips,
  isQuietGroupFolded,
  matchesSessionStatusMode,
  shouldAutoCollapseQuietSessions,
} from "../src/mobile/mobileSessionFilters.ts";
import { findHeadlessChromeBinary, reserveLoopbackPort } from "./_headlessBrowserHelper.mjs";
import { launchRenderer } from "./_v0347Renderer.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(TEST_DIR, "..");

const BLOCKED_INTERACTION = {
  kind: "permission" as const,
  source: "terminal" as const,
  prompt: "允许执行发布验收命令？",
};

function makeDevice(id: string, online = true): Device {
  return { id, name: `Mac-${id}`, kind: "host", online, createdAt: 1_000, lastSeenAt: 2_000 };
}

function makeAgent(id: string, overrides: Partial<Agent> = {}): Agent {
  const deviceId = overrides.deviceId ?? "h1";
  const status = overrides.status ?? "idle";
  return {
    key: `${deviceId}/${id}`,
    deviceId,
    deviceName: `Mac-${deviceId}`,
    id,
    harness: "claude",
    status,
    interaction: status === "blocked" ? BLOCKED_INTERACTION : undefined,
    where: "alpha",
    title: `Task ${id}`,
    cwd: `/workspace/${overrides.where ?? "alpha"}`,
    updatedAt: 10_000,
    statusSince: 10_000,
    ...overrides,
  };
}

class MemoryStorage implements Storage {
  private readonly map = new Map<string, string>();
  public throwOnSet = false;
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  key(index: number) {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    if (this.throwOnSet) {
      const err = new Error("QuotaExceededError");
      err.name = "QuotaExceededError";
      throw err;
    }
    this.map.set(key, String(value));
  }
}

describe("H5 quick session resume store & selector", () => {
  test("selectWebQuickSessions enforces desktop > pinned > recent priority, dedup, filtering, and max 5 cap", () => {
    const devices: Record<string, Device> = {
      h1: makeDevice("h1", true),
      h2: makeDevice("h2", false),
    };
    const agents: Agent[] = [
      makeAgent("a1", { status: "blocked" }),
      makeAgent("a2", { status: "working" }),
      makeAgent("a3", { status: "done" }),
      makeAgent("a4", { status: "idle" }),
      makeAgent("a5", { deviceId: "h2", status: "working" }),
      makeAgent("a6", { status: "idle" }),
      makeAgent("dormant1", { status: "idle", dormant: true }),
      makeAgent("shell1", { status: "idle", isShell: true }),
      makeAgent("exited1", { status: "idle", exitedToShell: true }),
    ];

    const picked = selectWebQuickSessions({
      agents,
      devices,
      pendingRemoteFocusKey: "h1/a1",
      pinnedKeys: ["h1/a1", "h1/a2", "h1/dormant1", "h1/missing"],
      recentKeys: ["h1/a2", "h1/shell1", "h1/exited1", "h1/a3", "h1/a4", "h2/a5", "h1/a6"],
    });

    assert.equal(picked.length, MAX_WEB_QUICK_SESSION_PILLS);
    assert.deepEqual(
      picked.map((x) => [x.agent.key, x.origin, x.originLabel, x.pinned, x.status]),
      [
        ["h1/a1", "desktop", "电脑", true, "blocked"],
        ["h1/a2", "pinned", "置顶", true, "working"],
        ["h1/a3", "recent", "最近", false, "done"],
        ["h1/a4", "recent", "最近", false, "idle"],
        ["h2/a5", "recent", "最近", false, "offline"],
      ],
    );
  });

  test("persists recent (<=8) and pinned (<=6) scoped per server and survives QuotaExceededError", () => {
    const prevStorage = globalThis.localStorage;
    const storage = new MemoryStorage();
    Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
    try {
      resetWebQuickSessionMemoryForTests();
      const serverA = "https://alpha.pocket.example.com";
      const serverB = "https://beta.pocket.example.com";

      for (let i = 1; i <= MAX_WEB_RECENT_AGENTS + 3; i += 1) {
        recordWebRecentAgentKey(`h1/r${i}`, serverA);
      }
      for (let i = 1; i <= MAX_WEB_PINNED_AGENTS + 2; i += 1) {
        assert.equal(toggleWebPinnedAgentKey(`h1/p${i}`, serverA), true);
      }
      recordWebRecentAgentKey("h1/b-only", serverB);

      const bucketA = getWebQuickSessionBucket(serverA);
      assert.equal(bucketA.recentAgentKeys.length, MAX_WEB_RECENT_AGENTS);
      assert.equal(bucketA.recentAgentKeys[0], `h1/r${MAX_WEB_RECENT_AGENTS + 3}`);
      assert.equal(bucketA.pinnedAgentKeys.length, MAX_WEB_PINNED_AGENTS);
      assert.equal(bucketA.pinnedAgentKeys[0], `h1/p${MAX_WEB_PINNED_AGENTS + 2}`);

      const bucketB = getWebQuickSessionBucket(serverB);
      assert.deepEqual(bucketB.recentAgentKeys, ["h1/b-only"]);
      assert.deepEqual(bucketB.pinnedAgentKeys, []);

      resetWebQuickSessionMemoryForTests();
      assert.deepEqual(getWebQuickSessionBucket(serverA).pinnedAgentKeys, bucketA.pinnedAgentKeys);
      assert.equal(isWebPinnedAgentKey(`h1/p${MAX_WEB_PINNED_AGENTS + 2}`, serverA), true);
      assert.equal(isWebPinnedAgentKey(`h1/p${MAX_WEB_PINNED_AGENTS + 2}`, serverB), false);

      assert.equal(toggleWebPinnedAgentKey(`h1/p${MAX_WEB_PINNED_AGENTS + 2}`, serverA), false);
      assert.equal(isWebPinnedAgentKey(`h1/p${MAX_WEB_PINNED_AGENTS + 2}`, serverA), false);

      storage.throwOnSet = true;
      assert.doesNotThrow(() => {
        recordWebRecentAgentKey("h1/quota-recent", serverA);
        assert.equal(toggleWebPinnedAgentKey("h1/quota-pin", serverA), true);
      });
      assert.equal(getWebQuickSessionBucket(serverA).recentAgentKeys[0], "h1/quota-recent");
      assert.equal(isWebPinnedAgentKey("h1/quota-pin", serverA), true);
    } finally {
      resetWebQuickSessionMemoryForTests();
      Object.defineProperty(globalThis, "localStorage", { value: prevStorage, configurable: true, writable: true });
    }
  });
});

describe("H5 session filter chips & large-list quiet auto-collapse", () => {
  test("buildSpaceFilterChips prioritizes spaces with blocked/working sessions and computes accurate counts", () => {
    const devices: Record<string, Device> = { h1: makeDevice("h1", true) };
    const agents: Agent[] = [
      makeAgent("1", { where: "docs", status: "idle" }),
      makeAgent("2", { where: "docs", status: "idle" }),
      makeAgent("3", { where: "docs", status: "idle" }),
      makeAgent("4", { where: "api", status: "working" }),
      makeAgent("5", { where: "mobile", status: "blocked" }),
    ];
    const chips = buildSpaceFilterChips(agents, devices);
    assert.deepEqual(
      chips.map((c) => [c.space, c.count, c.blocked, c.working]),
      [
        ["mobile", 1, 1, 0],
        ["api", 1, 0, 1],
        ["docs", 3, 0, 0],
      ],
    );
  });

  test("matchesSessionStatusMode activeOnly shows strictly blocked + working", () => {
    assert.equal(matchesSessionStatusMode("blocked", { activeOnly: true, statusFilter: null }), true);
    assert.equal(matchesSessionStatusMode("working", { activeOnly: true, statusFilter: null }), true);
    assert.equal(matchesSessionStatusMode("done", { activeOnly: true, statusFilter: null }), false);
    assert.equal(matchesSessionStatusMode("idle", { activeOnly: true, statusFilter: null }), false);
    assert.equal(matchesSessionStatusMode("offline", { activeOnly: true, statusFilter: null }), false);
  });

  test("auto-collapse triggers only for >= 12 sessions with active > 0 and no search/filter, and respects manual override", () => {
    assert.equal(
      shouldAutoCollapseQuietSessions({
        totalCount: AUTO_COLLAPSE_IDLE_THRESHOLD - 1,
        activeCount: 2,
        hasSearch: false,
        hasFilter: false,
      }),
      false,
    );
    assert.equal(
      shouldAutoCollapseQuietSessions({
        totalCount: AUTO_COLLAPSE_IDLE_THRESHOLD + 4,
        activeCount: 0,
        hasSearch: false,
        hasFilter: false,
      }),
      false,
    );
    assert.equal(
      shouldAutoCollapseQuietSessions({
        totalCount: AUTO_COLLAPSE_IDLE_THRESHOLD,
        activeCount: 2,
        hasSearch: false,
        hasFilter: false,
      }),
      true,
    );
    assert.equal(
      shouldAutoCollapseQuietSessions({
        totalCount: AUTO_COLLAPSE_IDLE_THRESHOLD + 3,
        activeCount: 2,
        hasSearch: true,
        hasFilter: false,
      }),
      false,
    );
    assert.equal(
      isQuietGroupFolded({ group: "idle", autoCollapseQuiet: true, manualFoldOverride: undefined, hasSearchOrFilter: false }),
      true,
    );
    assert.equal(
      isQuietGroupFolded({ group: "offline", autoCollapseQuiet: true, manualFoldOverride: undefined, hasSearchOrFilter: false }),
      true,
    );
    assert.equal(
      isQuietGroupFolded({ group: "working", autoCollapseQuiet: true, manualFoldOverride: undefined, hasSearchOrFilter: false }),
      false,
    );
    assert.equal(
      isQuietGroupFolded({ group: "idle", autoCollapseQuiet: true, manualFoldOverride: false, hasSearchOrFilter: false }),
      false,
    );
  });
});

function buildBrowserHarnessEntry(): string {
  return `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import * as Tooltip from "@radix-ui/react-tooltip";
import "/src/styles/tokens.css";
import "/src/styles/shell.css";
import "/src/styles/app.css";
import "/src/styles/mobile-parity.css";
import "/src/styles/ui-flagship-polish.css";
import "/src/styles/mobile-quick-sessions.css";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { MobileAppShell, type MobileTabId } from "/src/mobile/MobileAppShell.tsx";
import { liveStore, settingsStore } from "/src/lib/store.ts";
import { syncedUiStateStore } from "/src/lib/uiStateSync.ts";
import { recordWebRecentAgentKey, toggleWebPinnedAgentKey } from "/src/mobile/mobileQuickSessions.ts";

window.WebSocket = class {
  static OPEN = 1;
  readyState = 1;
  send() {}
  close() { this.readyState = 3; }
  addEventListener() {}
  removeEventListener() {}
};

const params = new URLSearchParams(location.search);
const theme = params.get("theme") === "light" ? "light" : "dark";
const server = params.get("server") || "https://h5-quick-qa.pocket.example.com";
const seedInitial = params.get("seed") !== "0";
document.documentElement.dataset.theme = theme;

const devices = {
  h1: { id: "h1", name: "MacBook Pro", kind: "host", online: true, createdAt: 1000, lastSeenAt: 9000 },
  h2: { id: "h2", name: "Lab Mini", kind: "host", online: false, createdAt: 1000, lastSeenAt: 5000 },
};

const now = Date.now();
const mk = (id, where, status, extra = {}) => ({
  key: (extra.deviceId || "h1") + "/" + id,
  deviceId: extra.deviceId || "h1",
  deviceName: (extra.deviceId || "h1") === "h1" ? "MacBook Pro" : "Lab Mini",
  id,
  harness: "claude",
  status,
  interaction: status === "blocked" ? { kind: "permission", source: "terminal", prompt: "允许执行发布脚本？" } : undefined,
  where,
  title: extra.title || ("Session " + id),
  cwd: "/workspace/" + where,
  updatedAt: now - (extra.age || 1000),
  statusSince: now - (extra.age || 1000),
  ...extra,
});

const agentsList = [
  mk("desk-focus", "core", "blocked", { title: "审批发布脚本", age: 500 }),
  mk("work-1", "core", "working", { title: "修复会话检索", age: 1200 }),
  mk("work-2", "web", "working", { title: "重构移动端卡片", age: 1500 }),
  mk("done-1", "web", "done", { title: "完成图标对齐", age: 2000 }),
  ...Array.from({ length: 9 }, (_, i) => mk("idle-" + (i + 1), i < 5 ? "core" : "docs", "idle", { title: "历史空闲会话 " + (i + 1), age: 5000 + i * 1000 })),
  mk("off-1", "docs", "idle", { deviceId: "h2", title: "离线历史会话", age: 20000 }),
  mk("dormant-x", "core", "idle", { title: "休眠不该出现", dormant: true }),
  mk("shell-x", "core", "idle", { title: "终端不该出现", isShell: true }),
];

settingsStore.set((prev) => ({
  ...prev,
  server,
  deviceId: "phone-qa",
  mobileUiV3: false,
  theme,
  textScale: 1,
  showShells: false,
}));

liveStore.set((prev) => ({
  ...prev,
  link: "online",
  devices,
  agents: {
    h1: agentsList.filter((a) => a.deviceId === "h1"),
    h2: agentsList.filter((a) => a.deviceId === "h2"),
  },
}));

syncedUiStateStore.set((prev) => ({
  ...prev,
  pendingRemoteFocus: {
    workbenchMode: "work",
    selectedAgentKey: "h1/desk-focus",
    selectedSpaceKey: null,
    assistantSection: null,
    updatedAt: now,
    updatedByDeviceId: "desktop-1",
  },
}));

if (seedInitial) {
  recordWebRecentAgentKey("h1/done-1", server);
  recordWebRecentAgentKey("h1/work-2", server);
  if (!localStorage.getItem("seeded-pin-flag")) {
    toggleWebPinnedAgentKey("h1/work-1", server);
    localStorage.setItem("seeded-pin-flag", "1");
  }
}

window.__selectedHistory = [];

function Harness() {
  const [tab, setTab] = useState<MobileTabId>("agents");
  const [selectedAgentKey, setSelectedAgentKey] = useState<string | null>(null);
  return (
    <Tooltip.Provider>
      <ToastProvider>
        <MobileAppShell
          tab={tab}
          onTab={setTab}
          selectedAgentKey={selectedAgentKey}
          onSelectAgent={(k) => {
            if (k) window.__selectedHistory.push(k);
            setSelectedAgentKey(k);
          }}
          workbenchAgent={null}
          onOpenWorkbench={() => {}}
          onPairPhone={() => {}}
          onConnectRelay={() => {}}
          banner={null}
          overlays={null}
          fontSize="14px"
        />
      </ToastProvider>
    </Tooltip.Provider>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
window.__t077QsReady = true;
`;
}

describe("H5 quick session resume & 1-tap filter bar real-browser E2E", () => {
  test("390x844 Dark + 320x680 Light: zero clipping/occlusion, 1-tap filtering, quiet auto-collapse, quick open & pin persistence", async (t) => {
    const chrome = findHeadlessChromeBinary();
    if (!chrome) {
      assert.ok(!process.env.CI, "desktop CI must have a browser");
      t.skip("Chromium unavailable");
      return;
    }

    const port = await reserveLoopbackPort();
    const cacheDir = mkdtempSync(path.join(tmpdir(), "t077-h5-qs-vite-"));
    const harnessTsx = buildBrowserHarnessEntry();
    const vite = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir,
      configFile: false,
      logLevel: "silent",
      esbuild: { jsx: "automatic" },
      define: { __POCKET_TARGET__: JSON.stringify("web"), __APP_VERSION__: JSON.stringify("test") },
      resolve: {
        alias: { "@herdr-pocket/protocol": path.resolve(DESKTOP_ROOT, "../../packages/protocol/src/index.ts") },
      },
      server: { host: "127.0.0.1", port, strictPort: true, hmr: false },
      optimizeDeps: { include: ["react-dom/client"] },
      plugins: [
        {
          name: "t077-h5-qs-harness",
          enforce: "pre",
          resolveId(source) {
            if (source === "/__t077_qs_harness__.tsx") return source;
          },
          load(id) {
            if (id === "/__t077_qs_harness__.tsx") return harnessTsx;
          },
          configureServer(devServer) {
            devServer.middlewares.use((req, res, next) => {
              const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
              if (pathname !== "/") return next();
              res.setHeader("content-type", "text/html; charset=utf-8");
              res.end(
                '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /></head><body style="margin:0;padding:0;height:100vh;overflow:hidden;"><div id="root" style="height:100%;display:flex;flex-direction:column;"></div><script type="module" src="/__t077_qs_harness__.tsx"></script></body></html>',
              );
            });
          },
        },
      ],
    });
    await vite.listen();
    t.after(async () => {
      await vite.close();
      rmSync(cacheDir, { recursive: true, force: true });
    });

    const page = await launchRenderer(chrome);
    t.after(async () => {
      await page.close();
    });

    const serverUrl = "https://h5-quick-qa.pocket.example.com";
    const baseUrl = `http://127.0.0.1:${port}/`;

    // --- 1) 390x844 Dark ---
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await page.send("Page.navigate", { url: `${baseUrl}?theme=dark&server=${encodeURIComponent(serverUrl)}` });
    await page.waitFor('!!window.__t077QsReady && !!document.querySelector(\'[data-testid="mobile-quick-session-strip"]\')');

    const darkCheck = (await page.evalJson(`(() => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const pills = [...document.querySelectorAll('[data-testid^="mobile-qs-pill-"]')].map((el) => ({
        id: el.getAttribute("data-testid"),
        origin: el.getAttribute("data-origin"),
      }));
      const strip = document.querySelector('[data-testid="mobile-quick-session-strip"]');
      const filterBar = document.querySelector('[data-testid="mobile-session-filter-bar"]');
      const checkBtns = (root) => {
        const rr = root.getBoundingClientRect();
        return [...root.querySelectorAll("button")].map((btn) => {
          const r = btn.getBoundingClientRect();
          const visLeft = Math.max(r.left, rr.left);
          const visRight = Math.min(r.right, rr.right);
          if (r.width <= 0 || r.height <= 0 || visRight - visLeft < 4) {
            return { ok: true, id: btn.getAttribute("data-testid") };
          }
          const cx = Math.max(1, Math.min(vw - 1, (visLeft + visRight) / 2));
          const cy = Math.max(1, Math.min(vh - 1, r.top + r.height / 2));
          const hit = document.elementFromPoint(cx, cy);
          const occluded = !(hit && (hit === btn || btn.contains(hit)));
          const clipped = r.top < -1 || r.bottom > vh + 1 || rr.left < -1 || rr.right > vw + 1;
          return { ok: !clipped && !occluded, clipped, occluded, id: btn.getAttribute("data-testid") };
        });
      };
      return {
        pills,
        quietFoldBtns: document.querySelectorAll('[data-testid^="mp-quiet-fold-"]').length,
        hasHiddenIdleText: document.body.innerText.includes("历史空闲会话 1"),
        scrollOverflowX: document.documentElement.scrollWidth > vw,
        stripChecks: checkBtns(strip),
        filterChecks: checkBtns(filterBar),
        activeCountText: document.querySelector('[data-testid="mobile-qf-active"]')?.textContent?.trim(),
        allCountText: document.querySelector('[data-testid="mobile-qf-all"]')?.textContent?.trim(),
      };
    })()`)) as {
      pills: Array<{ id: string | null; origin: string | null }>;
      quietFoldBtns: number;
      hasHiddenIdleText: boolean;
      scrollOverflowX: boolean;
      stripChecks: Array<{ ok: boolean; id: string | null }>;
      filterChecks: Array<{ ok: boolean; id: string | null }>;
      activeCountText?: string;
      allCountText?: string;
    };

    assert.equal(darkCheck.scrollOverflowX, false, "No horizontal page overflow at 390x844");
    assert.ok(darkCheck.pills.length >= 4 && darkCheck.pills.length <= 5, `Expected 4..5 pills, got ${darkCheck.pills.length}`);
    assert.equal(darkCheck.pills[0]?.origin, "desktop");
    assert.equal(darkCheck.pills[1]?.origin, "pinned");
    assert.equal(darkCheck.pills.some((p) => p.id?.includes("dormant") || p.id?.includes("shell")), false);
    assert.ok(darkCheck.quietFoldBtns >= 1, "Large >=12 list must default-collapse quiet idle/offline rows");
    assert.equal(darkCheck.hasHiddenIdleText, false, "Collapsed quiet rows must not clutter initial render");
    assert.ok(darkCheck.activeCountText?.includes("仅活跃") && darkCheck.activeCountText.includes("3"), `Unexpected active chip: ${darkCheck.activeCountText}`);
    assert.ok(darkCheck.stripChecks.every((c) => c.ok), `Strip hit-test failed: ${JSON.stringify(darkCheck.stripChecks)}`);
    assert.ok(darkCheck.filterChecks.every((c) => c.ok), `Filter bar hit-test failed: ${JSON.stringify(darkCheck.filterChecks)}`);

    // Expanding collapsed quiet rows in 1 tap reveals the idle items
    await page.evalJson(`document.querySelector('[data-testid="mp-quiet-fold-h1:core"]')?.click()`);
    await page.waitFor(`document.body.innerText.includes("历史空闲会话 1")`);

    // Clicking pin toggles pin WITHOUT navigating into the session
    const pinResult = (await page.evalJson(`(() => {
      const before = window.__selectedHistory.length;
      document.querySelector('[data-testid="mobile-qs-pin-h1/work-2"]')?.click();
      return before;
    })()`)) as number;
    await page.waitFor(`document.querySelector('[data-testid="mobile-qs-pill-h1/work-2"]')?.getAttribute("data-origin") === "pinned"`);
    const afterPinSelected = (await page.evalJson(`window.__selectedHistory.length`)) as number;
    assert.equal(afterPinSelected, pinResult, "Pin toggle must not navigate into session");

    // Clicking [仅活跃] hides idle & done from the session list while keeping blocked + working
    await page.evalJson(`document.querySelector('[data-testid="mobile-qf-active"]')?.click()`);
    await page.waitFor(`document.querySelector('[data-testid="mobile-qf-active"]')?.getAttribute("aria-pressed") === "true"`);
    const activeOnly = (await page.evalJson(`(() => {
      const strip = document.querySelector('[data-testid="mobile-quick-session-strip"]');
      const listText = [...document.querySelectorAll('.mp-scroll .agent-row, .mp-scroll [class*="agent-row"]')]
        .filter((el) => !strip?.contains(el))
        .map((el) => el.textContent || "")
        .join("\\n");
      return {
        hasIdle: listText.includes("历史空闲会话 1"),
        hasDone: listText.includes("完成图标对齐"),
        hasBlocked: listText.includes("审批发布脚本"),
        hasWorking: listText.includes("修复会话检索"),
      };
    })()`)) as { hasIdle: boolean; hasDone: boolean; hasBlocked: boolean; hasWorking: boolean };
    assert.deepEqual(activeOnly, { hasIdle: false, hasDone: false, hasBlocked: true, hasWorking: true });

    // Clicking [全部] then [web] filters to space web, tapping [web] again clears space filter
    await page.evalJson(`document.querySelector('[data-testid="mobile-qf-all"]')?.click()`);
    await page.evalJson(`document.querySelector('[data-testid="mobile-qf-space-web"]')?.click()`);
    await page.waitFor(`document.querySelector('[data-testid="mobile-qf-space-web"]')?.getAttribute("aria-pressed") === "true"`);
    const spaceCheck = (await page.evalJson(`({
      hasWeb: document.body.innerText.includes("重构移动端卡片"),
      hasCoreIdle: document.body.innerText.includes("历史空闲会话 1"),
    })`)) as { hasWeb: boolean; hasCoreIdle: boolean };
    assert.deepEqual(spaceCheck, { hasWeb: true, hasCoreIdle: false });
    await page.evalJson(`document.querySelector('[data-testid="mobile-qf-space-web"]')?.click()`);
    await page.waitFor(`document.querySelector('[data-testid="mobile-qf-space-web"]')?.getAttribute("aria-pressed") === "false"`);

    // Clicking quick pill opens session in 1 tap and persists recent to localStorage
    await page.evalJson(`document.querySelector('[data-testid="mobile-qs-open-h1/done-1"]')?.click()`);
    await page.waitFor(`window.__selectedHistory[window.__selectedHistory.length - 1] === "h1/done-1"`);
    const persisted = (await page.evalJson(`(() => {
      const raw = localStorage.getItem(${JSON.stringify(`herdr-pocket-h5-quick-sessions:v1:${serverUrl}`)});
      return raw ? JSON.parse(raw) : null;
    })()`)) as { recentAgentKeys: string[]; pinnedAgentKeys: string[] } | null;
    assert.equal(persisted?.recentAgentKeys[0], "h1/done-1");
    assert.ok(persisted?.pinnedAgentKeys.includes("h1/work-2"));

    // --- 2) 320x680 Light reload verifies persistence & narrow viewport fit ---
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 320,
      height: 680,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await page.send("Page.navigate", { url: `${baseUrl}?theme=light&seed=0&server=${encodeURIComponent(serverUrl)}` });
    await page.waitFor('!!window.__t077QsReady && !!document.querySelector(\'[data-testid="mobile-quick-session-strip"]\')');

    const narrowLight = (await page.evalJson(`(() => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const stripRect = document.querySelector('[data-testid="mobile-quick-session-strip"]').getBoundingClientRect();
      const filterRect = document.querySelector('[data-testid="mobile-session-filter-bar"]').getBoundingClientRect();
      const openBtn = document.querySelector('[data-testid="mobile-qs-open-h1/desk-focus"]');
      const r = openBtn.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        pinnedWork2: document.querySelector('[data-testid="mobile-qs-pill-h1/work-2"]')?.getAttribute("data-origin"),
        recentDone1: document.querySelector('[data-testid="mobile-qs-pill-h1/done-1"]')?.getAttribute("data-origin"),
        overflowX: document.documentElement.scrollWidth > vw,
        stripInBounds: stripRect.left >= 0 && stripRect.right <= vw + 1 && stripRect.bottom <= vh,
        filterInBounds: filterRect.left >= 0 && filterRect.right <= vw + 1 && filterRect.bottom <= vh,
        firstPillHitOk: Boolean(hit && (hit === openBtn || openBtn.contains(hit))),
      };
    })()`)) as {
      pinnedWork2: string | null;
      recentDone1: string | null;
      overflowX: boolean;
      stripInBounds: boolean;
      filterInBounds: boolean;
      firstPillHitOk: boolean;
    };

    assert.equal(narrowLight.pinnedWork2, "pinned", "Reloaded persisted pin for work-2");
    assert.equal(narrowLight.recentDone1, "recent", "Reloaded persisted recent for done-1");
    assert.equal(narrowLight.overflowX, false, "Zero horizontal overflow at 320x680");
    assert.equal(narrowLight.stripInBounds, true, "Quick strip fits within 320x680");
    assert.equal(narrowLight.filterInBounds, true, "Filter bar fits within 320x680");
    assert.equal(narrowLight.firstPillHitOk, true, "First quick pill unobstructed at 320x680");

    assert.deepEqual(page.pageErrors, [], `Unexpected page errors: ${page.pageErrors.join("; ")}`);
    assert.deepEqual(page.consoleErrors, [], `Unexpected console errors: ${page.consoleErrors.join("; ")}`);
  });
});
