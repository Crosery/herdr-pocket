/**
 * Permanent deterministic regression & chaos suite for v0.2.94.
 *
 * Covers:
 *   B-294-01: Native Browser detached macOS DevTools, Grab/Annotate click guard & full toolbar telemetry
 *   B-294-02: Global L1 -> L2 -> L3 page telemetry & all-action enrichment (Desktop + Mobile)
 *   B-294-03: `hrp plugin browser` tri-mode help, dynamic index Skill (`SKILL.md` + `reference/*.md` + `sync`),
 *             dual-side `hrp logs`, and Orca-style Settings CLI & Skill placement
 *
 * Paired ledger: `tests/bugs/v0294-browser-devtools-telemetry-hrp-index-bugs.md`
 * Reusable scenario suite: `tests/e2e/native-browser-all-buttons-scenario.test.ts`
 *
 * Run standalone from repository root:
 *   node --test tests/bugs/v0294-browser-devtools-telemetry-hrp-index-bugs.test.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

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
  getCurrentPageContext,
  normalizePagePath,
  popL3Surface,
  pushL3Surface,
  resetPageTelemetryForTest,
  setPageContext,
} = await import("../../apps/desktop/src/lib/pageTelemetry.ts");
const { classifyMobileRoute, createMobilePageTracker } = await import(
  "../../apps/mobile/src/lib/pageTelemetry.ts"
);
const {
  HRP_SKILL_LINE_COUNT,
  getHrpSkillStatus,
  installHrpSkill,
  renderHrpSkillBundle,
  syncHrpSkill,
  uninstallHrpSkill,
} = await import("../../apps/hostd/src/hrpSkill.ts");
const {
  filterAndMergeDualLogs,
  mapRelayLogEntry,
  parseDesktopLogLine,
  parseHostdLogLine,
} = await import("../../apps/hostd/src/dualLogs.ts");

function readRepo(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8");
}

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

describe("B-294-01: Native Browser detached DevTools, Grab click isolation & full toolbar telemetry", () => {
  test("browser.rs, WorkbenchView.tsx, and useBrowserParityController.ts uphold detached DevTools & all-tool telemetry", () => {
    const browserRs = readRepo("apps/desktop/src-tauri/src/browser.rs");
    const parityTs = readRepo("apps/desktop/src/lib/useBrowserParityController.ts");
    const wbTsx = readRepo("apps/desktop/src/views/WorkbenchView.tsx");

    assert.match(browserRs, /WebKit2InspectorStartsAttached/);
    assert.match(browserRs, /fn ensure_macos_devtools_detached_defaults\(/);
    assert.match(browserRs, /insp_win == wk_win/, "detach must only run when WebKit actually attached to main window");
    assert.match(browserRs, /wk\.setFrame\(orig_frame\)/);
    assert.match(browserRs, /"devtools opened"/);
    assert.match(browserRs, /"grab mode updated"/);
    assert.match(browserRs, /globalThis\.__hpGuestRt&&globalThis\.__hpGuestRt\.mode&&globalThis\.__hpGuestRt\.mode!=="off"/);

    // Every major tool emits structured browser.tool telemetry from parity controller & workbench toolbar
    for (const tool of ["devtools", "markup", "find", "history", "more", "zoom", "color-scheme"]) {
      assert.ok(parityTs.includes(`tool: "${tool}"`), `useBrowserParityController must track tool: ${tool}`);
    }
    assert.match(parityTs, /tool:\s*intent === "annotate" \? "annotate" : "grab"/);
    for (const tool of ["nav", "hub", "viewport", "split", "copy-url", "repro", "external"]) {
      assert.ok(wbTsx.includes(`tool: "${tool}"`), `WorkbenchView must track tool: ${tool}`);
    }
  });
});

describe("B-294-02: Global L1 -> L2 -> L3 Page Telemetry & All-Action Enrichment (Desktop + Mobile)", () => {
  test("Desktop pageTelemetry manages L1/L2/L3 hierarchy, bounded overlay stack, and secret redaction under 1,000-step fuzz", () => {
    resetPageTelemetryForTest();
    assert.equal(normalizePagePath("settings", "machines", "modal:导出?token=hp_secret123456"), "settings/machines/modal:导出?token=***");

    setPageContext({ l1: "work", l2: "web:native" });
    assert.equal(getCurrentPageContext().pagePath, "work/web:native");

    pushL3Surface("modal:导入其他浏览器 Cookie");
    assert.equal(getCurrentPageContext().l3, "modal:导入其他浏览器 Cookie");
    assert.equal(getCurrentPageContext().pagePath, "work/web:native/modal:导入其他浏览器 Cookie");

    popL3Surface("modal:导入其他浏览器 Cookie");
    assert.equal(getCurrentPageContext().l3, undefined);
    assert.equal(getCurrentPageContext().pagePath, "work/web:native");

    // 1,000-step chaos fuzz: bounded stack & zero exceptions
    const rng = makeRng(29402);
    const l1s = ["work", "assistant", "settings", "browserHub"];
    const l2s = ["agent:chat", "agent:term", "web:native", "web:ai", "settings:machines", "settings:plugins"];
    const l3s = ["modal:A", "modal:B", "popover:history", "popover:more", "aside:subagent"];
    for (let i = 0; i < 1000; i++) {
      const r = rng();
      if (r < 0.4) {
        setPageContext({ l1: l1s[Math.floor(rng() * l1s.length)]!, l2: l2s[Math.floor(rng() * l2s.length)]! });
      } else if (r < 0.75) {
        pushL3Surface(l3s[Math.floor(rng() * l3s.length)]!);
      } else {
        popL3Surface(l3s[Math.floor(rng() * l3s.length)]!);
      }
      const cur = getCurrentPageContext();
      assert.ok(cur.l1.length > 0);
      assert.ok(cur.pagePath.startsWith(cur.l1));
    }
    resetPageTelemetryForTest();
  });

  test("Desktop actionTelemetry, PocketUI, and Mobile pageTelemetry/applog wire full L1/L2/L3 + privacy guards", () => {
    const actionTs = readRepo("apps/desktop/src/lib/actionTelemetry.ts");
    const pocketUi = readRepo("apps/desktop/src/components/PocketUI.tsx");
    const mobileAppLog = readRepo("apps/mobile/src/lib/applog.ts");
    const mobileLayout = readRepo("apps/mobile/src/app/_layout.tsx");

    assert.match(actionTs, /getCurrentPageContext/);
    assert.match(actionTs, /ui\.change/);
    assert.match(actionTs, /ui\.submit/);
    assert.match(pocketUi, /pushL3Surface/);
    assert.match(pocketUi, /popL3Surface/);
    assert.match(mobileAppLog, /const EVERY_MS = 15_000;/);
    assert.match(mobileAppLog, /const MAX = 1000;/);
    assert.match(mobileLayout, /createMobilePageTracker|usePathname/);

    // Verify Mobile route classification & dynamic ID redaction
    const r1 = classifyMobileRoute("/");
    assert.equal(r1.l1, "tabs");
    const r2 = classifyMobileRoute("/agent/32bfdcc1f909/hc:t1hm");
    assert.equal(r2.l1, "agent");
    assert.doesNotMatch(r2.pagePath, /32bfdcc1f909|t1hm/, "device/agent IDs must be redacted from pagePath");

    const events: Array<{ kind: string; msg: string; data?: Record<string, unknown> }> = [];
    let clock = 1000;
    const tracker = createMobilePageTracker((kind, msg, data) => events.push({ kind, msg, data }), () => clock);
    tracker.onRoute("/(tabs)");
    clock += 2500;
    tracker.onRoute("/settings/appearance");
    tracker.trackAction("toggle.theme", { theme: "light" });

    assert.ok(events.some((e) => e.kind === "ui.page" && e.msg === "page.leave" && e.data?.dwellMs === 2500));
    assert.ok(events.some((e) => e.kind === "ui.page" && e.msg === "page.enter" && e.data?.l1 === "settings"));
    assert.ok(events.some((e) => e.kind === "ui.action" && e.data?.l1 === "settings"));
  });
});

describe("B-294-03: hrp plugin help, dynamic index Skill, dual-side logs & Orca-style Settings UI", () => {
  test("hrp plugin browser renders rich tri-mode overview/help and preserves backward-compat skill guide", () => {
    const cli = join(REPO_ROOT, "apps/hostd/src/cli.ts");

    const human = spawnSync(process.execPath, [cli, "plugin", "browser", "--human"], {
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "", FORCE_COLOR: "1" },
    });
    assert.equal(human.status, 0, human.stderr);
    assert.match(human.stdout, /\x1b\[/, "--human plugin overview must include ANSI color");
    assert.match(human.stdout, /hrp plugin browser snapshot/);
    assert.match(human.stdout, /hrp plugin browser handoff/);

    const ai = spawnSync(process.execPath, [cli, "plugin", "browser", "--ai"], { encoding: "utf8" });
    assert.equal(ai.status, 0, ai.stderr);
    assert.doesNotMatch(ai.stdout, /\x1b\[/, "--ai output must have zero ANSI escapes");
    assert.match(ai.stdout, /open <url>/);

    const json = spawnSync(process.execPath, [cli, "plugin", "browser", "--json"], { encoding: "utf8" });
    assert.equal(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout) as {
      ok: boolean;
      command: string;
      data: { plugin: { id: string; prefix: string } };
      next?: string[];
    };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.data.plugin.prefix, "hrp plugin browser");
    assert.ok(Array.isArray(parsed.next) && parsed.next.length >= 2);
  });

  test("Dynamic index Skill writes SKILL.md (<=40 lines) + reference/*.md and syncHrpSkill updates ONLY installed dirs", () => {
    assert.ok(HRP_SKILL_LINE_COUNT <= 40, `root index SKILL.md must stay <= 40 lines (got ${HRP_SKILL_LINE_COUNT})`);
    const tempHome = mkdtempSync(join(tmpdir(), "hrp-idx-skill-"));
    const cfgPath = join(tempHome, "config.json");
    try {
      mkdirSync(join(tempHome, ".claude"), { recursive: true });
      writeFileSync(cfgPath, JSON.stringify({ plugins: { aiBrowser: false } }), "utf8");

      // Sync BEFORE install MUST NEVER auto-install!
      const syncUninstalled = syncHrpSkill({ homeDir: tempHome, configPath: cfgPath });
      assert.equal(syncUninstalled.syncedCount, 0);
      assert.equal(getHrpSkillStatus({ homeDir: tempHome, configPath: cfgPath }).installedCount, 0);

      // Explicit install writes SKILL.md + reference/*.md reflecting aiBrowser=disabled
      installHrpSkill({ homeDir: tempHome, harness: "agents,claude", configPath: cfgPath });
      const agentSkillDir = join(tempHome, ".agents", "skills", "hrp");
      assert.ok(existsSync(join(agentSkillDir, "SKILL.md")));
      assert.ok(existsSync(join(agentSkillDir, "reference", "platform.md")));
      assert.ok(existsSync(join(agentSkillDir, "reference", "plugin-browser.md")));
      assert.ok(existsSync(join(agentSkillDir, "reference", "catalog.md")));
      assert.match(readFileSync(join(agentSkillDir, "SKILL.md"), "utf8"), /disabled/i);

      // Enable aiBrowser in config -> syncHrpSkill dynamically updates installed index to enabled!
      writeFileSync(cfgPath, JSON.stringify({ plugins: { aiBrowser: true } }), "utf8");
      const synced = syncHrpSkill({ homeDir: tempHome, configPath: cfgPath });
      assert.equal(synced.syncedCount, 2);
      assert.match(readFileSync(join(agentSkillDir, "SKILL.md"), "utf8"), /enabled/i);

      // Bundle line-budget check
      const bundle = renderHrpSkillBundle({ configPath: cfgPath });
      assert.ok(bundle.skillMd.trimEnd().split("\n").length <= 40);

      // Uninstall removes SKILL.md + reference/*.md cleanly
      const removed = uninstallHrpSkill({ homeDir: tempHome, harness: "all", configPath: cfgPath });
      assert.equal(removed.removedCount, 2);
      assert.equal(existsSync(join(agentSkillDir, "SKILL.md")), false);
      assert.equal(existsSync(join(agentSkillDir, "reference", "plugin-browser.md")), false);
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  test("Dual-side logs merger correlates desktop, hostd, and relay chronologically while redacting secrets", () => {
    const desktopEntry = parseDesktopLogLine(
      JSON.stringify({
        ts: 1000,
        level: "info",
        kind: "browser",
        msg: "devtools opened Bearer secret_token_xyz123456",
      }),
    );
    const hostdEntry = parseHostdLogLine(
      "2026-12-05T00:00:02.000Z WARN [rpc] slow call hp_secret_tok_987654",
      2000,
    );
    assert.ok(desktopEntry);
    assert.ok(hostdEntry);
    const relayEntry = mapRelayLogEntry({
      ts: 3000,
      source: "viewer",
      deviceName: "Mac",
      level: "info",
      kind: "ui.click",
      msg: "button: 开发者工具",
    });

    const merged = filterAndMergeDualLogs(
      [[relayEntry], [desktopEntry], [hostdEntry]],
      { limit: 10, cutoffMs: 0 },
    );
    assert.equal(merged.length, 3);
    assert.ok(merged[0]!.ts <= merged[1]!.ts && merged[1]!.ts <= merged[2]!.ts, "dual-side logs must sort chronologically");
    assert.doesNotMatch(desktopEntry.msg, /secret_token_xyz123456/);
    assert.doesNotMatch(hostdEntry.msg, /hp_secret_tok_987654/);
  });

  test("Orca-style Desktop Settings mounts HrpCliSection in MachinesPane, links from BrowserPane & PluginsPane, and uses Tauri commands", () => {
    const hrpSection = readRepo("apps/desktop/src/components/HrpCliSection.tsx");
    const framePanes = readRepo("apps/desktop/src/views/settings/FramePanes.tsx");
    const panes = readRepo("apps/desktop/src/views/settings/Panes.tsx");
    const pluginsPane = readRepo("apps/desktop/src/views/settings/PluginsPane.tsx");
    const settingsFrame = readRepo("apps/desktop/src/views/settings/SettingsFrame.tsx");
    const commandsRs = readRepo("apps/desktop/src-tauri/src/commands.rs");
    const libRs = readRepo("apps/desktop/src-tauri/src/lib.rs");

    assert.match(hrpSection, /native\.hrpCliStatus/);
    assert.match(hrpSection, /native\.hrpSkillAction/);
    assert.match(framePanes, /<HrpCliSection/);
    assert.match(settingsFrame, /hrp/);
    assert.match(panes, /openSettingsFrame\("machines"\)/);
    assert.match(pluginsPane, /openSettingsFrame\("machines"\)/);
    assert.match(commandsRs, /pub async fn hrp_cli_status/);
    assert.match(commandsRs, /pub async fn hrp_skill_action/);
    assert.match(libRs, /commands::hrp_cli_status/);
    assert.match(libRs, /commands::hrp_skill_action/);
  });
});

describe("B-294-04: Unified hrp CLI copy across Mobile, Harmony & Desktop UI", () => {
  test("User-facing Mobile & Desktop CLI command prompts use hrp instead of legacy herdr-pocket commands", () => {
    const mobileFiles = [
      "apps/mobile/src/app/(tabs)/agents.tsx",
      "apps/mobile/src/app/(tabs)/devices.tsx",
      "apps/mobile/src/app/pair-new.tsx",
      "apps/mobile/src/app/connect.tsx",
      "apps/mobile/src/lib/attach.ts",
      "apps/mobile/src/components/MobilePortalModal.tsx",
    ];
    for (const rel of mobileFiles) {
      const src = readRepo(rel);
      assert.doesNotMatch(
        src,
        /herdr-pocket (?:up|pair|invite|update)|这台电脑(?:上)?的 herdr-pocket/,
        `${rel} must not show legacy herdr-pocket CLI prompts`,
      );
    }
    assert.match(readRepo("apps/mobile/src/app/pair-new.tsx"), /`hrp up \$\{m\.data\.link\}`/);
    assert.match(readRepo("apps/mobile/src/app/connect.tsx"), />hrp pair</);
    assert.match(readRepo("apps/mobile/src/app/(tabs)/devices.tsx"), /运行 hrp up/);
    assert.match(readRepo("apps/mobile/src/app/(tabs)/agents.tsx"), /运行 hrp up/);

    const desktopFiles = [
      "apps/desktop/src/mobile/MobileAgentsTab.tsx",
      "apps/desktop/src/views/OnboardingView.tsx",
      "apps/desktop/src/views/AgentsView.tsx",
      "apps/desktop/src/views/WorkbenchView.tsx",
      "apps/desktop/src/views/settings/Panes.tsx",
      "apps/desktop/src/views/settings/FramePanes.tsx",
      "apps/desktop/src/views/settings/ToolVersions.tsx",
      "apps/desktop/src/components/ConnectRelayPanel.tsx",
      "apps/desktop/src/components/LocalHostDeps.tsx",
      "apps/desktop/src/shell/ShellSidebar.tsx",
    ];
    for (const rel of desktopFiles) {
      const src = readRepo(rel);
      assert.doesNotMatch(
        src,
        /herdr-pocket (?:up|pair|invite|update)|未检测到 herdr-pocket/,
        `${rel} must use hrp in user-facing CLI hints`,
      );
    }
  });
});

describe("B-294-05: Collapsible devices in Mobile/Harmony space view & multi-host scaling in sidebars", () => {
  test("Mobile & Harmony space view renders collapsible device headers, aggregated badges, and horizontal Host Scope bar", () => {
    const mobAgents = readRepo("apps/mobile/src/app/(tabs)/agents.tsx");
    const mobSidebar = readRepo("apps/mobile/src/components/Sidebar.tsx");
    const harmonyAgents = readRepo("apps/desktop/src/mobile/MobileAgentsTab.tsx");
    const harmonyDrawer = readRepo("apps/desktop/src/mobile/MobileSidebarDrawer.tsx");
    const deskSidebar = readRepo("apps/desktop/src/shell/ShellSidebar.tsx");

    // Mobile Expo: persisted host fold key, collapsible Pressable host header, aggregated StatusDots, host pill bar
    assert.match(mobAgents, /const hostFold = `host:\$\{h\.id\}`;/);
    assert.match(mobAgents, /if \(multiHost && h\.folded\) continue;/);
    assert.match(mobAgents, /onPress=\{\(\) => toggleFold\(item\.fold\)\}/);
    assert.match(mobAgents, /<StatusDots counts=\{item\.counts\} \/>/);
    assert.match(mobAgents, /toggleAllHostsFold/);
    assert.match(mobAgents, /全部电脑/);

    // Mobile Sidebar: collapsible hosts section + quick filter for large space/host counts
    assert.match(mobSidebar, /setHostsFolded/);
    assert.match(mobSidebar, /筛选电脑或空间/);

    // Harmony parity: collapsible host headers + host pill bar + drawer quick filter
    assert.match(harmonyAgents, /toggleFoldHost/);
    assert.match(harmonyAgents, /className="mp-host-pills"/);
    assert.match(harmonyAgents, /className=\{`mp-host-head/);
    assert.match(harmonyDrawer, /筛选电脑或空间/);

    // Desktop ShellSidebar: Orca-style space/host filter popover + collapsed machine attention badges
    assert.match(deskSidebar, /SPACE_HOST_SCOPE_KEY/);
    assert.match(deskSidebar, /HIDE_EMPTY_SPACES_KEY/);
    assert.match(deskSidebar, /v3-space-filter-pop/);
    assert.match(deskSidebar, /v3-machine-attn is-blocked/);
    assert.match(deskSidebar, /仅显示活跃空间/);
  });
});

describe("B-294-06: Desktop Command-hold SpatialHint zero-occlusion and zero-clipping guardrails", () => {
  test("SpatialHint avoids top-right text/badge collisions, parent overflow clipping, and status-bar HUD bleed", () => {
    const shellCss = readRepo("apps/desktop/src/styles/shell.css");
    const appCss = readRepo("apps/desktop/src/styles/app.css");
    const shellWork = readRepo("apps/desktop/src/shell/ShellWork.tsx");
    const shellSidebar = readRepo("apps/desktop/src/shell/ShellSidebar.tsx");
    const agentsView = readRepo("apps/desktop/src/views/AgentsView.tsx");
    const hintsTs = readRepo("apps/desktop/src/shell/useModifierHoldHints.ts");

    assert.match(hintsTs, /"left"/);
    assert.match(hintsTs, /"bottom-right"/);

    // No top-bar or segmented/interrupt buttons using overlapping corner="tr"
    assert.doesNotMatch(shellWork, /<SpatialHint[^>]*corner="tr"/, "ShellWork must not place SpatialHint at corner='tr' over labels/badges");
    assert.doesNotMatch(agentsView, /<SpatialHint[^>]*corner="tr"/, "AgentsView must not place SpatialHint at corner='tr' over segmented/stop buttons");

    // Tab 1..9 hints sit cleanly on the leading icon (`corner="left"`) while fading the icon
    assert.match(shellWork, /corner="left"\s*\n\s*className="v3-tab-hint"/);
    assert.match(shellCss, /:root\[data-shortcut-hints="Mod"\] \.v3-tab:has\(\.v3-tab-hint\[data-chord\^="Mod"\]\) > :is\(svg, \.vendor-icon\)/);

    // Edge-aligned buttons use bottom-right so hints never clip against window/pane edges
    assert.match(shellWork, /"assistant", "小羊", Sparkles, shortcutText\("assistant"\), "bottom-right"/);
    assert.match(shellWork, /shortcutText\("closeTab"\)\} corner="bottom-right"/);
    assert.match(shellSidebar, /corner=\{collapsed \? "bottom" : "bottom-right"\}/);

    // Parent toolbars never clip floating SpatialHint badges
    assert.match(shellCss, /\.v3-pane-head\s*\{[^}]*overflow:\s*visible/);
    assert.match(shellCss, /\.v3-tabs\s*\{[^}]*z-index:\s*12/);
    assert.match(appCss, /\.composer-tools\s*\{[^}]*overflow:\s*visible/);

    // Status bar hints are hidden while .v3-chord-hud replaces .v3-status, and sidebar update dot fades under Mod
    assert.match(shellCss, /:root\[data-shortcut-hints\] \.v3-status \.v3-spatial-hint\s*\{[^}]*opacity:\s*0 !important/);
    assert.match(shellCss, /:root\[data-shortcut-hints="Mod"\] \.v3-foot-row\.has-hint \.v3-update-dot\s*\{[^}]*opacity:\s*0/);
  });
});

describe("B-294-07: Real-time only streaming — zero fake replay on tab/page switch or finished history", () => {
  test("Desktop & Mobile LiveArrivalTracker suppress hidden-tab arrivals, stale timestamps, idle backfills, premature emptyReady, and expired remounts", async () => {
    const desktopStream = await import("../../apps/desktop/src/lib/smoothStream.ts");
    const mobileStream = await import("../../apps/mobile/src/lib/smoothStream.ts");
    const now = 1_760_000_000_000;

    for (const [label, mod] of [
      ["desktop", desktopStream],
      ["mobile", mobileStream],
    ] as const) {
      // 1. Background/hidden tab receives a finished message -> absorbed silently; switching back MUST NOT replay.
      const t1 = mod.createLiveArrivalTracker("agent-bg::s1");
      mod.updateLiveArrivalTracker(t1, {
        scopeKey: "agent-bg::s1",
        items: [{ id: "u1", streamable: false, ts: now - 60_000 }],
        isWorking: false,
        isVisible: true,
        nowMs: now - 50_000,
      });
      // User switches to another tab; while hidden, a reply finishes at t = now - 11min
      const whileHidden = mod.updateLiveArrivalTracker(t1, {
        scopeKey: "agent-bg::s1",
        items: [
          { id: "u1", streamable: false, ts: now - 60_000 },
          { id: "a-bg", streamable: true, ts: now - 10_000 },
        ],
        isWorking: false,
        isVisible: false,
        nowMs: now - 10_000,
      });
      assert.equal(whileHidden.size, 0, `${label}: hidden tab must never queue fresh animation`);
      // User switches back to the tab -> zero replay!
      const afterReturn = mod.updateLiveArrivalTracker(t1, {
        scopeKey: "agent-bg::s1",
        items: [
          { id: "u1", streamable: false, ts: now - 60_000 },
          { id: "a-bg", streamable: true, ts: now - 10_000 },
        ],
        isWorking: false,
        isVisible: true,
        nowMs: now,
      });
      assert.equal(afterReturn.size, 0, `${label}: returning to tab after background completion must never replay`);

      // 2. Premature emptyReady followed by historical batch (e.g. 11-min-old finished chat loading after stream connect) -> ZERO replay.
      const t2 = mod.createLiveArrivalTracker("agent-hist::s2");
      mod.updateLiveArrivalTracker(t2, {
        scopeKey: "agent-hist::s2",
        items: [],
        isWorking: false,
        emptyReady: true,
        isVisible: true,
        nowMs: now,
      });
      const histBatch = mod.updateLiveArrivalTracker(t2, {
        scopeKey: "agent-hist::s2",
        items: [
          { id: "h-u1", streamable: false, ts: now - 660_000 },
          { id: "h-a1", streamable: true, ts: now - 650_000 },
        ],
        isWorking: false,
        isVisible: true,
        nowMs: now + 50,
      });
      assert.equal(histBatch.size, 0, `${label}: stale historical batch after emptyReady must never replay`);

      // 3. Stale catch-up row appended while idle (11 minutes old) -> ZERO replay.
      const t3 = mod.createLiveArrivalTracker("agent-catchup::s3");
      mod.updateLiveArrivalTracker(t3, {
        scopeKey: "agent-catchup::s3",
        items: [{ id: "old-1", streamable: false, ts: now - 900_000 }],
        isWorking: false,
        isVisible: true,
        nowMs: now,
      });
      const catchup = mod.updateLiveArrivalTracker(t3, {
        scopeKey: "agent-catchup::s3",
        items: [
          { id: "old-1", streamable: false, ts: now - 900_000 },
          { id: "stale-reply", streamable: true, ts: now - 660_000 },
        ],
        isWorking: false,
        isVisible: true,
        nowMs: now + 100,
      });
      assert.equal(catchup.size, 0, `${label}: 11-min-old finished catch-up reply must never fake-stream`);

      // 4. Genuine live reply arrives while visible, then expires after idle TTL (>6s) so remount never replays.
      const t4 = mod.createLiveArrivalTracker("agent-live::s4");
      mod.updateLiveArrivalTracker(t4, {
        scopeKey: "agent-live::s4",
        items: [{ id: "u-live", streamable: false, ts: now }],
        isWorking: true,
        isVisible: true,
        nowMs: now,
      });
      const liveArrived = mod.updateLiveArrivalTracker(t4, {
        scopeKey: "agent-live::s4",
        items: [
          { id: "u-live", streamable: false, ts: now },
          { id: "a-live", streamable: true, ts: now + 200 },
        ],
        isWorking: true,
        isVisible: true,
        nowMs: now + 300,
      });
      assert.equal(liveArrived.has("a-live"), true, `${label}: genuine live visible reply must stream`);
      const afterTtl = mod.updateLiveArrivalTracker(t4, {
        scopeKey: "agent-live::s4",
        items: [
          { id: "u-live", streamable: false, ts: now },
          { id: "a-live", streamable: true, ts: now + 200 },
        ],
        isWorking: false,
        isVisible: true,
        nowMs: now + 10_000,
      });
      assert.equal(afterTtl.has("a-live"), false, `${label}: finished reply must expire from freshIds after idle TTL`);
    }

    // Wiring guardrails: AgentsView & Mobile chat must not pass streamLiveRef / !q.isLoading into emptyReady and must pass isVisible
    const agentsView = readRepo("apps/desktop/src/views/AgentsView.tsx");
    const mobileChat = readRepo("apps/mobile/src/components/chat.tsx");
    assert.match(agentsView, /isVisible:\s*isChatVisible/);
    assert.match(agentsView, /EMPTY_FRESH_LIVE_IDS/);
    assert.doesNotMatch(agentsView, /sessionClearedNotice\s*\|\|\s*streamLiveRef\.current/);
    assert.match(mobileChat, /isVisible:\s*active/);
    assert.doesNotMatch(mobileChat, /streamState === "live"\s*\|\|\s*!q\.isLoading/);
  });
});
