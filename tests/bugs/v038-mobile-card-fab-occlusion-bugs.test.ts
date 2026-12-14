/**
 * Executable regression suite for v0.3.8 occlusion & collision avoidance fixes:
 *   - B-380-OCC-01: Mobile RN AgentRow must separate title+status, sub+time, and wrapping badge rail (zero overlap)
 *   - B-380-OCC-02: Desktop/H5 AgentRow must separate title+status, sub+time, and wrapping badge rail (no nowrap squeeze)
 *   - B-380-OCC-03: Classic Mobile RN & H5 Agents tabs must dock "+ 新建" in non-overlapping top bar (zero floating FAB over cards)
 *   - B-380-OCC-04: V3 filter bar, task rows & Classic/V3 group headers guard narrow-width collisions
 *   - B-380-OCC-05: V3 floating tab bar safe-area avoidance helper & non-occluding chat ended-session banner
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readRepo(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function sliceBetween(src: string, startMarker: string, endMarker: string, label: string): string {
  const start = src.indexOf(startMarker);
  assert.notEqual(start, -1, `${label}: missing start marker "${startMarker}"`);
  const end = src.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `${label}: missing end marker "${endMarker}"`);
  return src.slice(start, end);
}

describe("B-380-OCC-01: Mobile RN AgentRow zero-overlap layout", () => {
  test("AgentRow separates title+status row, subtitle+relTime row, and wrapping full-width badge rail", () => {
    const src = readRepo("apps/mobile/src/components/agents.tsx");
    const rowSrc = sliceBetween(src, "export const AgentRow = memo(", "const TILES:", "Mobile AgentRow");

    // Must NOT pack subtitle and listeningPorts/subagents inside a single non-wrapping flex row
    const hasWrappingBadgeRail = /flexDirection:\s*["']row["'][\s\S]{0,120}flexWrap:\s*["']wrap["']/.test(rowSrc);
    assert.ok(
      hasWrappingBadgeRail,
      "B-380-OCC-01: Mobile AgentRow must render port/subagent/queued badges in a flexWrap:'wrap' rail so badges never spill over relTime",
    );

    // Subtitle text must share its row ONLY with relTime (flex: 1, minWidth: 0 on sub; flexShrink: 0 on relTime)
    assert.match(
      rowSrc,
      /flex:\s*1,\s*minWidth:\s*0[\s\S]{0,120}\{sub\}[\s\S]{0,180}flexShrink:\s*0[\s\S]{0,120}relTime\(/,
      "B-380-OCC-01: Mobile AgentRow subtitle must have flex: 1, minWidth: 0 paired with flexShrink: 0 relTime (never squeezed by chips)",
    );

    // Title must share its row with StatusPill (flex: 1, minWidth: 0 on title)
    assert.match(
      rowSrc,
      /flex:\s*1,\s*minWidth:\s*0[\s\S]{0,120}\{title\}[\s\S]{0,420}<StatusPill/,
      "B-380-OCC-01: Mobile AgentRow title must pair directly with StatusPill on row 1",
    );

    // Badge pills must clamp to maxWidth: "100%" so even extreme narrow screens never overflow card bounds
    assert.match(
      rowSrc,
      /maxWidth:\s*["']100%["']/,
      "B-380-OCC-01: Mobile AgentRow badge pills must clamp maxWidth:'100%'",
    );
  });
});

describe("B-380-OCC-02: Desktop & H5 AgentRow zero-overlap layout", () => {
  test("AgentsView AgentRow removes flexWrap:'nowrap' chip squeeze and uses a wrapping full-width badge rail", () => {
    const src = readRepo("apps/desktop/src/views/AgentsView.tsx");
    const rowSrc = sliceBetween(src, "export function AgentRow(", "function AgentQuickMenu(", "AgentsView.AgentRow");

    assert.equal(
      /flexWrap:\s*["']nowrap["']/.test(rowSrc),
      false,
      "B-380-OCC-02: AgentsView AgentRow must not force flexWrap:'nowrap' on subtitle + chips",
    );

    assert.match(
      rowSrc,
      /flexWrap:\s*["']wrap["']/,
      "B-380-OCC-02: AgentsView AgentRow must render port/subagent chips in a flexWrap:'wrap' badge row",
    );

    // Right-side status badge and timestamp must be protected by flexShrink: 0
    assert.match(
      rowSrc,
      /flexShrink:\s*0[\s\S]{0,220}relTime\(/,
      "B-380-OCC-02: AgentsView AgentRow timestamp must stay flexShrink: 0 on the subtitle row",
    );
  });
});

describe("B-380-OCC-03: Zero floating '+ 新建' FAB occluding Classic Mobile RN & H5 cards", () => {
  test("Classic Mobile RN agents.tsx removes floating position:'absolute' FAB over FlashList and docks '+ 新建' in top bar", () => {
    const src = readRepo("apps/mobile/src/app/(tabs)/agents.tsx");

    // Must not render an absolute-positioned bottom FAB hovering over the FlashList
    assert.equal(
      /position:\s*["']absolute["'][\s\S]{0,140}bottom:\s*space\.lg/.test(src),
      false,
      "B-380-OCC-03: Classic RN agents.tsx must not render a floating absolute bottom-right FAB over agent cards",
    );

    // Must still provide the "+ 新建" trigger in a non-floating pinned top bar BEFORE FlashList
    const flashListIdx = src.indexOf("<FlashList");
    assert.notEqual(flashListIdx, -1, "Classic RN agents.tsx must render FlashList");
    const beforeList = src.slice(0, flashListIdx);
    assert.match(
      beforeList,
      /accessibilityLabel=\{activeSpace \? `在空间 \$\{activeSpace\} 新建 agent` : "新建 agent 或空间"\}/,
      "B-380-OCC-03: Classic RN agents.tsx must keep the '+ 新建' trigger docked in the pinned non-overlapping top bar above FlashList",
    );
  });

  test("Classic H5 MobileAgentsTab.tsx removes floating .fab-new over .mp-scroll and docks '+ 新建' with data-tour='mp-agents-fab'", () => {
    const src = readRepo("apps/desktop/src/mobile/MobileAgentsTab.tsx");

    assert.equal(
      /className=\{`fab-new/.test(src),
      false,
      "B-380-OCC-03: H5 MobileAgentsTab.tsx must not float .fab-new over the scrollable list",
    );
    assert.equal(
      /className="mp-scroll has-fab"/.test(src),
      false,
      "B-380-OCC-03: H5 MobileAgentsTab.tsx no longer uses floating FAB overlay hack (.has-fab)",
    );

    const scrollIdx = src.indexOf('className="mp-scroll"');
    assert.notEqual(scrollIdx, -1, "H5 MobileAgentsTab.tsx must render .mp-scroll");
    const beforeScroll = src.slice(0, scrollIdx);
    assert.match(
      beforeScroll,
      /data-tour="mp-agents-fab"/,
      "B-380-OCC-03: H5 MobileAgentsTab.tsx must dock the '+ 新建' button (preserving data-tour='mp-agents-fab') in the top bar above .mp-scroll",
    );
  });
});

describe("B-380-OCC-04: V3 filter bar, task rows & group headers narrow-screen collision avoidance", () => {
  test("Mobile RN AgentsHubV3 filter bar scrolls horizontally and space headers clip/shrink cleanly", () => {
    const src = readRepo("apps/mobile/src/components/AgentsHubV3.tsx");

    // Status filters inside V3 wrap cleanly inside a flexShrink/minWidth:0 container (no clunky top horizontal space swipe bar)
    assert.match(
      src,
      /flex:\s*1,\s*minWidth:\s*0,\s*flexDirection:\s*"row",\s*flexWrap:\s*"wrap"[\s\S]{0,400}需要你/,
      "B-380-OCC-04: AgentsHubV3 status filter pills must wrap cleanly inside a bounded flex row without colliding with '按空间' toggle",
    );

    // V3 task row timestamp must never shrink/collide
    const rowSrc = sliceBetween(src, "const renderTaskRow =", "const menuSpace =", "AgentsHubV3.renderTaskRow");
    assert.match(
      rowSrc,
      /flexShrink:\s*0[\s\S]{0,120}relTime\(/,
      "B-380-OCC-04: AgentsHubV3 renderTaskRow timestamp must be flexShrink: 0",
    );

    // Space group header labels must shrink cleanly before the '+' IconTile
    const spaceSec = sliceBetween(src, "spaceGroups.map((g)", "Grounded Host Switcher Modal", "AgentsHubV3.spaceGroups");
    assert.match(
      spaceSec,
      /flexShrink:\s*1,\s*minWidth:\s*0/,
      "B-380-OCC-04: AgentsHubV3 space group header text must set flexShrink: 1, minWidth: 0",
    );
  });

  test("H5 MobileAgentsTabV3 & mobile-v3.css prevent filter-bar and badge-row collisions", () => {
    const css = readRepo("apps/desktop/src/styles/mobile-v3.css");
    const tsx = readRepo("apps/desktop/src/mobile/MobileAgentsTabV3.tsx");

    assert.match(
      css,
      /\.mp-v3-filters\s*\{[^}]*overflow-x:\s*auto/s,
      "B-380-OCC-04: .mp-v3-filters must allow horizontal scrolling so narrow viewports never collide with .mp-v3-mode-chip",
    );
    assert.match(
      css,
      /\.mp-v3-task-badges\s*\{[^}]*flex-wrap:\s*wrap/s,
      "B-380-OCC-04: .mp-v3-task-badges must wrap cleanly instead of colliding with .mp-v3-task-time",
    );
    assert.match(
      tsx,
      /mp-v3-task-badges/,
      "B-380-OCC-04: MobileAgentsTabV3 must place port/subagent chips in .mp-v3-task-badges",
    );
  });
});

describe("B-380-OCC-05: Safe-area V3 tab bar clearance & non-occluding chat banner", () => {
  test("layoutMetrics exports computeV3TabBarMetrics with dynamic safe-area avoidance across 0..44pt bottom insets", async () => {
    const mod = await import(path.join(REPO_ROOT, "apps/mobile/src/lib/layoutMetrics.ts"));
    assert.equal(
      typeof mod.computeV3TabBarMetrics,
      "function",
      "B-380-OCC-05: layoutMetrics.ts must export computeV3TabBarMetrics(bottomInset)",
    );

    for (const bottomInset of [0, 8, 12, 20, 34, 44]) {
      const m = mod.computeV3TabBarMetrics(bottomInset);
      assert.ok(m.bottomOffset >= bottomInset, `tab bar bottomOffset (${m.bottomOffset}) must clear bottomInset (${bottomInset})`);
      assert.ok(m.bottomOffset >= 12, `tab bar bottomOffset (${m.bottomOffset}) must have >= 12pt breathing room`);
      const tabTopFromBottom = m.bottomOffset + m.barHeight;
      assert.ok(
        m.composerBottomMargin >= tabTopFromBottom + 8,
        `composerBottomMargin (${m.composerBottomMargin}) must clear V3 floating tab bar top (${tabTopFromBottom}) by >= 8pt`,
      );
      assert.ok(
        m.scrollBottomPadding >= tabTopFromBottom + 24,
        `scrollBottomPadding (${m.scrollBottomPadding}) must clear V3 floating tab bar top (${tabTopFromBottom}) by >= 24pt`,
      );
    }
  });

  test("TabsLayout, Assistant index.tsx, AgentsHubV3, devices, settings use computeV3TabBarMetrics and chat.tsx ended banner does not float over messages", () => {
    for (const file of [
      "apps/mobile/src/app/(tabs)/_layout.tsx",
      "apps/mobile/src/app/(tabs)/index.tsx",
      "apps/mobile/src/components/AgentsHubV3.tsx",
      "apps/mobile/src/app/(tabs)/devices.tsx",
      "apps/mobile/src/app/(tabs)/settings.tsx",
    ]) {
      const src = readRepo(file);
      assert.match(
        src,
        /computeV3TabBarMetrics/,
        `B-380-OCC-05: ${file} must compute V3 floating tab bar offset/clearance via computeV3TabBarMetrics(insets.bottom)`,
      );
    }

    const chatSrc = readRepo("apps/mobile/src/components/chat.tsx");
    const endedIdx = chatSrc.indexOf("终端会话已退出，旧记录已清空");
    assert.notEqual(endedIdx, -1, "chat.tsx must retain ended-session recovery banner");
    const bannerWindow = chatSrc.slice(Math.max(0, endedIdx - 600), endedIdx + 50);
    assert.equal(
      /position:\s*["']absolute["']/.test(bannerWindow),
      false,
      "B-380-OCC-05: chat.tsx ended-session banner must sit in normal document flow instead of position:'absolute' over chat messages",
    );
  });
});
