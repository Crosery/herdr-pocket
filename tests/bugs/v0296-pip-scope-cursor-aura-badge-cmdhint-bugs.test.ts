/**
 * Permanent deterministic regression & chaos suite for v0.2.96.
 *
 * Covers:
 *   B-296-01: Per-instance Floating AI Browser PiP scoping (HC_TERMINAL_ID / HERDR_POCKET_TERMINAL
 *             canonicalization in hostd CLI + PortalManager + Desktop active-tab/split scoping + 5,000-step fuzz)
 *   B-296-02: Non-occluding docked PiP layout (.aib-pip.is-docked) & ownership-specific dynamic edge aura
 *             across all 4 ownership states + reduced-motion detachment + zero raw blue Hub tokens
 *   B-296-03: Unified 3-surface Virtual AI Cursor + motion trajectory + spotlight parity across
 *             Floating PiP, AI Browser Tab Pane, and Browser Spaces Hub + hostd complete cursor emit/clear
 *             + 2,000-trial coordinate & cover-fit adversarial fuzz
 *   B-296-04: Zero ghost `浏览器 (1)` top-right badge after AI self-destruct (`finish` / `tabs close` last page),
 *             synchronous Hub cache eviction SSOT, closed-portal tombstones blocking frame resurrection & ACK storms,
 *             and 20-cycle rapid open-act-destroy stress test
 *   B-296-05: Dual-side browser logs (`browser.bridge.act`/`run`, `browser.space.lifecycle`, macOS `/tmp/herdr-pocket-hostd.log`),
 *             secret redaction vs `[cookie:native]`/`[cookie:cef]` preservation, and hostd `H3` model hotpath (<3ms)
 *   B-296-06: Command-hold (`⌘`) shortcut badge zero-occlusion & zero-clipping structural invariants
 *
 * Paired ledger: `tests/bugs/v0296-pip-scope-cursor-aura-badge-cmdhint-bugs.md`
 *
 * Run standalone from repository root:
 *   node --test tests/bugs/v0296-pip-scope-cursor-aura-badge-cmdhint-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { performance } from "node:perf_hooks";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { BrowserCursorOverlay, BrowserSpaceOwnership, BrowserSpaceSummary, PortalItem } from "@herdr-pocket/protocol";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const DESKTOP_PKG_URL = new URL("../../apps/desktop/package.json", import.meta.url);
const PROTOCOL_ENTRY_URL = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;
const THIS_FILE_URL = import.meta.url;

const desktopRequire = createRequire(DESKTOP_PKG_URL);
const ts = desktopRequire("typescript") as typeof import("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return nextResolve(PROTOCOL_ENTRY_URL, context);
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL
    ) {
      const base = new URL(specifier, context.parentURL);
      for (const suffix of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
        const candidate = new URL(base.href + suffix);
        if (existsSync(fileURLToPath(candidate))) {
          return nextResolve(candidate.href, context);
        }
      }
    }
    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND") {
        return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL.href });
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (
      (url.endsWith(".tsx") || url.endsWith(".ts")) &&
      !url.includes("/node_modules/") &&
      url !== THIS_FILE_URL
    ) {
      const filePath = fileURLToPath(url);
      const sourceText = readFileSync(filePath, "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const {
  matchesFloatingAgentScope,
  selectFloatingAiBrowserItems,
} = await import("../../apps/desktop/src/lib/aiBrowserPip.ts");
const {
  computeCoverFrameRect,
  computePortalFrameRect,
} = await import("../../apps/desktop/src/lib/portalStageCoords.ts");
const {
  AI_CURSOR_STALE_MS,
  classifyCursorOp,
  isAiCursorOverlayVisible,
  projectCursorToStage,
} = await import("../../apps/desktop/src/components/AiBrowserCursorOverlay.tsx");
const {
  evictBrowserHubSpace,
  evictBrowserHubSpaceFromMap,
  findStaleActiveHubHosts,
} = await import("../../apps/desktop/src/lib/browserHubEvict.ts");
const {
  countBrowserTopbarSummary,
} = await import("../../apps/desktop/src/lib/browserTabBadges.ts");
const {
  clearBrowserDiagEvents,
  getRecentBrowserDiagEvents,
  trackBrowserCookieSyncDiff,
  trackBrowserFrameCadence,
} = await import("../../apps/desktop/src/lib/browserDiagTelemetry.ts");
const {
  ingestPortalStreamEvent,
  isPortalMarkedClosed,
  portalStore,
  registerPortalClosedListener,
  resetPortalClientStateForTest,
} = await import("../../apps/desktop/src/lib/portalClient.ts");
const { createStore } = await import("../../apps/desktop/src/lib/store.ts");
const { resolveLocalLogPaths } = await import("../../apps/hostd/src/dualLogs.ts");
const { findCatalogMatch } = await import("../../apps/hostd/src/models.ts");

function readRepoFile(relPath: string): string {
  return readFileSync(fileURLToPath(new URL(`../../${relPath}`, import.meta.url)), "utf8");
}

function makePortal(overrides: Partial<PortalItem> = {}): PortalItem {
  return {
    id: "ptl-aib-ai-1",
    hostId: "host-mac",
    agentKey: "host-mac/hc:t1hm",
    kind: "browser",
    title: "AI 调研",
    url: "https://example.com/research",
    canInteract: true,
    aiBrowserSpaceId: "ai-1",
    aiBrowserOwnership: "agentWorking",
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

describe("B-296-01: Per-instance Floating AI Browser PiP scoping & HC_TERMINAL_ID attribution", () => {
  test("hostd CLI resolves HC_TERMINAL_ID / HERDR_POCKET_TERMINAL and canonicalizes bare IDs; PortalManager matches live terminals", () => {
    const cliSrc = readRepoFile("apps/hostd/src/cli.ts");
    const portalSrc = readRepoFile("apps/hostd/src/portal/index.ts");
    const pipCompSrc = readRepoFile("apps/desktop/src/components/AiBrowserFloatingPiP.tsx");

    assert.match(cliSrc, /HC_TERMINAL_ID/);
    assert.match(cliSrc, /HERDR_POCKET_TERMINAL/);
    assert.match(cliSrc, /\$\{.*deviceId\}\/hc:/);
    assert.match(portalSrc, /getAgents|getTerminals/);
    assert.match(pipCompSrc, /activeAgentKeys/);
    assert.match(pipCompSrc, /c\.kind === "file" \|\| c\.kind === "diff" \|\| c\.kind === "portal"/);
  });

  test("5,000-step multi-host / multi-agent tab & split switching chaos never leaks cross-agent agentWorking PiP", () => {
    const rng = makeRng(0x20260296);
    const hosts = ["host-a", "host-b", "host-c"];
    const tids = ["t1", "t2", "t1hm", "t99"];

    const portals: PortalItem[] = [];
    for (let h = 0; h < hosts.length; h++) {
      for (let t = 0; t < tids.length; t++) {
        const hostId = hosts[h]!;
        const tid = tids[t]!;
        const variants = [`${hostId}/hc:${tid}`, `${hostId}/${tid}`, tid, `hc:${tid}`];
        portals.push(
          makePortal({
            id: `ptl-aib-${hostId}-${tid}`,
            hostId,
            agentKey: variants[(h + t) % variants.length],
            aiBrowserSpaceId: `sp-${hostId}-${tid}`,
            aiBrowserOwnership: "agentWorking",
            updatedAt: 10_000 + h * 100 + t,
          }),
        );
      }
    }
    const cliPortal = makePortal({
      id: "ptl-aib-cli",
      hostId: "host-a",
      agentKey: undefined,
      aiBrowserSpaceId: "sp-cli",
      aiBrowserOwnership: "agentWorking",
      updatedAt: 9_000,
    });
    const handoffPortal = makePortal({
      id: "ptl-aib-handoff",
      hostId: "host-c",
      agentKey: "host-c/hc:t99",
      aiBrowserSpaceId: "sp-handoff",
      aiBrowserOwnership: "agentHandoff",
      updatedAt: 9_500,
    });
    const allPortals = [...portals, cliPortal, handoffPortal];

    for (let step = 0; step < 5_000; step++) {
      const h1 = hosts[Math.floor(rng() * hosts.length)]!;
      const t1 = tids[Math.floor(rng() * tids.length)]!;
      const key1 = `${h1}/hc:${t1}`;
      const isSplit = rng() > 0.55;
      const h2 = hosts[Math.floor(rng() * hosts.length)]!;
      const t2 = tids[Math.floor(rng() * tids.length)]!;
      const key2 = `${h2}/hc:${t2}`;

      const activeSet = new Set<string>(isSplit ? [key1, key2] : [key1]);
      const leaves = isSplit
        ? [
            { id: "l1", content: { kind: "agent", agentKey: key1 } },
            { id: "l2", content: { kind: "file", agentKey: key2 } },
          ]
        : [{ id: "l1", content: { kind: "agent", agentKey: key1 } }];

      const res = selectFloatingAiBrowserItems({
        portalItems: allPortals as unknown as Array<Record<string, unknown>>,
        activeTab: { id: `tab-${step}`, kind: "agent", agentKey: key1 },
        visibleLeaves: leaves,
        activeAgentKeys: activeSet,
      });

      // Urgent handoff and unattributed CLI must ALWAYS surface
      assert.equal(res.items[0]?.id, "ptl-aib-handoff", "agentHandoff must sort first");
      assert.ok(
        res.items.some((it) => it.id === "ptl-aib-cli"),
        "unattributed CLI portal must remain visible",
      );

      // Every attributed agentWorking portal returned MUST match activeSet on the exact same host
      for (const it of res.items) {
        if (it.aiBrowserOwnership === "agentWorking" && typeof it.agentKey === "string") {
          assert.equal(
            matchesFloatingAgentScope(String(it.hostId), it.agentKey, activeSet),
            true,
            `step ${step}: leaked cross-agent working PiP ${it.id} (${it.hostId}/${it.agentKey}) into active=[${[...activeSet].join(",")}]`,
          );
        }
      }

      // Cross-host same bare ID collision check: host-b/t1 must NEVER appear when only host-a/hc:t1 is active
      if (!isSplit && h1 === "host-a" && t1 === "t1") {
        assert.equal(
          res.items.some((it) => it.id === "ptl-aib-host-b-t1"),
          false,
          "cross-host bare terminal ID must never collide",
        );
      }
    }
  });
});

describe("B-296-02: Non-occluding docked PiP layout & state-specific dynamic edge aura", () => {
  test("PiP CSS provides docked flex-sibling layout, 4 distinct ownership visuals, and reduced-motion pause", () => {
    const pipCss = readRepoFile("apps/desktop/src/styles/ai-browser-pip.css");
    const aibCss = readRepoFile("apps/desktop/src/styles/ai-browser.css");
    const hubCss = readRepoFile("apps/desktop/src/styles/browser-hub.css");
    const hubTsx = readRepoFile("apps/desktop/src/components/BrowserSpacesHub.tsx");

    // Non-occluding docked flex-sibling & narrow below-head fallback
    assert.match(pipCss, /\.aib-pip\.is-docked\s*\{[\s\S]*?position:\s*relative;/);
    assert.match(pipCss, /\.aib-pip\.is-docked\s*\{[\s\S]*?flex:\s*0\s+0\s+auto;/);
    assert.match(pipCss, /\.aib-pip\.is-below-head\s*\{[\s\S]*?top:\s*38px;/);

    // Ownership-specific visual tokens across PiP and TabPane
    assert.match(pipCss, /\.aib-pip\.is-working::before[\s\S]*?conic-gradient/);
    assert.match(aibCss, /\.aib-stage-aura::before[\s\S]*?conic-gradient/);
    for (const css of [pipCss, aibCss]) {
      assert.match(css, /\.is-handoff[\s\S]*?var\(--warn-text\)/);
      assert.match(css, /\.is-user[\s\S]*?var\(--mint-text\)/);
      assert.match(css, /@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)/);
    }

    // Protected Hub zero raw blue literals invariant
    assert.doesNotMatch(hubCss, /#(?:2563eb|3b82f6|60a5fa|1d4ed8|0284c7|0ea5e9)/i);
    assert.doesNotMatch(hubTsx, /#(?:2563eb|3b82f6|60a5fa|1d4ed8|0284c7|0ea5e9)/i);
  });
});

describe("B-296-03: Unified 3-surface Virtual AI Cursor + motion trail + spotlight & hostd emit/clear", () => {
  test("AiBrowserCursorOverlay is wired into all 3 surfaces and strictly enforces agentWorking-only visibility", () => {
    const pipTsx = readRepoFile("apps/desktop/src/components/AiBrowserFloatingPiP.tsx");
    const tabTsx = readRepoFile("apps/desktop/src/components/AiBrowserTabPane.tsx");
    const hubTsx = readRepoFile("apps/desktop/src/components/BrowserSpacesHub.tsx");
    const stageTsx = readRepoFile("apps/desktop/src/components/PortalRemoteStage.tsx");
    const engineTs = readRepoFile("apps/hostd/src/aiBrowserEngine.ts");
    const portalTs = readRepoFile("apps/hostd/src/portal/index.ts");
    const protoTs = readRepoFile("packages/protocol/src/index.ts");

    assert.match(protoTs, /fromX\?:\s*number;[\s\S]*?fromY\?:\s*number;/);
    assert.match(pipTsx, /<AiBrowserCursorOverlay[\s\S]*?surface="pip"/);
    assert.match(tabTsx, /<AiBrowserCursorOverlay[\s\S]*?surface="full"/);
    assert.match(hubTsx, /<AiBrowserCursorOverlay[\s\S]*?surface="hub"/);
    assert.match(stageTsx, /renderStageOverlay/);
    assert.match(stageTsx, /targetFps/);
    assert.match(engineTs, /recordCursorOverlay\([\s\S]*?op:\s*"drag"/);
    assert.match(engineTs, /recordCursorOverlay\([\s\S]*?op:\s*"select"/);
    assert.match(engineTs, /recordCursorOverlay\([\s\S]*?op:\s*"upload"/);
    assert.match(engineTs, /clearSpaceCursorOverlay|setCursorOverlay\(null\)/);
    assert.match(portalTs, /fromX/);

    const now = 50_000;
    const fresh: BrowserCursorOverlay = {
      x: 400,
      y: 260,
      fromX: 120,
      fromY: 100,
      viewportW: 1280,
      viewportH: 800,
      box: { x: 340, y: 230, width: 120, height: 48 },
      label: "点击 提交",
      op: "click",
      at: now - 400,
    };

    assert.equal(isAiCursorOverlayVisible({ cursor: fresh, ownership: "agentWorking", nowMs: now }), true);
    const forbiddenOwnerships: Array<BrowserSpaceOwnership | undefined> = ["agentHandoff", "user", undefined];
    for (const ownership of forbiddenOwnerships) {
      assert.equal(
        isAiCursorOverlayVisible({ cursor: fresh, ownership, nowMs: now }),
        false,
        `cursor MUST be hidden in ownership=${String(ownership)}`,
      );
    }
    assert.equal(isAiCursorOverlayVisible({ cursor: fresh, ownership: "agentWorking", hidden: true, nowMs: now }), false);
    assert.equal(
      isAiCursorOverlayVisible({
        cursor: { ...fresh, at: now - AI_CURSOR_STALE_MS - 1 },
        ownership: "agentWorking",
        nowMs: now,
      }),
      false,
    );
    assert.equal(
      isAiCursorOverlayVisible({
        cursor: { ...fresh, x: Number.NaN },
        ownership: "agentWorking",
        nowMs: now,
      }),
      false,
    );

    assert.equal(classifyCursorOp("dblclick"), "dblclick");
    assert.equal(classifyCursorOp("select"), "click");
    assert.equal(classifyCursorOp("upload"), "click");
    assert.equal(classifyCursorOp("insertText"), "type");
    assert.equal(classifyCursorOp("press"), "type");
    assert.equal(classifyCursorOp("focus"), "type");
    assert.equal(classifyCursorOp("wheel"), "scroll");
    assert.equal(classifyCursorOp("drag_and_drop"), "drag");
  });

  test("2,000-trial adversarial fuzz on computeCoverFrameRect & projectCursorToStage across all 3 surfaces produces zero NaN/Infinity", () => {
    const rng = makeRng(0xc0ffee96);
    const surfaces = ["full", "pip", "hub"] as const;
    const ops = ["click", "dblclick", "fill", "type", "scroll", "drag", "hover", "press", "select", "upload", "", "weird_op"];

    for (let i = 0; i < 2_000; i++) {
      const stageW = i % 25 === 0 ? 0 : 80 + rng() * 1600;
      const stageH = i % 29 === 0 ? 0 : 60 + rng() * 1000;
      const frameW = i % 31 === 0 ? 0 : 320 + rng() * 2000;
      const frameH = i % 37 === 0 ? 0 : 200 + rng() * 1400;

      const cover = computeCoverFrameRect(stageW, stageH, frameW, frameH);
      const contain = computePortalFrameRect(stageW, stageH, frameW, frameH);
      for (const rect of [cover, contain]) {
        assert.ok(Number.isFinite(rect.left) && Number.isFinite(rect.top));
        assert.ok(Number.isFinite(rect.width) && Number.isFinite(rect.height));
        assert.ok(Number.isFinite(rect.scaleX) && Number.isFinite(rect.scaleY));
        assert.ok(rect.width >= 0 && rect.height >= 0);
      }
      if (stageW > 0 && stageH > 0 && frameW > 0 && frameH > 0) {
        // Cover rect must always fill or exceed both stage dimensions
        assert.ok(cover.width >= stageW - 0.01 && cover.height >= stageH - 0.01);
        // Contain rect must always stay within both stage dimensions
        assert.ok(contain.width <= stageW + 0.01 && contain.height <= stageH + 0.01);
      }

      const surface = surfaces[i % surfaces.length]!;
      const rect = surface === "hub" ? cover : contain;
      const cursor: BrowserCursorOverlay = {
        x: i % 41 === 0 ? -9999 : rng() * 2000,
        y: i % 43 === 0 ? 99999 : rng() * 1400,
        fromX: i % 3 === 0 ? rng() * 1280 : undefined,
        fromY: i % 3 === 0 ? rng() * 800 : undefined,
        viewportW: i % 47 === 0 ? 0 : 1280,
        viewportH: i % 53 === 0 ? -1 : 800,
        box:
          i % 2 === 0
            ? { x: rng() * 1200, y: rng() * 750, width: rng() * 300, height: rng() * 120 }
            : undefined,
        label: i % 5 === 0 ? "恶意\n换行\t控制字符".repeat(8) : "点击 目标",
        op: ops[i % ops.length],
        at: 100_000 + i,
      };
      const proj = projectCursorToStage(cursor, rect, surface);
      if (rect.width <= 0 || rect.height <= 0) {
        assert.equal(proj, null);
      } else {
        assert.ok(proj !== null);
        assert.ok(proj.nx >= 0 && proj.nx <= 1 && proj.ny >= 0 && proj.ny <= 1);
        assert.ok(Number.isFinite(proj.x) && Number.isFinite(proj.y));
        assert.ok(!/[\r\n\t]/.test(proj.label));
        if (surface === "hub") {
          assert.equal(proj.label, "", "hub preview cards must suppress floating label pills");
        }
        if (proj.from) {
          assert.ok(proj.from.nx >= 0 && proj.from.nx <= 1 && proj.from.ny >= 0 && proj.from.ny <= 1);
        }
        if (proj.box) {
          assert.ok(Number.isFinite(proj.box.left) && Number.isFinite(proj.box.top));
          assert.ok(proj.box.width > 0 && proj.box.height > 0);
        }
      }
    }
  });
});

describe("B-296-04: Zero ghost `浏览器 (1)` badge after AI self-destruct & 20-cycle open-act-destroy storm", () => {
  test("hostd tabs({ tabAction: 'close' }) tears down 0-page spaces; Hub SSOT eviction delegates cleanly", () => {
    const engineTs = readRepoFile("apps/hostd/src/aiBrowserEngine.ts");
    const hubTsx = readRepoFile("apps/desktop/src/components/BrowserSpacesHub.tsx");

    assert.match(engineTs, /teardownSpace\(sp,\s*"last_tab_closed"\)/);
    assert.match(hubTsx, /evictBrowserHubSpaceFromStore/);
  });

  test("20x rapid open -> act -> finish({ keep: [] }) storm synchronously drops topbar badge 1 -> 0 with zero frame resurrection", () => {
    resetPortalClientStateForTest();
    const hubStore = createStore<{ spacesByHost: Record<string, BrowserSpaceSummary[]>; updatedAt: number }>({
      spacesByHost: {},
      updatedAt: 0,
    });
    const unsub = registerPortalClosedListener((closedItem) => {
      if (closedItem.aiBrowserSpaceId) {
        evictBrowserHubSpace(hubStore, closedItem.hostId, closedItem.aiBrowserSpaceId, {
          portalId: closedItem.id,
          reason: "portal_closed",
        });
      }
    });

    try {
      for (let cycle = 0; cycle < 20; cycle++) {
        const spaceId = `ai-storm-${cycle}`;
        const portalId = `ptl-aib-${spaceId}`;
        const hostId = "host-mac";
        const item = makePortal({
          id: portalId,
          hostId,
          aiBrowserSpaceId: spaceId,
          aiBrowserOwnership: "agentWorking",
          updatedAt: 10_000 + cycle * 10,
        });

        // 1. Open AI space in both portalStore and browserHubCacheStore
        ingestPortalStreamEvent({ kind: "portal_event", action: "opened", item }, hostId);
        hubStore.set((prev) => ({
          spacesByHost: {
            ...prev.spacesByHost,
            [hostId]: [
              {
                id: spaceId,
                name: `Storm ${cycle}`,
                profileId: "default",
                ephemeral: true,
                ownership: "agentWorking",
                pages: [],
                activePage: "p1",
                revision: 1,
                createdAt: 10_000,
                updatedAt: 10_000 + cycle * 10,
              } as unknown as BrowserSpaceSummary,
            ],
          },
          updatedAt: Date.now(),
        }));

        const openSummary = countBrowserTopbarSummary(
          Object.values(portalStore.get().itemsById) as unknown as Array<Record<string, unknown>>,
          hubStore.get().spacesByHost as unknown as Record<string, Array<Record<string, unknown>>>,
          [],
          null,
          { polledHostIds: new Set([hostId]), onlineHostIds: new Set([hostId]) },
        );
        assert.equal(openSummary.totalSpaces, 1, `cycle ${cycle}: open badge count must be 1`);
        assert.equal(openSummary.running, 1, `cycle ${cycle}: open running count must be 1`);

        // 2. AI self-destructs via finish({ keep: [] }) -> portal_event(closed)
        ingestPortalStreamEvent({ kind: "portal_event", action: "closed", item }, hostId);
        assert.equal(isPortalMarkedClosed(hostId, portalId), true);
        assert.equal(portalStore.get().itemsById[portalId], undefined);
        assert.equal(hubStore.get().spacesByHost[hostId]?.length ?? 0, 0, "Hub cache must be synchronously evicted");

        // 3. Late in-flight portal_frame arrives after close -> MUST NOT resurrect portal!
        ingestPortalStreamEvent(
          {
            kind: "portal_frame",
            portalId,
            seq: 999 + cycle,
            mime: "image/jpeg",
            data: "AAAA",
            width: 640,
            height: 400,
            at: Date.now(),
          },
          hostId,
        );
        assert.equal(portalStore.get().itemsById[portalId], undefined);
        assert.equal(portalStore.get().framesById[portalId], undefined);

        // 4. Topbar badge drops immediately to 0 (NO lingering ghost `1`)
        const closedSummary = countBrowserTopbarSummary(
          Object.values(portalStore.get().itemsById) as unknown as Array<Record<string, unknown>>,
          hubStore.get().spacesByHost as unknown as Record<string, Array<Record<string, unknown>>>,
          [],
          null,
          { polledHostIds: new Set([hostId]), onlineHostIds: new Set([hostId]) },
        );
        assert.equal(closedSummary.totalSpaces, 0, `cycle ${cycle}: ghost badge must be 0 after finish`);
        assert.equal(closedSummary.running, 0, `cycle ${cycle}: running count must be 0 after finish`);

        const staleHosts = findStaleActiveHubHosts(
          hubStore.get().spacesByHost,
          new Set(),
          new Set([hostId]),
        );
        assert.deepEqual(staleHosts, []);
      }

      // Direct pure helper check
      const evictNoop = evictBrowserHubSpaceFromMap({}, "host-mac", "nonexistent");
      assert.equal(evictNoop.existed, false);
    } finally {
      unsub();
      resetPortalClientStateForTest();
    }
  });
});

describe("B-296-05: Dual-side browser logs, secret redaction & hostd H3 zero-alloc hotpath", () => {
  test("dualLogs includes /tmp/herdr-pocket-hostd.log on darwin; browserPlugin & engine wire structured logs", () => {
    const darwinPaths = resolveLocalLogPaths({ platform: "darwin", homeDir: "/Users/example" });
    assert.ok(
      darwinPaths.hostdPaths.includes("/tmp/herdr-pocket-hostd.log"),
      "macOS hostd log discovery must include /tmp/herdr-pocket-hostd.log",
    );

    const pluginSrc = readRepoFile("apps/hostd/src/browserPlugin.ts");
    const engineSrc = readRepoFile("apps/hostd/src/aiBrowserEngine.ts");
    const cliSrc = readRepoFile("apps/hostd/src/cli.ts");
    assert.match(pluginSrc, /browser\.bridge\.act/);
    assert.match(pluginSrc, /browser\.bridge\.run/);
    assert.match(engineSrc, /browser\.space\.lifecycle/);
    assert.match(engineSrc, /browser\.ownership\.transition/);
    assert.match(cliSrc, /setBrowserPluginLogger/);
  });

  test("browserDiagTelemetry preserves [cookie:native]/[cookie:cef] tags while redacting real secrets and honoring targetFps", () => {
    clearBrowserDiagEvents();
    trackBrowserCookieSyncDiff({
      target: "native",
      status: "ok Cookie: session=super-secret-value Authorization: Bearer sk-live-999999999999",
      changed: 2,
      unchanged: 1,
      chunks: 1,
      durationMs: 18,
    });
    trackBrowserFrameCadence({
      engine: "ai-pip",
      fpsAvg: 12,
      frameP95Ms: 78,
      frameMaxMs: 92,
      displayHz: 60,
      droppedFrames: 0,
      sampleCount: 30,
      targetFps: 15,
    });

    const events = getRecentBrowserDiagEvents(10);
    const cookieEv = events.find((e) => e.kind === "cookie.diff");
    assert.ok(cookieEv, "cookie.diff event must be recorded");
    assert.match(cookieEv.summary, /\[cookie:native\]/);
    assert.doesNotMatch(JSON.stringify(cookieEv), /super-secret-value|sk-live-999999999999/);

    const cadenceEv = events.find((e) => e.kind === "frame.cadence");
    assert.ok(cadenceEv, "frame.cadence event must be recorded");
    assert.equal(cadenceEv.level, "info", "12fps on 15fps targetFps PiP must not spam warn");
  });

  test("hostd models.ts H3 hotpath performs 150 catalog lookups over 500 models in < 3ms", () => {
    const catalog = Array.from({ length: 500 }, (_, i) => ({
      id: `provider-${i % 7}/model-${i}-preview`,
      label: `Model ${i}`,
      vendor: `provider-${i % 7}`,
      speed: i % 3 === 0 ? "fast" : "normal",
    }));
    const t0 = performance.now();
    let matched = 0;
    for (let i = 0; i < 150; i++) {
      const m = findCatalogMatch(`model-${(i * 3) % 500}-preview`, catalog as never);
      if (m) matched += 1;
    }
    const elapsedMs = performance.now() - t0;
    assert.ok(matched >= 100, `expected >=100 matches, got ${matched}`);
    assert.ok(elapsedMs < 3.0, `H3 model catalog hotpath took ${elapsedMs.toFixed(2)}ms (budget < 3ms)`);
  });
});

describe("B-296-06: Command-hold (⌘) shortcut badge zero-occlusion & zero-clipping invariants", () => {
  test("useModifierHoldHints, ShellSidebar, ShellWork, and shell.css enforce in-place single-rail badges and z-index above PiP", () => {
    const hookSrc = readRepoFile("apps/desktop/src/shell/useModifierHoldHints.ts");
    const sidebarSrc = readRepoFile("apps/desktop/src/shell/ShellSidebar.tsx");
    const workSrc = readRepoFile("apps/desktop/src/shell/ShellWork.tsx");
    const shellCss = readRepoFile("apps/desktop/src/styles/shell.css");

    assert.match(hookSrc, /data-wide-mod/);
    assert.match(sidebarSrc, /corner="center"/);
    assert.match(workSrc, /corner="center"/);
    assert.match(shellCss, /\.composer-model-btn\.has-hint[\s\S]*?overflow:\s*visible/);
    assert.match(shellCss, /:root\[data-shortcut-hints\]\s+\.v3-tabs[\s\S]*?z-index:\s*4[6-9]/);
    assert.match(shellCss, /:root\[data-shortcut-hints\]\s+\.v3-brand[\s\S]*?z-index:\s*4[7-9]/);
  });
});
