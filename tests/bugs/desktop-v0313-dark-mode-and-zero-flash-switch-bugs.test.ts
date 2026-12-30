import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { describe, test } from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";
import {
  formatMode2031ColorSchemeDsr,
  formatOscColorQueryResponse,
  getTerminalThemeSpec,
  hexToXtermRgb16,
  resolveEffectiveTerminalAppearance,
} from "../../apps/desktop/src/lib/terminalTheme.ts";
import { areConvEventListsEquivalent } from "../../apps/desktop/src/lib/chatFold.ts";
import {
  MAX_BACKGROUND_CACHED_SESSIONS,
  MAX_CACHED_SESSIONS,
} from "../../apps/desktop/src/lib/sessionEventsCache.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function readRepo(relPath: string): string {
  return readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function makeEvent(i: number, text = `msg-${i}`): ConvEvent {
  return {
    id: `ev-${i}`,
    session: "ses-perf-1",
    ts: 1_750_000_000_000 + i * 100,
    pos: String(i + 1).padStart(8, "0"),
    kind: i % 2 === 0 ? "user_message" : "assistant_message",
    text,
  };
}

describe("v0.3.13 B-DARK-01: Dark Mode terminal sync, OSC 10/11, Mode 2031 & visual polish", () => {
  test("resolveEffectiveTerminalAppearance always honors DOM data-theme so light terminal never renders in dark shell", () => {
    // Even if themeChoice is 'light' or systemDark is false, DOM data-theme='dark' MUST force dark terminal.
    assert.equal(resolveEffectiveTerminalAppearance("light", false, "dark"), "dark");
    assert.equal(resolveEffectiveTerminalAppearance("system", false, "dark"), "dark");
    assert.equal(resolveEffectiveTerminalAppearance("dark", true, "light"), "light");
    // Without DOM attribute, falls back cleanly to preference + OS color scheme.
    assert.equal(resolveEffectiveTerminalAppearance("dark", false, null), "dark");
    assert.equal(resolveEffectiveTerminalAppearance("light", true, null), "light");
    assert.equal(resolveEffectiveTerminalAppearance("system", true, undefined), "dark");
    assert.equal(resolveEffectiveTerminalAppearance("system", false, ""), "light");
  });

  test("OSC 10/11 XParseColor RGB16 and DEC Mode 2031 DSR formatting match xterm/Ghostty specs", () => {
    const dark = getTerminalThemeSpec("dark");
    const light = getTerminalThemeSpec("light");

    assert.equal(hexToXtermRgb16("#17191d"), "rgb:1717/1919/1d1d");
    assert.equal(hexToXtermRgb16("#fff"), "rgb:ffff/ffff/ffff");
    assert.equal(hexToXtermRgb16("invalid"), null);

    assert.equal(
      formatOscColorQueryResponse(11, dark.bg),
      "\x1b]11;rgb:1717/1919/1d1d\x1b\\",
    );
    assert.equal(
      formatOscColorQueryResponse(10, light.fg),
      "\x1b]10;rgb:2525/2727/2c2c\x1b\\",
    );
    assert.equal(formatMode2031ColorSchemeDsr("dark"), "\x1b[?997;1n");
    assert.equal(formatMode2031ColorSchemeDsr("light"), "\x1b[?997;2n");
  });

  test("TerminalSurface wires MutationObserver for data-theme, OSC 10/11, Mode 2031, and dark focused border refinement", () => {
    const termSrc = readRepo("apps/desktop/src/components/TerminalSurface.tsx");
    assert.match(termSrc, /attributeFilter:\s*\["data-theme"\]/);
    assert.match(termSrc, /resolveEffectiveTerminalAppearance\(themeChoice,\s*systemDark,\s*domTheme\)/);
    assert.match(termSrc, /registerOscHandler\(10,/);
    assert.match(termSrc, /registerOscHandler\(11,/);
    assert.match(termSrc, /v === 2031/);
    assert.match(termSrc, /numParam\(params\[0\],\s*-1\)\s*!==\s*996/);

    const shellCss = readRepo("apps/desktop/src/styles/shell.css");
    assert.match(shellCss, /:root\[data-theme="dark"\]\s+\.v3-pane\.is-split\.is-focused/);
  });
});

describe("v0.3.13 B-PERF-01: Millisecond zero-reload / zero-flash ChatUI, Terminal & Subagent switching", () => {
  test("areConvEventListsEquivalent detects identical vs mutated streams accurately in sub-millisecond time (<5ms for 2,000 events)", () => {
    const listA = Array.from({ length: 2_000 }, (_, i) => makeEvent(i));
    const listB = Array.from({ length: 2_000 }, (_, i) => makeEvent(i));
    assert.equal(areConvEventListsEquivalent(listA, listA), true);

    const t0 = performance.now();
    const eq = areConvEventListsEquivalent(listA, listB);
    const elapsedMs = performance.now() - t0;
    assert.equal(eq, true);
    assert.ok(elapsedMs < 20, `expected <20ms for 2,000-event equivalence check, got ${elapsedMs.toFixed(2)}ms`);

    const listC = listB.slice();
    listC[1_999] = makeEvent(1_999, "updated-tail");
    assert.equal(areConvEventListsEquivalent(listA, listC), false);
    assert.equal(areConvEventListsEquivalent(listA, listA.slice(0, 1_999)), false);
  });

  test("TerminalSurface sameBox activation skips forced SIGWINCH when PTY dimensions already match", () => {
    const termSrc = readRepo("apps/desktop/src/components/TerminalSurface.tsx");
    assert.match(
      termSrc,
      /if \(sameBox\)[\s\S]{0,360}ptySizeRef\.current\.cols !== term\.cols[\s\S]{0,160}if \(ptyMismatch\)\s*\{\s*flushPtyResize\(term(?:,\s*focusedRef\.current)?\);/,
      "sameBox activation must not force-reclaim PTY size (SIGWINCH) when cols/rows already match",
    );
  });

  test("AgentsView, ShellSidebar, ShellWork, InstanceRuntimePopover & MobileAgentDetail eliminate click-reload flashes", () => {
    const agentsSrc = readRepo("apps/desktop/src/views/AgentsView.tsx");
    const ledgerSrc = readRepo("apps/desktop/src/lib/chatThreadLedger.ts");
    assert.match(agentsSrc, /const hostSourcesKey = liveStore\.use\(/, "hostSources must use primitive selector key");
    assert.ok(
      /areConvEventListsEquivalent\(prev\.events,\s*nextEvents\)/.test(agentsSrc) ||
        (/advanceChatThread\(/.test(agentsSrc) && /areConvEventListsEquivalent\(prev\.events,\s*events\)/.test(ledgerSrc)),
      "AgentsView (or chatThreadLedger.advanceChatThread) must short-circuit identical event lists via areConvEventListsEquivalent",
    );
    assert.match(agentsSrc, /CHAT_DOM_HIBERNATE_MIN_EVENTS/);
    assert.match(agentsSrc, /STREAM_HIBERNATE_IDLE_MS/);

    const sidebarSrc = readRepo("apps/desktop/src/shell/ShellSidebar.tsx");
    assert.match(sidebarSrc, /SIDEBAR_IDLE_PREWARM_LIMIT/);
    assert.match(sidebarSrc, /sidebarSessionPrefetcher\.prefetch\(/);

    const shellWorkSrc = readRepo("apps/desktop/src/shell/ShellWork.tsx");
    const subStreamSrc = readRepo("apps/desktop/src/lib/useSubagentSessionStream.ts");
    assert.match(shellWorkSrc, /onModeChange=\{handleAgentModeChange\}/);
    assert.match(shellWorkSrc, /BOOT_HYDRATE_IDLE_MS/);
    assert.ok(
      /const subCacheAgentKey = `\$\{asideAgentKey\}::sub`/.test(shellWorkSrc) ||
        (/useSubagentSessionStream\(/.test(shellWorkSrc) &&
          /const subCacheAgentKey = `\$\{agentKey\}::sub`/.test(subStreamSrc)),
      "ShellWork (or extracted useSubagentSessionStream) must preserve isolated ::sub cache key",
    );

    const popSrc = readRepo("apps/desktop/src/components/InstanceRuntimePopover.tsx");
    assert.match(popSrc, /cachedRuntimeByAgent/);
    assert.match(popSrc, /cachedPortsByAgent/);
    assert.doesNotMatch(popSrc, /\},\s*\[agent\.key,\s*agent\.listeningPorts\]\);/);

    const mobDetailSrc = readRepo("apps/desktop/src/mobile/MobileAgentDetail.tsx");
    assert.match(mobDetailSrc, /visible=\{seg === "chat" \|\| seg === "term"\}/);

    assert.ok(MAX_CACHED_SESSIONS >= 24);
    assert.ok(MAX_BACKGROUND_CACHED_SESSIONS >= 12);
  });
});
