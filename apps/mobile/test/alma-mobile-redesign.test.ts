/**
 * Regression, property-based & asset-integrity test suite for the Alma-inspired
 * architectural monochrome Mobile UI redesign & monochrome Xiaoyang brand icon.
 *
 * Run from `apps/mobile`:
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test test/alma-mobile-redesign.test.ts
 *   pnpm test
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, AgentStatus, AssistantItem, Device, Reminder } from "@herdr-pocket/protocol";
import type { Palette } from "../src/theme/tokens.ts";
import { contrast } from "../src/lib/ansi.ts";
import { MOBILE_BUILTIN_THEME_JSON } from "../src/lib/themePresets.ts";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface LoadHookResult {
  format: string;
  source: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
    load: (
      url: string,
      context: Record<string, unknown>,
      nextLoad: (u: string, ctx: Record<string, unknown>) => LoadHookResult,
    ) => LoadHookResult;
  }) => void;
}

const HOOK_KEY = "__hpAlmaMobileRedesignShimsInstalled";

async function ensureShims(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;

  const modSpec = "node:module";
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
  const { existsSync } = (await import(fsSpec)) as { existsSync: (p: string) => boolean };
  const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

  const virtualModules = new Map<string, string>([
    ["react-native-reanimated", `export const Easing = { bezier: () => (t) => t };`],
  ]);

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (virtualModules.has(specifier)) {
        return { url: `virtual-alma:${specifier}`, shortCircuit: true };
      }
      if (specifier === "@herdr-pocket/protocol") {
        return nextResolve(protoUrl, context);
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL
      ) {
        const base = new URL(specifier, context.parentURL);
        for (const ext of [".ts", ".tsx"]) {
          const candidate = new URL(base.href + ext);
          if (existsSync(fileURLToPath(candidate))) {
            return nextResolve(candidate.href, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.startsWith("virtual-alma:")) {
        const key = url.slice("virtual-alma:".length);
        return { format: "module", source: virtualModules.get(key)!, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

await ensureShims();

const tokensMod = (await import("../src/theme/tokens.ts")) as typeof import("../src/theme/tokens.ts");
const almaMod = (await import("../src/lib/almaMobile.ts")) as typeof import("../src/lib/almaMobile.ts");

const fsSpec = "node:fs";
const pathSpec = "node:path";
const urlSpec = "node:url";
const fsMod = (await import(fsSpec)) as {
  existsSync: (p: string) => boolean;
  readFileSync: (p: string, enc?: string) => string | Uint8Array;
};
const pathMod = (await import(pathSpec)) as {
  resolve: (...parts: string[]) => string;
  join: (...parts: string[]) => string;
};
const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };

const MOBILE_ROOT = pathMod.resolve(fileURLToPath(new URL("..", import.meta.url)));

function readMobileText(rel: string): string {
  return fsMod.readFileSync(pathMod.join(MOBILE_ROOT, rel), "utf8") as string;
}

function readPngDimensions(rel: string): { width: number; height: number } {
  const abs = pathMod.join(MOBILE_ROOT, rel);
  assert.equal(fsMod.existsSync(abs), true, `Missing required asset: ${rel}`);
  const bytes = fsMod.readFileSync(abs) as Uint8Array;
  assert.ok(bytes.length >= 24, `${rel} is too small to be a valid PNG`);
  // PNG magic header: 89 50 4E 47 0D 0A 1A 0A
  assert.equal(bytes[0], 0x89, `${rel} invalid PNG byte 0`);
  assert.equal(bytes[1], 0x50, `${rel} invalid PNG byte 1`);
  assert.equal(bytes[2], 0x4e, `${rel} invalid PNG byte 2`);
  assert.equal(bytes[3], 0x47, `${rel} invalid PNG byte 3`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    width: view.getUint32(16, false),
    height: view.getUint32(20, false),
  };
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeDevice(id: string, online = true, name = id): Device {
  return { id, name, kind: "host", online, createdAt: 1, lastSeenAt: 1 };
}

function makeAgent(overrides: Partial<Agent> & { key: string; deviceId: string }): Agent {
  return {
    source: "hc",
    localId: overrides.key,
    harness: "claude",
    status: "idle",
    isShell: false,
    updatedAt: 1000,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. Alma Monochrome Palette & WCAG >= 4.5 Contrast across all 12 themes
// ---------------------------------------------------------------------------

test("Alma palette tokens preserve monochrome defaults and guarantee WCAG >= 4.5 contrast in light & dark across all 12 themes", () => {
  const light = tokensMod.makePalette(false);
  const dark = tokensMod.makePalette(true);

  assert.equal(light.primary, "#18181B");
  assert.equal(light.onPrimary, "#FFFFFF");
  assert.equal(light.ink, "#111214");
  assert.equal(light.muted, "#686D78");
  assert.equal(light.almaDotBlocked, "#D97706");
  assert.equal(light.almaDotDone, "#059669");

  assert.equal(dark.page, "#0E0F12");
  assert.equal(dark.surface, "#16171C");
  assert.equal(dark.ink, "#F4F5F8");
  assert.equal(dark.onPrimary, "#0E0F12");

  const HEX6 = /^#[0-9A-Fa-f]{6}$/;
  const checkPalette = (pal: Palette, label: string, checkPrimaryPair: boolean) => {
    for (const field of [
      "almaDotBlocked",
      "almaDotWorking",
      "almaDotDone",
      "almaBlockedText",
      "almaDoneText",
      "almaWorkingText",
    ] as const) {
      assert.ok(HEX6.test(pal[field]), `${label}.${field} must be valid 6-digit hex, got ${pal[field]}`);
    }
    const surf = pal.surface.slice(0, 7);
    assert.ok(contrast(pal.almaBlockedText, surf) >= 4.5, `${label} almaBlockedText contrast < 4.5`);
    assert.ok(contrast(pal.almaDoneText, surf) >= 4.5, `${label} almaDoneText contrast < 4.5`);
    assert.ok(contrast(pal.almaWorkingText, surf) >= 4.5, `${label} almaWorkingText contrast < 4.5`);
    assert.ok(contrast(pal.ink.slice(0, 7), surf) >= 4.5, `${label} ink on surface contrast < 4.5`);
    if (checkPrimaryPair) {
      assert.ok(contrast(pal.muted.slice(0, 7), surf) >= 4.5, `${label} muted on surface contrast < 4.5`);
      assert.ok(contrast(pal.onPrimary.slice(0, 7), pal.primary.slice(0, 7)) >= 4.5, `${label} onPrimary on primary contrast < 4.5`);
    }
  };

  checkPalette(light, "default/light", true);
  checkPalette(dark, "default/dark", true);

  for (const raw of MOBILE_BUILTIN_THEME_JSON) {
    const pack = raw as Parameters<typeof tokensMod.makePalette>[1];
    const id = (raw as { id: string }).id;
    const isDefaultMono = id === "minimal-white";
    checkPalette(tokensMod.makePalette(false, pack), `${id}/light`, isDefaultMono);
    checkPalette(tokensMod.makePalette(true, pack), `${id}/dark`, isDefaultMono);
  }
});

// ---------------------------------------------------------------------------
// 2. Monochrome Ink Brand Icons & app.json Splash/Adaptive Background
// ---------------------------------------------------------------------------

test("Full-color pure-white Xiaoyang brand icons exist with valid PNG dimensions and app.json uses pure white/obsidian backgrounds", () => {
  const expectedDims: Array<[string, number, number]> = [
    ["assets/icon.png", 1024, 1024],
    ["assets/brand/icon-1024.png", 1024, 1024],
    ["assets/brand/adaptive-foreground.png", 1024, 1024],
    ["assets/brand/logo.png", 1024, 1024],
    ["assets/splash-icon.png", 1024, 1024],
    ["assets/android-icon-foreground.png", 512, 512],
    ["assets/android-icon-background.png", 512, 512],
    ["assets/android-icon-monochrome.png", 432, 432],
    ["assets/favicon.png", 48, 48],
  ];
  for (const [rel, w, h] of expectedDims) {
    const dims = readPngDimensions(rel);
    assert.deepEqual(dims, { width: w, height: h }, `${rel} expected ${w}x${h}, got ${dims.width}x${dims.height}`);
  }

  const appJson = JSON.parse(readMobileText("app.json")) as {
    expo: {
      backgroundColor: string;
      android: { adaptiveIcon: { backgroundColor: string } };
      plugins: Array<string | [string, Record<string, unknown>]>;
    };
  };
  assert.equal(appJson.expo.backgroundColor, "#FFFFFF");
  assert.equal(appJson.expo.android.adaptiveIcon.backgroundColor, "#FFFFFF");
  const splashEntry = appJson.expo.plugins.find(
    (entry) => Array.isArray(entry) && entry[0] === "expo-splash-screen",
  ) as [string, { backgroundColor: string; dark: { backgroundColor: string } }] | undefined;
  assert.ok(splashEntry, "expo-splash-screen plugin must be configured");
  assert.equal(splashEntry[1].backgroundColor, "#FFFFFF");
  assert.equal(splashEntry[1].dark.backgroundColor, "#0E0F12");
});

// ---------------------------------------------------------------------------
// 3. Alma Pure Helpers: Today Digest, Space Pills, Routines & PBT
// ---------------------------------------------------------------------------

test("formatAlmaTodayDate, formatAlmaTimePeriod, buildAlmaSpacePills, summarizeTodayDigest, and sortAlmaRoutines behave deterministically", () => {
  // Date formatting across known calendar dates
  const mon = new Date(2026, 11, 14, 10, 30).getTime(); // Mon Dec 14 2026
  const sun = new Date(2026, 11, 13, 15, 0).getTime(); // Sun Dec 13 2026
  assert.equal(almaMod.formatAlmaTodayDate(mon).dateLabel, "周一, 12月14日");
  assert.equal(almaMod.formatAlmaTodayDate(sun).dateLabel, "周日, 12月13日");
  assert.ok(almaMod.formatAlmaTodayDate(Number.NaN).dateLabel.includes("周"));

  // Period classification
  const baseNoon = new Date(2026, 11, 14, 15, 0).getTime();
  assert.equal(almaMod.formatAlmaTimePeriod(new Date(2026, 11, 14, 9, 15).getTime(), baseNoon), "上午");
  assert.equal(almaMod.formatAlmaTimePeriod(new Date(2026, 11, 14, 14, 0).getTime(), baseNoon), "下午");
  assert.equal(almaMod.formatAlmaTimePeriod(new Date(2026, 11, 14, 21, 0).getTime(), baseNoon), "晚间");
  assert.equal(almaMod.formatAlmaTimePeriod(new Date(2026, 11, 13, 20, 0).getTime(), baseNoon), "昨天");
  assert.equal(almaMod.formatAlmaTimePeriod(new Date(2026, 11, 10, 12, 0).getTime(), baseNoon), "更早");

  // Space pills: blocked first, then working (including subagentsWorking promotion), then done/neutral
  const devices: Record<string, Device> = {
    h1: makeDevice("h1", true, "Mac Studio"),
    h2: makeDevice("h2", false, "Linux Offline"),
  };
  const agents: Agent[] = [
    makeAgent({ key: "a1", deviceId: "h1", where: "website / 1", status: "done", updatedAt: 5000 }),
    makeAgent({ key: "a2", deviceId: "h1", where: "alma / 1", status: "blocked", updatedAt: 4000 }),
    makeAgent({ key: "a3", deviceId: "h1", where: "magpie / 1", status: "done", subagents: 2, subagentsWorking: 1, updatedAt: 6000 }),
    makeAgent({ key: "a4", deviceId: "h2", where: "offline-proj / 1", status: "blocked", updatedAt: 7000 }),
    makeAgent({ key: "a5", deviceId: "h1", where: "alma / 2", status: "idle", isShell: true, updatedAt: 8000 }),
  ];

  const pills = almaMod.buildAlmaSpacePills(
    agents.filter((a) => !a.isShell),
    (a) => Boolean(devices[a.deviceId]?.online),
  );
  assert.deepEqual(
    pills.map((x) => [x.name, x.tone]),
    [
      ["alma", "blocked"],
      ["magpie", "working"],
      ["website", "done"],
      ["offline-proj", "neutral"],
    ],
  );

  // Today digest: combines blocked agents + pending actions, promotes working subagents, excludes shells
  const items: AssistantItem[] = [
    {
      id: "act-1",
      ts: 9000,
      role: "assistant",
      text: "confirm send",
      action: { id: "x1", kind: "send", summary: "确认发版", state: "pending", createdAt: 9000 },
    },
    {
      id: "not-1",
      ts: 8500,
      role: "notice",
      text: "done",
      notice: { id: "n1", ts: 8500, kind: "done", verdict: "ok", title: "构建完成", body: "全部测试通过" },
    },
  ];
  const reminders: Reminder[] = [
    { id: "r-watch", text: "盯着部署", agent: "a3", until: "finished", createdAt: 1000 },
    { id: "r-late", text: "晚点检查", dueAt: 20_000, createdAt: 1001 },
    { id: "r-soon", text: "十分钟后看结果", dueAt: 10_000, createdAt: 1002 },
  ];

  const digest = almaMod.summarizeTodayDigest({ agents, devices, items, reminders });
  assert.equal(digest.counts.blockedAgents, 1);
  assert.equal(digest.counts.pendingActions, 1);
  assert.equal(digest.counts.needsYou, 2);
  assert.equal(digest.counts.working, 1);
  assert.equal(digest.counts.done, 1);
  assert.equal(digest.counts.quiet, 1); // offline a4
  assert.equal(digest.counts.notices, 1);
  assert.equal(digest.counts.routines, 3);
  assert.equal(digest.summaryLine, "2 待处理 · 1 已完成 · 1 进行中");

  // Routines sort: soonest dueAt first, watcher-only last
  const sorted = almaMod.sortAlmaRoutines(reminders);
  assert.deepEqual(
    sorted.map((r) => r.id),
    ["r-soon", "r-late", "r-watch"],
  );
});

test("500-trial seeded PBT: summarizeTodayDigest partitions every non-shell agent without loss or duplication", () => {
  const rng = mulberry32(0xa1aa_0326);
  const statuses: AgentStatus[] = ["blocked", "working", "done", "idle", "unknown"];

  for (let trial = 0; trial < 500; trial++) {
    const devices: Record<string, Device> = {
      d1: makeDevice("d1", rng() > 0.25),
      d2: makeDevice("d2", rng() > 0.4),
    };
    const n = Math.floor(rng() * 14);
    const agents: Agent[] = [];
    let nonShellCount = 0;
    for (let i = 0; i < n; i++) {
      const isShell = rng() < 0.2;
      if (!isShell) nonShellCount += 1;
      agents.push(
        makeAgent({
          key: `t${trial}-a${i}`,
          deviceId: rng() < 0.5 ? "d1" : "d2",
          where: rng() < 0.7 ? `sp-${i % 4} / 1` : undefined,
          status: statuses[Math.floor(rng() * statuses.length)]!,
          subagentsWorking: rng() < 0.2 ? 1 : 0,
          isShell,
          updatedAt: Math.floor(rng() * 100_000),
        }),
      );
    }
    const digest = almaMod.summarizeTodayDigest({ agents, devices, items: [], reminders: [] });
    const partitioned = [
      ...digest.blockedAgents,
      ...digest.workingAgents,
      ...digest.doneAgents,
      ...digest.quietAgents,
    ];
    assert.equal(partitioned.length, nonShellCount, `trial ${trial}: total partitioned count mismatch`);
    assert.equal(new Set(partitioned.map((a) => a.key)).size, nonShellCount, `trial ${trial}: duplicate agent in digest`);
    assert.ok(digest.summaryLine.length > 0, `trial ${trial}: summaryLine must never be empty`);
  }
});

// ---------------------------------------------------------------------------
// 4. Structural Guardrails on Redesigned Alma Screens
// ---------------------------------------------------------------------------

test("Alma redesigned screens wire MobileLivingCompanion, 对话|今日|日历 switcher, hairline Agents list, top-anchored search, and contain ZERO emojis or legacy pink chrome", () => {
  const indexSrc = readMobileText("src/app/(tabs)/index.tsx");
  const agentsTabSrc = readMobileText("src/app/(tabs)/agents.tsx");
  const agentsCompSrc = readMobileText("src/components/agents.tsx");
  const agentsV3Src = readMobileText("src/components/AgentsHubV3.tsx");
  const mascotSrc = readMobileText("src/components/Mascot.tsx");
  const almaLibSrc = readMobileText("src/lib/almaMobile.ts");

  // 1. Unified full-color brand avatar export in Mascot.tsx (retired xiaoyang-mono.png removed)
  assert.match(mascotSrc, /export const XiaoyangMonoAvatar\b/);
  assert.match(mascotSrc, /assets\/brand\/logo\.png/);
  assert.equal(mascotSrc.includes("xiaoyang-mono.png"), false);

  // 2. Editorial header + 3-segment switcher (对话 | 今日 | 日历) in index.tsx
  assert.deepEqual(
    almaMod.ASSISTANT_SEGMENTS.map((s) => s.label),
    ["对话", "今日", "日历"],
  );
  assert.match(indexSrc, /<MobileLivingCompanion\b/);
  assert.match(indexSrc, /ASSISTANT_SEGMENTS/);
  assert.match(indexSrc, /function AlmaTodayView\b/);
  assert.match(indexSrc, /<MobileCalendarTab\b/);
  assert.match(indexSrc, /<RemindersSheet\b/);

  // 3. Clean Agents Home: hairline dividers, top-anchored PocketSearch, amber 等你处理 (no top space bar / bottom search)
  assert.match(agentsTabSrc, /<PocketSearch\b/);
  assert.match(agentsTabSrc, /StyleSheet\.hairlineWidth/);
  assert.match(agentsCompSrc, /StyleSheet\.hairlineWidth/);
  assert.match(agentsCompSrc, /等你处理/);
  assert.match(agentsV3Src, /<PocketSearch\b/);

  // 4. Zero emoji & zero legacy Sakura/Plum hex literals across all Alma touched files
  const EMOJI_RE = /\p{Extended_Pictographic}/u;
  const FORBIDDEN_HEXES = ["#FEE9F2", "#FF7EA8", "#FFE3EC", "#B8336A", "#1E1A26", "#27212F"];
  for (const [name, src] of [
    ["index.tsx", indexSrc],
    ["agents.tsx", agentsTabSrc],
    ["components/agents.tsx", agentsCompSrc],
    ["AgentsHubV3.tsx", agentsV3Src],
    ["almaMobile.ts", almaLibSrc],
  ] as const) {
    assert.equal(EMOJI_RE.test(src), false, `${name} must contain ZERO emojis`);
    const upper = src.toUpperCase();
    for (const hex of FORBIDDEN_HEXES) {
      assert.equal(upper.includes(hex), false, `${name} must not contain legacy pink/plum hex ${hex}`);
    }
  }
});

// ---------------------------------------------------------------------------
// 5. Regression: Assistant Composer Draft Survives Segment Switches (QA #67)
// ---------------------------------------------------------------------------

test("Assistant composer draft survives Chat -> Today -> Chat and Chat -> Routines -> Chat, clears on confirmed send & new chat", () => {
  // Pure state reducer checks across both segment round-trips
  let st: { segment: "chat" | "today" | "routines"; draft: string } = { segment: "chat", draft: "" };
  st = almaMod.reduceAssistantDraftState(st, { type: "change", text: "Draft67" });
  st = almaMod.reduceAssistantDraftState(st, { type: "switch_segment", segment: "today" });
  assert.equal(st.segment, "today");
  assert.equal(st.draft, "Draft67");
  st = almaMod.reduceAssistantDraftState(st, { type: "switch_segment", segment: "chat" });
  assert.equal(st.draft, "Draft67", "Chat -> Today -> Chat must preserve unsent draft");

  st = almaMod.reduceAssistantDraftState(st, { type: "change", text: "Keep67" });
  st = almaMod.reduceAssistantDraftState(st, { type: "switch_segment", segment: "routines" });
  st = almaMod.reduceAssistantDraftState(st, { type: "switch_segment", segment: "today" });
  st = almaMod.reduceAssistantDraftState(st, { type: "switch_segment", segment: "chat" });
  assert.equal(st.draft, "Keep67", "Chat -> Routines -> Today -> Chat must preserve unsent draft");

  // Failed send must keep draft intact
  st = almaMod.reduceAssistantDraftState(st, { type: "send_result", sentText: "Keep67", sent: false });
  assert.equal(st.draft, "Keep67");

  // Confirmed send clears matching draft
  st = almaMod.reduceAssistantDraftState(st, { type: "send_result", sentText: "Keep67", sent: true });
  assert.equal(st.draft, "");

  // Confirmed send must not wipe newer text typed while previous send was in flight
  st = almaMod.reduceAssistantDraftState(st, { type: "change", text: "FollowUp67" });
  st = almaMod.reduceAssistantDraftState(st, { type: "send_result", sentText: "Keep67", sent: true });
  assert.equal(st.draft, "FollowUp67");

  // Explicit new-chat clear resets draft
  st = almaMod.reduceAssistantDraftState(st, { type: "new_chat" });
  assert.equal(st.draft, "");

  // Structural verification: draft is isolated in `useAssistantDraft` so segment switches keep unsent drafts without re-rendering message rows
  const indexSrc = readMobileText("src/app/(tabs)/index.tsx");
  assert.match(indexSrc, /useAssistantDraft/);
  assert.match(indexSrc, /useAssistantDraft\.getState\(\)\.applySendResult\(raw,\s*true\)/);
  assert.match(indexSrc, /await clearAssistant\(\);\s*useAssistantDraft\.getState\(\)\.clearDraft\(\);/);

  const composerBody = indexSrc.slice(indexSrc.indexOf("function Composer("));
  assert.doesNotMatch(
    composerBody,
    /useState\(""\)/,
    "Composer must be controlled by AssistantScreen so segment switches never wipe unsent drafts",
  );
});

// ---------------------------------------------------------------------------
// 6. Regression: Narrow/Short Viewport Welcome Bounded Scrollable Layout (QA #67)
// ---------------------------------------------------------------------------

test("Welcome uses bounded scrollable layout and compact metrics on narrow/short phones (320x569dp)", () => {
  const narrow = almaMod.computeAlmaWelcomeLayout(320, 569);
  assert.equal(narrow.compact, true);
  assert.equal(narrow.justify, "flex-start");
  assert.ok(narrow.avatarSize <= 64, "narrow phone avatar must scale down to prevent vertical crowding");

  const standard = almaMod.computeAlmaWelcomeLayout(390, 844);
  assert.equal(standard.compact, false);
  assert.equal(standard.justify, "center");
  assert.ok(standard.avatarSize > narrow.avatarSize);

  const indexSrc = readMobileText("src/app/(tabs)/index.tsx");
  const welcomeStart = indexSrc.indexOf("function Welcome(");
  const welcomeEnd = indexSrc.indexOf("function Thinking(");
  assert.ok(welcomeStart > 0 && welcomeEnd > welcomeStart);
  const welcomeBody = indexSrc.slice(welcomeStart, welcomeEnd);
  assert.match(welcomeBody, /<ScrollView\b/);
  assert.match(welcomeBody, /overflow:\s*"hidden"/);
  assert.match(welcomeBody, /computeAlmaWelcomeLayout\(/);
  assert.match(welcomeBody, /keyboardShouldPersistTaps="handled"/);
});
