/**
 * Permanent real-Chrome + protocol regression test for TICK-B6-4:
 * 1. Real Vite + Headless Chrome rendering of `<StatusQuotaStrip />` across Light & Dark themes:
 *    - `AGY 5h 75% · 周 8%` renders `5h 75%` in healthy neutral `--ink` (transparent segment bg,
 *      neutral micro-ring, neutral outer chip surface) and ONLY `周 8%` in crimson `--blush-text`
 *      with alert tint.
 *    - `AGY 5h 75% · 周 35%` renders `5h 75%` in healthy `--ink` and ONLY `周 35%` in `--warn-text`.
 *    - Single-window / all-bad chips (`Codex 周 7%`, `AGY 5h 8% · 周 5%`) still show alert tone cleanly.
 *    - Zero clipping, zero overlap between `5h` and `周` segments, `elementFromPoint` hit-test pass,
 *      click opens `quota-overview-popover` cleanly with zero console / page errors.
 * 2. Protocol `selectStatusChipWindows` invariant:
 *    - Exhausted third-party / 3P / secondary Claude/GPT 5h buckets (with or without explicit `focusTier`)
 *      NEVER silently poison a distinct healthy Gemini 5h bucket (order-independent / shuffle-invariant).
 *    - Genuine Gemini 5h exhaustion (`0%`) still reports `exhausted: true` (0 false negatives).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import {
  aggregateMultiHostQuotas,
  groupHostQuotasForStatusBar,
  isPrimaryQuotaBar,
  selectStatusChipWindows,
  type AgentQuotaBar,
  type HostQuotaGroupBar,
  type HostQuotaProviderGroup,
} from "@herdr-pocket/protocol";
import {
  findHeadlessChromeBinary,
  HeadlessCdpSession,
  reserveLoopbackPort,
} from "./_headlessBrowserHelper.mjs";

const DESKTOP_ROOT = path.resolve(import.meta.dirname, "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "../..");
const BASE_NOW_MS = Date.UTC(2026, 11, 22, 11, 24, 11);
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WINDOW_5H_MIN = 300;
const WINDOW_7D_MIN = 10_080;

function makeGroupBar(overrides: Partial<HostQuotaGroupBar>): HostQuotaGroupBar {
  const remainPct = overrides.remainPct ?? 75;
  return {
    label: "5h · Gemini",
    windowShort: "5h",
    remainPct,
    usedPct: 100 - remainPct,
    remainText: `${remainPct}%`,
    resetText: "3h",
    windowMinutes: WINDOW_5H_MIN,
    pace: null,
    alertSeverity: remainPct <= 0 ? "exhausted" : remainPct < 10 ? "critical" : remainPct < 20 ? "warn" : null,
    ...overrides,
  };
}

describe("TICK-B6-4: selectStatusChipWindows third-party 5h non-poisoning guard", () => {
  test("exhausted third-party / 3P / Claude/GPT 5h bucket NEVER poisons distinct healthy Gemini 5h bucket in any order", () => {
    const gemini5h = makeGroupBar({
      label: "5h · Gemini",
      remainPct: 75,
      windowMinutes: WINDOW_5H_MIN,
      focusTier: "primary",
      originProvider: "antigravity",
    });
    const gemini7d = makeGroupBar({
      label: "7d · Gemini",
      windowShort: "周",
      remainPct: 8,
      windowMinutes: WINDOW_7D_MIN,
      focusTier: "primary",
      originProvider: "antigravity",
      alertSeverity: "critical",
    });

    const poisonedVariants: HostQuotaGroupBar[] = [
      makeGroupBar({
        label: "5h · Claude/GPT",
        remainPct: 0,
        focusTier: "secondary",
        originProvider: "antigravity",
      }),
      makeGroupBar({
        label: "5h · Third-Party",
        remainPct: 0,
      }),
      makeGroupBar({
        label: "5h · 3P",
        remainPct: 0,
      }),
      makeGroupBar({
        label: "5h · Claude/GPT",
        remainPct: 0,
      }),
      makeGroupBar({
        label: "5h · Claude",
        remainPct: 0,
      }),
    ];

    for (const bad3p of poisonedVariants) {
      const orders: HostQuotaGroupBar[][] = [
        [bad3p, gemini5h, gemini7d],
        [gemini5h, bad3p, gemini7d],
        [gemini7d, bad3p, gemini5h],
      ];
      for (const bars of orders) {
        const group: HostQuotaProviderGroup = {
          id: "agy",
          providerKey: "google",
          brandProvider: "google",
          shortLabel: "AGY",
          title: "Antigravity",
          source: "agy",
          minRemainPct: 0,
          maxUsedPct: 100,
          tone: "bad",
          alertSeverity: "critical",
          primaryResetText: "3h",
          bars,
        };
        const wins = selectStatusChipWindows(group);
        assert.equal(wins.length, 2, `expected 2 windows for ${bad3p.label}`);
        assert.equal(wins[0]!.kind, "5h");
        assert.equal(wins[0]!.remainPct, 75, `3P bar (${bad3p.label}) must never poison healthy Gemini 5h`);
        assert.equal(wins[0]!.tone, "ok");
        assert.equal(wins[0]!.exhausted, false);
        assert.equal(wins[1]!.kind, "week");
        assert.equal(wins[1]!.remainPct, 8);
        assert.equal(wins[1]!.tone, "bad");
        assert.equal(wins[1]!.exhausted, false);
      }
    }

    // Legacy untagged groupHostQuotasForStatusBar + aggregateMultiHostQuotas with exhausted 5h Third-Party
    const rawBars: AgentQuotaBar[] = [
      {
        provider: "google",
        source: "agy",
        account: "al***@example.com",
        label: "5h · Gemini",
        usedPct: 25,
        windowMinutes: WINDOW_5H_MIN,
        resetAt: BASE_NOW_MS + 3 * HOUR_MS,
      },
      {
        provider: "google",
        source: "agy",
        account: "al***@example.com",
        label: "5h · Third-Party",
        usedPct: 100,
        windowMinutes: WINDOW_5H_MIN,
        resetAt: BASE_NOW_MS + 3 * HOUR_MS,
      },
      {
        provider: "google",
        source: "agy",
        account: "al***@example.com",
        label: "7d · Gemini",
        usedPct: 92,
        windowMinutes: WINDOW_7D_MIN,
        resetAt: BASE_NOW_MS + 4 * DAY_MS,
      },
    ];
    const singleGroup = groupHostQuotasForStatusBar(rawBars, { nowMs: BASE_NOW_MS })[0]!;
    const singleWins = selectStatusChipWindows(singleGroup);
    assert.equal(singleWins[0]!.remainPct, 75);
    assert.equal(singleWins[0]!.tone, "ok");
    assert.equal(singleWins[1]!.remainPct, 8);
    assert.equal(singleWins[1]!.tone, "bad");

    const multiAgg = aggregateMultiHostQuotas(
      [{ hostId: "h1", hostName: "Workstation", quotas: rawBars, updatedAt: BASE_NOW_MS }],
      { nowMs: BASE_NOW_MS },
    );
    const agyMulti = multiAgg.groups.find((g) => g.id === "agy");
    assert.ok(agyMulti);
    const multiWins = selectStatusChipWindows(agyMulti);
    assert.equal(multiWins[0]!.remainPct, 75);
    assert.equal(multiWins[0]!.tone, "ok");
    assert.equal(multiWins[1]!.remainPct, 8);
    assert.equal(multiWins[1]!.tone, "bad");
  });

  test("genuine primary Gemini 5h exhaustion (0%) still reports exhausted=true with 0 false negatives", () => {
    const group: HostQuotaProviderGroup = {
      id: "agy",
      providerKey: "google",
      brandProvider: "google",
      shortLabel: "AGY",
      title: "Antigravity",
      source: "agy",
      minRemainPct: 0,
      maxUsedPct: 100,
      tone: "bad",
      alertSeverity: "exhausted",
      primaryResetText: "2h",
      bars: [
        makeGroupBar({
          label: "5h · Gemini",
          remainPct: 0,
          focusTier: "primary",
          originProvider: "antigravity",
          alertSeverity: "exhausted",
        }),
        makeGroupBar({
          label: "5h · Claude/GPT",
          remainPct: 100,
          focusTier: "secondary",
          originProvider: "antigravity",
          alertSeverity: null,
        }),
        makeGroupBar({
          label: "7d · Gemini",
          windowShort: "周",
          remainPct: 60,
          windowMinutes: WINDOW_7D_MIN,
          focusTier: "primary",
          originProvider: "antigravity",
          alertSeverity: null,
        }),
      ],
    };
    const wins = selectStatusChipWindows(group);
    assert.equal(wins[0]!.kind, "5h");
    assert.equal(wins[0]!.remainPct, 0);
    assert.equal(wins[0]!.tone, "bad");
    assert.equal(wins[0]!.exhausted, true);
    assert.equal(wins[1]!.kind, "week");
    assert.equal(wins[1]!.remainPct, 60);
    assert.equal(wins[1]!.tone, "ok");
  });

  test("non-AGY / non-Google providers (e.g. openrouter with third-party label or note) are NOT hijacked as secondary AGY pools", () => {
    const openrouterThirdPartyBar: AgentQuotaBar = {
      provider: "openrouter",
      source: "openrouter",
      account: "al***@example.com",
      label: "5h · Third-Party",
      note: "third-party upstream routing",
      usedPct: 88,
      windowMinutes: WINDOW_5H_MIN,
      resetAt: BASE_NOW_MS + 2 * HOUR_MS,
    };
    const openai3pBar: AgentQuotaBar = {
      provider: "openai",
      source: "codex",
      label: "5h · 3P",
      usedPct: 90,
      windowMinutes: WINDOW_5H_MIN,
      resetAt: BASE_NOW_MS + 2 * HOUR_MS,
    };
    assert.equal(isPrimaryQuotaBar(openrouterThirdPartyBar), true, "openrouter third-party bar must remain primary");
    assert.equal(isPrimaryQuotaBar(openai3pBar), true, "native openai bar must not be misclassified as secondary AGY");

    const agg = aggregateMultiHostQuotas(
      [
        {
          hostId: "h1",
          hostName: "Workstation",
          quotas: [openrouterThirdPartyBar],
          updatedAt: BASE_NOW_MS,
        },
      ],
      { nowMs: BASE_NOW_MS, warnRemainingPct: 20 },
    );
    const orGroup = agg.groups.find((g) => g.providerKey === "openrouter");
    assert.ok(orGroup, "openrouter group must stay primary and visible");
    assert.equal(orGroup.bars.length, 1);
    assert.equal(orGroup.secondaryBars, undefined);
    assert.equal(agg.alerts.length, 1, "low openrouter primary bar must still emit alert");
  });
});

describe("TICK-B6-4 Real Headless Chrome: StatusQuotaStrip independent dual-window tone coloring (Light & Dark)", () => {
  test("AGY 5h 75% · 周 8% colors ONLY 周 8% in alert red while keeping 5h 75% and outer pill healthy neutral across Light & Dark themes", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("Headless Chromium binary unavailable in this environment");
      return;
    }

    const harnessEntry = `
      import React, { useEffect, useState } from "react";
      import { createRoot } from "react-dom/client";
      import "./src/styles/tokens.css";
      import "./src/styles/app.css";
      import "./src/styles/shell.css";
      import { StatusQuotaStrip } from "./src/components/StatusQuotaStrip";
      import { ToastProvider } from "./src/components/PocketUI";
      import { clearHostQuotasStoreForTest, setHostQuotasSnapshot } from "./src/lib/hostQuotasStore";
      import type { AgentQuotaBar } from "@herdr-pocket/protocol";

      const NOW_MS = ${BASE_NOW_MS};
      const HOUR_MS = ${HOUR_MS};
      const DAY_MS = ${DAY_MS};

      type Scenario = "mixed-ok-bad" | "mixed-bad-ok" | "mixed-ok-warn" | "both-bad" | "both-ok" | "single-bad";

      const SCENARIO_QUOTAS: Record<Scenario, { harness: string; quotas: AgentQuotaBar[] }> = {
        "mixed-ok-bad": {
          harness: "antigravity",
          quotas: [
            {
              provider: "google",
              source: "agy",
              originProvider: "antigravity",
              focusTier: "primary",
              account: "al***@example.com",
              label: "5h · Gemini",
              usedPct: 25,
              windowMinutes: 300,
              resetAt: NOW_MS + 3 * HOUR_MS,
            },
            {
              provider: "google",
              source: "agy",
              originProvider: "antigravity",
              focusTier: "primary",
              account: "al***@example.com",
              label: "7d · Gemini",
              usedPct: 92,
              windowMinutes: 10080,
              resetAt: NOW_MS + 4 * DAY_MS,
            },
            {
              provider: "claude",
              source: "agy",
              originProvider: "antigravity",
              focusTier: "secondary",
              account: "al***@example.com",
              label: "5h · Claude/GPT",
              usedPct: 100,
              windowMinutes: 300,
              resetAt: NOW_MS + 3 * HOUR_MS,
            },
          ],
        },
        "mixed-bad-ok": {
          harness: "antigravity",
          quotas: [
            {
              provider: "google",
              source: "agy",
              originProvider: "antigravity",
              focusTier: "primary",
              account: "al***@example.com",
              label: "5h · Gemini",
              usedPct: 100,
              windowMinutes: 300,
              resetAt: NOW_MS + 2 * HOUR_MS,
            },
            {
              provider: "google",
              source: "agy",
              originProvider: "antigravity",
              focusTier: "primary",
              account: "al***@example.com",
              label: "7d · Gemini",
              usedPct: 20,
              windowMinutes: 10080,
              resetAt: NOW_MS + 5 * DAY_MS,
            },
          ],
        },
        "mixed-ok-warn": {
          harness: "antigravity",
          quotas: [
            {
              provider: "google",
              source: "agy",
              originProvider: "antigravity",
              focusTier: "primary",
              account: "al***@example.com",
              label: "5h · Gemini",
              usedPct: 25,
              windowMinutes: 300,
              resetAt: NOW_MS + 3 * HOUR_MS,
            },
            {
              provider: "google",
              source: "agy",
              originProvider: "antigravity",
              focusTier: "primary",
              account: "al***@example.com",
              label: "7d · Gemini",
              usedPct: 65,
              windowMinutes: 10080,
              resetAt: NOW_MS + 4 * DAY_MS,
            },
          ],
        },
        "both-bad": {
          harness: "antigravity",
          quotas: [
            {
              provider: "google",
              source: "agy",
              originProvider: "antigravity",
              focusTier: "primary",
              account: "al***@example.com",
              label: "5h · Gemini",
              usedPct: 92,
              windowMinutes: 300,
              resetAt: NOW_MS + 2 * HOUR_MS,
            },
            {
              provider: "google",
              source: "agy",
              originProvider: "antigravity",
              focusTier: "primary",
              account: "al***@example.com",
              label: "7d · Gemini",
              usedPct: 95,
              windowMinutes: 10080,
              resetAt: NOW_MS + 4 * DAY_MS,
            },
          ],
        },
        "both-ok": {
          harness: "antigravity",
          quotas: [
            {
              provider: "google",
              source: "agy",
              originProvider: "antigravity",
              focusTier: "primary",
              account: "al***@example.com",
              label: "5h · Gemini",
              usedPct: 11,
              windowMinutes: 300,
              resetAt: NOW_MS + 3 * HOUR_MS,
            },
            {
              provider: "google",
              source: "agy",
              originProvider: "antigravity",
              focusTier: "primary",
              account: "al***@example.com",
              label: "7d · Gemini",
              usedPct: 3,
              windowMinutes: 10080,
              resetAt: NOW_MS + 5 * DAY_MS,
            },
          ],
        },
        "single-bad": {
          harness: "codex",
          quotas: [
            {
              provider: "openai",
              source: "codex",
              account: "al***@example.com",
              label: "7 天周额度",
              usedPct: 93,
              windowMinutes: 10080,
              resetAt: NOW_MS + 4 * DAY_MS,
            },
          ],
        },
      };

      function seedScenario(scenario: Scenario) {
        clearHostQuotasStoreForTest();
        setHostQuotasSnapshot(
          "host-demo",
          {
            updatedAt: NOW_MS,
            sources: ["agy", "codex"],
            quotas: SCENARIO_QUOTAS[scenario].quotas,
            accounts: [],
          },
          "Workstation",
        );
      }

      seedScenario("mixed-ok-bad");

      function Harness() {
        const [scenario, setScenario] = useState<Scenario>("mixed-ok-bad");
        const [theme, setTheme] = useState<"light" | "dark">("light");

        useEffect(() => {
          document.documentElement.setAttribute("data-theme", theme);
        }, [theme]);

        (window as unknown as Record<string, unknown>).__setState = (next: { scenario?: Scenario; theme?: "light" | "dark" }) => {
          if (next.theme) {
            document.documentElement.setAttribute("data-theme", next.theme);
            setTheme(next.theme);
          }
          if (next.scenario) {
            seedScenario(next.scenario);
            setScenario(next.scenario);
          }
        };

        return (
          <div style={{ minHeight: "100vh", display: "flex", flexDirection: "column", justifyContent: "flex-end", background: "var(--page)" }}>
            <div id="token-probes" style={{ position: "absolute", top: 0, left: 0, pointerEvents: "none", opacity: 0 }}>
              <span data-probe="ink" style={{ color: "var(--ink)" }}>ink</span>
              <span data-probe="muted" style={{ color: "var(--muted)" }}>muted</span>
              <span data-probe="blush-text" style={{ color: "var(--blush-text)" }}>blush</span>
              <span data-probe="warn-text" style={{ color: "var(--warn-text)" }}>warn</span>
              <span data-probe="surface-2" style={{ backgroundColor: "var(--surface-2)" }}>surface2</span>
            </div>
            <footer className="v3-status" style={{ position: "relative" }}>
              <div className="v3-status-left-telemetry" style={{ width: 420 }}>
                <StatusQuotaStrip
                  hosts={[{ id: "host-demo", name: "Workstation" }]}
                  focusedAgent={{ harness: SCENARIO_QUOTAS[scenario].harness, deviceId: "host-demo" }}
                />
              </div>
            </footer>
          </div>
        );
      }

      createRoot(document.getElementById("root")!).render(
        <ToastProvider>
          <Harness />
        </ToastProvider>,
      );
      (window as unknown as Record<string, unknown>).__QUOTA_STRIP_READY__ = true;
    `;

    const virtualFile = path.join(DESKTOP_ROOT, "__p0_status_quota_strip_tone_harness.tsx");
    const virtualPlugin: Plugin = {
      name: "hp-status-quota-strip-tone-harness",
      enforce: "pre",
      resolveId(id) {
        if (id === "/__p0_status_quota_strip_tone_harness.tsx" || id === virtualFile) return virtualFile;
        if (id === "@tauri-apps/api/core") return "\0stub:tauri-core";
        if (id === "@tauri-apps/api/event") return "\0stub:tauri-event";
        if (id.startsWith("@tauri-apps/")) return "\0stub:tauri-noop";
        return null;
      },
      load(id) {
        if (id === virtualFile) return harnessEntry;
        if (id === "\0stub:tauri-core") {
          return 'export async function invoke() { return null; } export function convertFileSrc(p) { return String(p ?? ""); } export class Channel { constructor() { this.onmessage = null; } }';
        }
        if (id === "\0stub:tauri-event") {
          return "export async function listen() { return () => {}; } export async function emit() {}";
        }
        if (id === "\0stub:tauri-noop") return "export default {};";
        return null;
      },
      configureServer(server) {
        server.middlewares.use("/__quota_tone_harness__.html", async (_req, res) => {
          const rawHtml = `<!doctype html><html><head><meta charset="utf-8" /></head><body style="margin:0"><div id="root"></div><script type="module" src="/__p0_status_quota_strip_tone_harness.tsx"></script></body></html>`;
          const html = await server.transformIndexHtml("/__quota_tone_harness__.html", rawHtml);
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(html);
        });
      },
    };

    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-quota-tone-"));
    const port = await reserveLoopbackPort();
    let server: ViteDevServer | null = null;
    let cdp: HeadlessCdpSession | null = null;

    t.after(async () => {
      if (cdp) await cdp.close();
      if (server) await server.close();
      fs.rmSync(viteCacheDir, { recursive: true, force: true });
    });

    server = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir: viteCacheDir,
      configFile: false,
      logLevel: "silent",
      plugins: [virtualPlugin, react()],
      resolve: {
        alias: {
          "@herdr-pocket/protocol": path.resolve(REPO_ROOT, "packages/protocol/src/index.ts"),
          "@herdr-pocket/update": path.resolve(REPO_ROOT, "packages/update/src/index.ts"),
        },
      },
      server: {
        host: "127.0.0.1",
        port,
        strictPort: true,
        fs: { allow: [REPO_ROOT] },
      },
    });
    await server.listen();

    cdp = await HeadlessCdpSession.launch(chromeBin);
    await cdp.setViewport(1024, 680);
    await cdp.goto(`http://127.0.0.1:${port}/__quota_tone_harness__.html`);
    await cdp.waitFor(`window.__QUOTA_STRIP_READY__ === true && Boolean(document.querySelector('[data-testid="status-quota-chip"]'))`);

    const inspectChipJs = `(() => {
      const vw = window.innerWidth, vh = window.innerHeight;
      const probeColor = (name) => getComputedStyle(document.querySelector('[data-probe="' + name + '"]')).color;
      const probeBg = (name) => getComputedStyle(document.querySelector('[data-probe="' + name + '"]')).backgroundColor;
      const chip = document.querySelector('[data-testid="status-quota-chip"]');
      if (!chip) return { missing: true };
      const chipRect = chip.getBoundingClientRect();
      const chipCs = getComputedStyle(chip);
      const cx = chipRect.left + chipRect.width / 2;
      const cy = chipRect.top + chipRect.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      const hitSelf = Boolean(hit && (hit === chip || chip.contains(hit)));
      const clipped = chipRect.left < 0 || chipRect.top < 0 || chipRect.right > vw || chipRect.bottom > vh || chipRect.width <= 0 || chipRect.height <= 0;
      const segs = Array.from(chip.querySelectorAll('.v3-quota-win-seg')).map((seg) => {
        const pct = seg.querySelector('.v3-quota-chip-pct');
        const tag = seg.querySelector('.v3-quota-win-tag');
        const arc = seg.querySelector('.v3-quota-ring-arc');
        const r = seg.getBoundingClientRect();
        return {
          kind: seg.getAttribute('data-window-kind'),
          tone: seg.getAttribute('data-window-tone'),
          text: (seg.textContent || '').trim(),
          segColor: getComputedStyle(seg).color,
          segBg: getComputedStyle(seg).backgroundColor,
          pctColor: pct ? getComputedStyle(pct).color : null,
          tagColor: tag ? getComputedStyle(tag).color : null,
          arcStroke: arc ? getComputedStyle(arc).stroke : null,
          rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height },
        };
      });
      return {
        tokens: {
          ink: probeColor('ink'),
          muted: probeColor('muted'),
          blushText: probeColor('blush-text'),
          warnText: probeColor('warn-text'),
          surface2: probeBg('surface-2'),
        },
        chip: {
          text: (chip.textContent || '').trim(),
          className: chip.className,
          chipTone: chip.getAttribute('data-chip-tone'),
          groupTone: chip.getAttribute('data-group-tone'),
          mixed: chip.getAttribute('data-mixed-window-tones'),
          color: chipCs.color,
          bg: chipCs.backgroundColor,
          clipped,
          hitSelf,
        },
        segs,
      };
    })()`;

    const settleTransitionsJs = `new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))).then(() => resolve(true)))))`;

    for (const theme of ["light", "dark"] as const) {
      // 1. Mixed healthy 5h (75%) + critical week (8%) + poisoned secondary 3P 5h (0%)
      await cdp.evalJson(`window.__setState({ theme: ${JSON.stringify(theme)}, scenario: "mixed-ok-bad" })`);
      await cdp.waitFor(`document.documentElement.getAttribute("data-theme") === ${JSON.stringify(theme)} && document.querySelectorAll('.v3-quota-win-seg').length === 2 && (document.querySelector('[data-window-kind="week"]')?.textContent || '').includes('8%')`);
      await cdp.evalJson(settleTransitionsJs);
      const mixedBad = await cdp.evalJson(inspectChipJs);
      assert.equal(mixedBad.chip.clipped, false, `[${theme}] chip must not clip`);
      assert.equal(mixedBad.chip.hitSelf, true, `[${theme}] chip must pass elementFromPoint hit-test`);
      assert.equal(mixedBad.chip.chipTone, "ok", `[${theme}] outer chip surface must stay neutral ok on mixed tones`);
      assert.equal(mixedBad.chip.groupTone, "bad", `[${theme}] data-group-tone retains group worst tone`);
      assert.equal(mixedBad.chip.mixed, "true");
      assert.equal(mixedBad.chip.bg, mixedBad.tokens.surface2, `[${theme}] outer chip bg must stay neutral surface-2 (not red wash)`);
      assert.equal(mixedBad.chip.color, mixedBad.tokens.ink, `[${theme}] outer chip text color must stay neutral ink`);
      assert.equal(mixedBad.segs.length, 2);

      const seg5h = mixedBad.segs[0];
      const segWeek = mixedBad.segs[1];
      assert.equal(seg5h.kind, "5h");
      assert.equal(seg5h.tone, "ok");
      assert.ok(seg5h.text.includes("5h") && seg5h.text.includes("75%"), `[${theme}] expected 5h 75%, got ${seg5h.text}`);
      assert.equal(seg5h.text.includes("已用完"), false, `[${theme}] secondary 3P 0% must never poison 5h`);
      assert.equal(seg5h.pctColor, mixedBad.tokens.ink, `[${theme}] healthy 5h 75% pct MUST stay neutral --ink`);
      assert.equal(seg5h.tagColor, mixedBad.tokens.muted, `[${theme}] healthy 5h tag MUST stay neutral --muted`);
      assert.equal(seg5h.segBg, "rgba(0, 0, 0, 0)", `[${theme}] healthy 5h segment MUST have transparent bg`);
      assert.notEqual(seg5h.pctColor, mixedBad.tokens.blushText, `[${theme}] healthy 5h 75% MUST NEVER turn crimson`);
      assert.notEqual(seg5h.arcStroke, mixedBad.tokens.blushText, `[${theme}] healthy 5h micro-ring MUST NEVER turn crimson`);

      assert.equal(segWeek.kind, "week");
      assert.equal(segWeek.tone, "bad");
      assert.ok(segWeek.text.includes("周") && segWeek.text.includes("8%"), `[${theme}] expected 周 8%, got ${segWeek.text}`);
      assert.equal(segWeek.pctColor, mixedBad.tokens.blushText, `[${theme}] critical 周 8% pct MUST render crimson --blush-text`);
      assert.equal(segWeek.tagColor, mixedBad.tokens.blushText, `[${theme}] critical 周 tag MUST render crimson --blush-text`);
      assert.equal(segWeek.arcStroke, mixedBad.tokens.blushText, `[${theme}] critical 周 micro-ring MUST render crimson`);
      assert.notEqual(segWeek.segBg, "rgba(0, 0, 0, 0)", `[${theme}] critical 周 segment highlights with soft alert tint`);
      assert.notEqual(seg5h.pctColor, segWeek.pctColor, `[${theme}] 5h and 周 pct colors MUST differ`);
      assert.ok(seg5h.rect.right <= segWeek.rect.left + 1, `[${theme}] 5h and 周 segments must never overlap`);

      // 1b. Mixed exhausted 5h (0% 已用完) + healthy week (80%) -> ONLY 5h turns red, 周 80% stays neutral!
      await cdp.evalJson(`window.__setState({ scenario: "mixed-bad-ok" })`);
      await cdp.waitFor(`(document.querySelector('[data-window-kind="5h"]')?.textContent || '').includes('已用完') && (document.querySelector('[data-window-kind="week"]')?.textContent || '').includes('80%')`);
      await cdp.evalJson(settleTransitionsJs);
      const mixedBadOk = await cdp.evalJson(inspectChipJs);
      assert.equal(mixedBadOk.chip.chipTone, "ok", `[${theme}] mixed-bad-ok outer chip must stay neutral`);
      assert.equal(mixedBadOk.chip.bg, mixedBadOk.tokens.surface2, `[${theme}] mixed-bad-ok outer bg stays surface-2`);
      assert.equal(mixedBadOk.segs[0].kind, "5h");
      assert.equal(mixedBadOk.segs[0].tone, "bad");
      assert.equal(mixedBadOk.segs[0].pctColor, mixedBadOk.tokens.blushText, `[${theme}] exhausted 5h renders crimson`);
      assert.notEqual(mixedBadOk.segs[0].segBg, "rgba(0, 0, 0, 0)", `[${theme}] exhausted 5h gets soft alert tint`);
      assert.equal(mixedBadOk.segs[1].kind, "week");
      assert.equal(mixedBadOk.segs[1].tone, "ok");
      assert.equal(mixedBadOk.segs[1].pctColor, mixedBadOk.tokens.ink, `[${theme}] healthy 周 80% MUST stay neutral --ink`);
      assert.equal(mixedBadOk.segs[1].tagColor, mixedBadOk.tokens.muted, `[${theme}] healthy 周 tag MUST stay neutral --muted`);
      assert.equal(mixedBadOk.segs[1].segBg, "rgba(0, 0, 0, 0)", `[${theme}] healthy 周 80% MUST keep transparent bg`);
      assert.notEqual(mixedBadOk.segs[1].pctColor, mixedBadOk.tokens.blushText, `[${theme}] healthy 周 80% MUST NEVER turn crimson`);

      // 2. Mixed healthy 5h (75%) + warn week (35%)
      await cdp.evalJson(`window.__setState({ scenario: "mixed-ok-warn" })`);
      await cdp.waitFor(`(document.querySelector('[data-window-kind="week"]')?.textContent || '').includes('35%')`);
      await cdp.evalJson(settleTransitionsJs);
      const mixedWarn = await cdp.evalJson(inspectChipJs);
      assert.equal(mixedWarn.chip.bg, mixedWarn.tokens.surface2, `[${theme}] mixed ok/warn outer chip stays neutral`);
      assert.equal(mixedWarn.segs[0].pctColor, mixedWarn.tokens.ink, `[${theme}] 5h 75% stays neutral --ink`);
      assert.equal(mixedWarn.segs[1].pctColor, mixedWarn.tokens.warnText, `[${theme}] 周 35% renders amber --warn-text`);
      assert.notEqual(mixedWarn.segs[0].pctColor, mixedWarn.segs[1].pctColor);

      // 3. Both bad (5h 8% · 周 5%) -> whole chip red
      await cdp.evalJson(`window.__setState({ scenario: "both-bad" })`);
      await cdp.waitFor(`(document.querySelector('[data-window-kind="5h"]')?.textContent || '').includes('8%')`);
      await cdp.evalJson(settleTransitionsJs);
      const bothBad = await cdp.evalJson(inspectChipJs);
      assert.equal(bothBad.chip.chipTone, "bad", `[${theme}] all-bad dual chip keeps alert tone`);
      assert.equal(bothBad.segs[0].pctColor, bothBad.tokens.blushText);
      assert.equal(bothBad.segs[1].pctColor, bothBad.tokens.blushText);

      // 4. Single-window bad (Codex 周 7%) -> alert crimson preserved
      await cdp.evalJson(`window.__setState({ scenario: "single-bad" })`);
      await cdp.waitFor(`document.querySelectorAll('.v3-quota-win-seg').length === 1 && (document.querySelector('[data-testid="status-quota-chip"]')?.textContent || '').includes('Codex')`);
      await cdp.evalJson(settleTransitionsJs);
      const singleBad = await cdp.evalJson(inspectChipJs);
      assert.equal(singleBad.chip.chipTone, "bad");
      assert.equal(singleBad.chip.color, singleBad.tokens.blushText);
      assert.equal(singleBad.segs[0].pctColor, singleBad.tokens.blushText);

      // 5. Both ok (5h 89% · 周 97%) -> calm monochrome
      await cdp.evalJson(`window.__setState({ scenario: "both-ok" })`);
      await cdp.waitFor(`(document.querySelector('[data-window-kind="5h"]')?.textContent || '').includes('89%')`);
      await cdp.evalJson(settleTransitionsJs);
      const bothOk = await cdp.evalJson(inspectChipJs);
      assert.equal(bothOk.chip.chipTone, "ok");
      assert.equal(bothOk.chip.bg, bothOk.tokens.surface2);
      assert.equal(bothOk.segs[0].pctColor, bothOk.tokens.ink);
      assert.equal(bothOk.segs[1].pctColor, bothOk.tokens.ink);
    }

    // 6. Real click interaction opens quota overview popover cleanly
    await cdp.evalJson(`window.__setState({ theme: "light", scenario: "mixed-ok-bad" })`);
    await cdp.waitFor(`(document.querySelector('[data-window-kind="week"]')?.textContent || '').includes('8%')`);
    await cdp.evalJson(`document.querySelector('[data-testid="status-quota-chip"]').click()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="quota-overview-popover"]'))`);
    const popoverText = await cdp.evalJson(`document.querySelector('[data-testid="quota-overview-popover"]').textContent || ''`);
    assert.ok(popoverText.includes("75%") && popoverText.includes("8%"), "popover must show primary Gemini 75% and 8%");

    assert.deepEqual(cdp.pageErrors, [], `unexpected uncaught page errors: ${JSON.stringify(cdp.pageErrors)}`);
    assert.deepEqual(cdp.consoleErrors, [], `unexpected console errors: ${JSON.stringify(cdp.consoleErrors)}`);
  });
});
