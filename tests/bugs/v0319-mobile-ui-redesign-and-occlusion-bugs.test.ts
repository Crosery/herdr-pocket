/**
 * Permanent deterministic regression, property-based & structural guardrail suite for
 * Mobile UI Redesign & Occlusion Fixes (`IMG_0305` / `IMG_0306` / `IMG_0307`, v0.3.19-beta.2).
 *
 * Companion ledger:
 *   `tests/bugs/v0319-mobile-ui-redesign-and-occlusion-bugs.md`
 *
 * Run standalone from repository root:
 *   node --test tests/bugs/v0319-mobile-ui-redesign-and-occlusion-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;

const HOOK_KEY = "__hpV0319MobileUiRedesignHooksInstalled";
const g = globalThis as Record<string, unknown>;
if (!g[HOOK_KEY]) {
  g[HOOK_KEY] = true;
  const virtualModules = new Map<string, string>([
    ["react-native-reanimated", `export const Easing = { bezier: () => (t) => t };`],
    [
      "@react-native-async-storage/async-storage",
      `export default { async getItem() { return null; }, async setItem() {}, async removeItem() {} };`,
    ],
    ["zustand", `export function create(fn) { return fn; }`],
    ["zustand/middleware", `export const persist = (fn) => fn; export const createJSONStorage = () => undefined;`],
  ]);

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (virtualModules.has(specifier)) {
        return { url: `virtual-v0319:${specifier}`, shortCircuit: true };
      }
      if (specifier === "@herdr-pocket/protocol") {
        return nextResolve(PROTO_URL, context);
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL &&
        !context.parentURL.startsWith("virtual-")
      ) {
        const base = new URL(specifier, context.parentURL);
        for (const ext of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
          const candidate = new URL(base.href + ext);
          if (existsSync(fileURLToPath(candidate))) {
            return nextResolve(candidate.href, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.startsWith("virtual-v0319:")) {
        const key = url.slice("virtual-v0319:".length);
        return { format: "module", source: virtualModules.get(key)!, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

const protocolMod = await import("../../packages/protocol/src/index.ts");
const { MOBILE_BUILTIN_THEME_JSON } = await import("../../apps/mobile/src/lib/themePresets.ts");
const { contrast } = await import("../../apps/mobile/src/lib/ansi.ts");
const { makePalette } = await import("../../apps/mobile/src/theme/tokens.ts");
const {
  MOBILE_CHAT_BOTTOM_CLEARANCE_PX,
  MOBILE_SCROLL_OVERFLOW_EPSILON_PX,
  classifyMobileServerMode,
  resolveMobileAgentStatusKey,
  resolveMobileAgentStatusStyle,
  resolveMobileScrollFabVisibility,
} = await import("../../apps/mobile/src/lib/mobileUiHelpers.ts");

function readRepo(relPath: string): string {
  return readFileSync(path.resolve(REPO_ROOT, relPath), "utf8");
}

function stripCommentsPreserveStrings(source: string): string {
  const out: string[] = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out.push(ch);
      i += 1;
      while (i < n) {
        const c = source[i]!;
        out.push(c);
        i += 1;
        if (c === "\\" && i < n) {
          out.push(source[i]!);
          i += 1;
        } else if (c === quote) {
          break;
        }
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") {
        out.push(" ");
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out.push(" ", " ");
      i += 2;
      while (i < n) {
        if (source[i] === "*" && source[i + 1] === "/") {
          out.push(" ", " ");
          i += 2;
          break;
        }
        out.push(source[i] === "\n" ? "\n" : " ");
        i += 1;
      }
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, "");
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

// ---------------------------------------------------------------------------
// 1. classifyMobileServerMode (IMG_0305)
// ---------------------------------------------------------------------------

describe("B-319-MOB-01: classifyMobileServerMode semantic endpoint classification", () => {
  test("classifies LAN / RFC1918 / IPv6 / Cloudflare / Relay / Demo / None without leaking raw hosts", () => {
    // None
    for (const raw of [null, undefined, "", "   "]) {
      const info = classifyMobileServerMode(raw);
      assert.equal(info.mode, "none");
      assert.equal(info.label, "未连接服务");
    }

    // Demo
    for (const raw of ["mock://demo", "MOCK://preview"]) {
      const info = classifyMobileServerMode(raw);
      assert.equal(info.mode, "demo");
      assert.equal(info.label, "演示模式");
    }

    // LAN / localhost / RFC1918 / link-local / mDNS / IPv6 ULA & mapped IPv4
    const lanSamples = [
      "http://localhost:8787",
      "http://pocket.localhost:8787",
      "http://127.0.0.1:8787",
      "http://10.0.0.5:8787",
      "http://192.168.1.24:8787",
      "http://172.16.0.9:8787",
      "http://172.31.255.1:8787",
      "http://169.254.10.2:8787",
      "http://studio.local:8787",
      "http://mac.lan:8787",
      "http://box.home.arpa:8787",
      "http://[::1]:8787",
      "http://[fd12:3456::1]:8787",
      "http://[fe80::1]:8787",
      "http://[::ffff:192.168.1.10]:8787",
      "http://[::ffff:c0a8:010a]:8787",
      "192.168.50.10:8787",
    ];
    for (const raw of lanSamples) {
      const info = classifyMobileServerMode(raw);
      assert.equal(info.mode, "lan", `Expected LAN for ${raw}, got ${info.mode}`);
      assert.equal(info.label, "局域网服务");
      assert.equal(info.label.includes("192.168"), false);
      assert.equal(info.description.includes("192.168"), false);
    }

    // Cloudflare Tunnel
    const cfSamples = [
      "https://quick-demo.trycloudflare.com",
      "https://edge.cfargotunnel.com/pocket",
      "https://team.cloudflareaccess.com",
      "https://pocket.example.com/?via=cloudflare",
      "https://pocket.example.com/#cf-tunnel",
    ];
    for (const raw of cfSamples) {
      const info = classifyMobileServerMode(raw);
      assert.equal(info.mode, "cloudflare", `Expected cloudflare for ${raw}, got ${info.mode}`);
      assert.equal(info.label, "CF 隧道");
    }

    // Self-hosted public relay (including non-RFC1918 172.15.x / 172.32.x boundary checks)
    const relaySamples = [
      "https://pocket.example.com",
      "https://relay.example.org:8443/pocket",
      "http://172.15.0.1:8787",
      "http://172.32.0.1:8787",
      "http://203.0.113.10:8787",
    ];
    for (const raw of relaySamples) {
      const info = classifyMobileServerMode(raw);
      assert.equal(info.mode, "relay", `Expected relay for ${raw}, got ${info.mode}`);
      assert.equal(info.label, "云端中继");
      assert.equal(info.label.includes("example.com"), false);
      assert.equal(info.description.includes("example.com"), false);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. resolveMobileAgentStatusStyle & resolveMobileAgentStatusKey (IMG_0306)
// ---------------------------------------------------------------------------

describe("B-319-MOB-02: Semantic agent status colors across all 12 themes (light & dark)", () => {
  test("error uses red/crimson token (NEVER blue or pure black dot) and all states meet WCAG AA >= 4.5:1", () => {
    assert.equal(resolveMobileAgentStatusKey({ status: "blocked", errored: true }, true), "error");
    assert.equal(resolveMobileAgentStatusKey({ status: "idle", errored: true }, true), "error");
    assert.equal(resolveMobileAgentStatusKey({ status: "working", errored: false }, false), "offline");
    assert.equal(resolveMobileAgentStatusKey({ status: "blocked", errored: false }, true), "blocked");
    assert.equal(resolveMobileAgentStatusKey({ status: "idle", subagentsWorking: 2 }, true), "working");
    assert.equal(resolveMobileAgentStatusKey({ status: "done" }, true), "done");
    assert.equal(resolveMobileAgentStatusKey({ status: "idle" }, true), "idle");

    const statuses = ["error", "blocked", "working", "done", "idle", "offline"] as const;

    for (const pack of MOBILE_BUILTIN_THEME_JSON) {
      for (const dark of [false, true]) {
        const pal = makePalette(dark, pack);
        const mode = dark ? "dark" : "light";

        const errStyle = resolveMobileAgentStatusStyle("error", pal);
        assert.equal(errStyle.tone, "error");
        assert.equal(errStyle.dot, pal.error, `${pack.id}/${mode}: error dot must use pal.error`);
        assert.equal(errStyle.bg, pal.errorContainer, `${pack.id}/${mode}: error bg must use pal.errorContainer`);
        assert.notEqual(errStyle.dot.toLowerCase(), "#000000", `${pack.id}/${mode}: error dot must never be pure black`);
        assert.notEqual(errStyle.dot.toLowerCase(), "#18181b", `${pack.id}/${mode}: error dot must never be minimal-white near-black primary`);
        assert.notEqual(errStyle.fg, pal.accentText, `${pack.id}/${mode}: error fg must never use bright blue accentText`);
        const [er, eg, eb] = parseHexRgb(errStyle.dot);
        assert.ok(er > eb && er > eg, `${pack.id}/${mode}: error dot ${errStyle.dot} must be red/crimson-dominant`);

        const blockedStyle = resolveMobileAgentStatusStyle("blocked", pal);
        assert.equal(blockedStyle.dot, pal.warn);
        assert.equal(blockedStyle.bg, pal.warnContainer);
        assert.notEqual(blockedStyle.dot.toLowerCase(), "#18181b", `${pack.id}/${mode}: blocked dot must never be solid near-black primary`);

        const workingStyle = resolveMobileAgentStatusStyle("working", pal);
        assert.equal(workingStyle.dot, pal.sky);
        assert.equal(workingStyle.bg, pal.skyContainer);

        const doneStyle = resolveMobileAgentStatusStyle("done", pal);
        assert.equal(doneStyle.dot, pal.muted);
        assert.equal(doneStyle.bg, pal.idleContainer);

        const idleStyle = resolveMobileAgentStatusStyle("idle", pal);
        assert.equal(idleStyle.dot, pal.idle);
        assert.equal(idleStyle.bg, pal.idleContainer);

        for (const st of statuses) {
          const resolved = resolveMobileAgentStatusStyle(st, pal);
          const ratio = contrast(resolved.fg, resolved.bg);
          assert.ok(
            ratio >= 4.5,
            `${pack.id}/${mode} status=${st} (${resolved.fg} on ${resolved.bg}) contrast ${ratio.toFixed(2)} < 4.5`,
          );
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 3. resolveMobileScrollFabVisibility + 1,000-case seeded PBT (IMG_0307)
// ---------------------------------------------------------------------------

describe("B-319-MOB-03: Floating scroll ↑/↓ visibility across all boundary states & 1,000 seeded trials", () => {
  test("exact boundary cases hide ↓ at bottom, hide ↑ at top, and hide both when content fits in viewport", () => {
    // Short / fitting content
    assert.deepEqual(
      resolveMobileScrollFabVisibility({ isAtTop: false, isAtBottom: false, contentHeight: 400, viewportHeight: 600 }),
      { showTop: false, showBottom: false, showAny: false },
    );
    assert.deepEqual(
      resolveMobileScrollFabVisibility({
        isAtTop: false,
        isAtBottom: false,
        contentHeight: 600 + MOBILE_SCROLL_OVERFLOW_EPSILON_PX,
        viewportHeight: 600,
      }),
      { showTop: false, showBottom: false, showAny: false },
    );
    // Unmeasured / invalid dimensions
    for (const bad of [
      { contentHeight: 0, viewportHeight: 600 },
      { contentHeight: 1200, viewportHeight: 0 },
      { contentHeight: -100, viewportHeight: 600 },
      { contentHeight: Number.NaN, viewportHeight: 600 },
      { contentHeight: Number.POSITIVE_INFINITY, viewportHeight: 600 },
    ]) {
      assert.deepEqual(
        resolveMobileScrollFabVisibility({ isAtTop: false, isAtBottom: false, ...bad }),
        { showTop: false, showBottom: false, showAny: false },
      );
    }

    // Long content at bottom -> hide ↓, show ↑
    assert.deepEqual(
      resolveMobileScrollFabVisibility({ isAtTop: false, isAtBottom: true, contentHeight: 2400, viewportHeight: 640 }),
      { showTop: true, showBottom: false, showAny: true },
    );

    // Long content at top -> hide ↑, show ↓
    assert.deepEqual(
      resolveMobileScrollFabVisibility({ isAtTop: true, isAtBottom: false, contentHeight: 2400, viewportHeight: 640 }),
      { showTop: false, showBottom: true, showAny: true },
    );

    // Long content in middle -> show both ↑ and ↓
    assert.deepEqual(
      resolveMobileScrollFabVisibility({ isAtTop: false, isAtBottom: false, contentHeight: 2400, viewportHeight: 640 }),
      { showTop: true, showBottom: true, showAny: true },
    );

    // Degenerate both-at-edges -> hide both
    assert.deepEqual(
      resolveMobileScrollFabVisibility({ isAtTop: true, isAtBottom: true, contentHeight: 2400, viewportHeight: 640 }),
      { showTop: false, showBottom: false, showAny: false },
    );
  });

  test("1,000-step deterministic Mulberry32 property-based sweep enforces visibility invariants", () => {
    const rng = mulberry32(0x0319_fabb);
    for (let i = 0; i < 1000; i += 1) {
      const viewportHeight = Math.floor(rng() * 1200) - 50;
      const contentHeight = Math.floor(rng() * 4000) - 50;
      const isAtTop = rng() < 0.4;
      const isAtBottom = rng() < 0.4;
      const res = resolveMobileScrollFabVisibility({ isAtTop, isAtBottom, contentHeight, viewportHeight });

      const fits = viewportHeight <= 0 || contentHeight <= 0 || contentHeight <= viewportHeight + MOBILE_SCROLL_OVERFLOW_EPSILON_PX;
      if (fits) {
        assert.equal(res.showTop, false, `step ${i}: showTop must be false when content fits`);
        assert.equal(res.showBottom, false, `step ${i}: showBottom must be false when content fits`);
      }
      if (isAtTop) assert.equal(res.showTop, false, `step ${i}: showTop must be false at top`);
      if (isAtBottom) assert.equal(res.showBottom, false, `step ${i}: showBottom must be false at bottom`);
      assert.equal(res.showAny, res.showTop || res.showBottom, `step ${i}: showAny must equal showTop || showBottom`);
    }
    assert.ok(MOBILE_CHAT_BOTTOM_CLEARANCE_PX >= 44, "bottom clearance must clear compact 32px scroll capsule + gap");
  });
});

// ---------------------------------------------------------------------------
// 4. Multi-Host Quotas Protocol Integration Sanity
// ---------------------------------------------------------------------------

describe("B-319-MOB-04: Multi-host quotas aggregation contract for Mobile Settings", () => {
  test("aggregateMultiHostQuotas merges two online hosts cleanly with low-quota threshold alerts", () => {
    const now = 1_796_700_000_000;
    const agg = protocolMod.aggregateMultiHostQuotas(
      [
        {
          hostId: "host-a",
          hostName: "MacBook Pro",
          updatedAt: now,
          quotas: [
            { provider: "anthropic", source: "claude", account: "cl***@example.com", label: "5h", usedPct: 86, windowMinutes: 300, resetAt: now + 3_600_000 },
          ],
          accounts: [
            { id: "claude:a", provider: "anthropic", source: "claude", account: "cl***@example.com", plan: "Max", status: "ok", quotaCount: 1 },
          ],
        },
        {
          hostId: "host-b",
          hostName: "Linux Dev",
          updatedAt: now,
          quotas: [
            { provider: "copilot", source: "copilot", account: "gh***@example.com", label: "30d", usedPct: 22, windowMinutes: 43_200, resetAt: now + 86_400_000 },
          ],
          accounts: [
            { id: "copilot:b", provider: "copilot", source: "copilot", account: "gh***@example.com", plan: "Pro", status: "ok", quotaCount: 1 },
          ],
        },
      ],
      { warnRemainingPct: 20, nowMs: now },
    );

    assert.equal(agg.hosts.length, 2);
    assert.equal(agg.groups.length, 2);
    assert.equal(agg.accounts.length, 2);
    assert.equal(agg.alerts.length, 1, "14% remaining must trigger low-quota alert at <= 20% threshold");
  });
});

// ---------------------------------------------------------------------------
// 5. Structural & Design-Rule Guardrails across all modified/new mobile files
// ---------------------------------------------------------------------------

describe("B-319-MOB-05: Structural & UI-component-rule guardrails across all redesigned Mobile files", () => {
  const TARGET_FILES = [
    "apps/mobile/src/app/(tabs)/_layout.tsx",
    "apps/mobile/src/app/(tabs)/settings.tsx",
    "apps/mobile/src/components/AgentsHubV3.tsx",
    "apps/mobile/src/components/chat.tsx",
    "apps/mobile/src/components/subagents.tsx",
    "apps/mobile/src/components/md.tsx",
    "apps/mobile/src/app/agent/[key].tsx",
    "apps/mobile/src/lib/mobileUiHelpers.ts",
    "apps/mobile/src/lib/mobileQuotaPrefs.ts",
    "apps/mobile/src/components/MobileQuotasModal.tsx",
  ];

  test("IMG_0305: V3 floating tab bar has opaque bottom safe-area backdrop tray and refined Agents corner badge", () => {
    const layoutSrc = stripCommentsPreserveStrings(readRepo("apps/mobile/src/app/(tabs)/_layout.tsx"));
    assert.match(layoutSrc, /function V3TabBarWithBackdrop/, "_layout.tsx must define V3TabBarWithBackdrop");
    assert.match(layoutSrc, /position:\s*["']absolute["'][\s\S]{0,160}bottom:\s*0[\s\S]{0,200}backgroundColor:\s*p\.page/, "V3TabBarWithBackdrop must anchor solidly to bottom: 0 with opaque p.page background");
    assert.match(layoutSrc, /tabBar=\{mobileUiV3\s*\?\s*\(props\)\s*=>\s*<V3TabBarWithBackdrop/, "_layout.tsx must mount V3TabBarWithBackdrop in V3 mode");
    assert.equal(/\btabBarBadge\b/.test(layoutSrc), false, "_layout.tsx must replace overlapping React Navigation tabBarBadge with refined TabIcon corner badge");
    assert.match(layoutSrc, /backgroundColor:\s*p\.primary[\s\S]{0,120}borderColor:\s*p\.surface[\s\S]{0,200}color:\s*p\.onPrimary/, "TabIcon badge must use semantic p.primary / p.onPrimary / p.surface tokens");
  });

  test("IMG_0305: Settings top card removes Bow/fonts.cute/LinearGradient/raw domain, moves v3 toggle lower, refines ThemeTile, and wires 订阅与额度", () => {
    const settingsSrc = stripCommentsPreserveStrings(readRepo("apps/mobile/src/app/(tabs)/settings.tsx"));
    const quotasModalSrc = stripCommentsPreserveStrings(readRepo("apps/mobile/src/components/MobileQuotasModal.tsx"));

    assert.equal(/<Bow\b/.test(settingsSrc), false, "settings.tsx must remove oversized cartoon <Bow />");
    assert.equal(/fonts\.cute/.test(settingsSrc), false, "settings.tsx must remove quirky fonts.cute headings");
    assert.equal(/LinearGradient/.test(settingsSrc), false, "settings.tsx must remove blue-gray LinearGradient card background");
    assert.equal(/\(server \?\? ""\)\.replace\(\/\^https\?:\\\/\\\//.test(settingsSrc), false, "settings.tsx must not render raw server domain strings in the device card");
    assert.match(settingsSrc, /export\s*\{\s*classifyMobileServerMode\s*\}/, "settings.tsx must export classifyMobileServerMode");
    assert.match(settingsSrc, /classifyMobileServerMode\(server\)/, "settings.tsx must classify server mode semantically");

    // Appearance section must not lead with MobileUiV3Row
    const appearanceIdx = settingsSrc.indexOf('<SectionHeader title="外观"');
    const quotasIdx = settingsSrc.indexOf('<SectionHeader title="订阅与额度"');
    const v3RowUseIdx = settingsSrc.indexOf("<MobileUiV3Row />");
    assert.ok(appearanceIdx > 0 && quotasIdx > appearanceIdx, "settings.tsx must include 订阅与额度 section");
    assert.ok(v3RowUseIdx > quotasIdx, "MobileUiV3Row must move below primary sections into secondary experimental section");

    // ThemeTile refined 1.5px border (no chunky 2/2.5px border)
    const themeTileSlice = settingsSrc.slice(settingsSrc.indexOf("function ThemeTile"));
    assert.match(themeTileSlice, /borderWidth:\s*1\.5/, "ThemeTile must use sleek 1.5px accent border");
    assert.equal(/borderWidth:\s*2(?:\.5)?\b/.test(themeTileSlice), false, "ThemeTile must remove chunky 2px/2.5px thick borders");

    // Multi-host quotas wiring
    assert.match(quotasModalSrc, /aggregateMultiHostQuotas/, "MobileQuotasModal must aggregate via aggregateMultiHostQuotas");
    assert.match(quotasModalSrc, /["']host\.quotas["']/, "MobileQuotasModal must query host.quotas RPC across online hosts");
    assert.match(quotasModalSrc, /QUOTA_ALERT_THRESHOLD_OPTIONS/, "MobileQuotasModal must render 10%/20%/30% alert threshold pills");
  });

  test("IMG_0306: AgentsHubV3 uses resolveMobileAgentStatusStyle and clean 2-row card layout while keeping protected contracts", () => {
    const hubSrc = stripCommentsPreserveStrings(readRepo("apps/mobile/src/components/AgentsHubV3.tsx"));
    assert.match(hubSrc, /export\s*\{\s*resolveMobileAgentStatusStyle\s*\}/, "AgentsHubV3 must export resolveMobileAgentStatusStyle");
    assert.match(hubSrc, /resolveMobileAgentStatusKey\(agent,\s*online\)/, "AgentsHubV3 must resolve semantic status key (prioritizing error)");
    assert.match(hubSrc, /resolveMobileAgentStatusStyle\(statusKey,\s*p\)/, "AgentsHubV3 must apply semantic theme-token styling");
    assert.match(hubSrc, /backgroundColor:\s*statusStyle\.dot/, "Avatar status dot must use statusStyle.dot");
    assert.match(hubSrc, /Keyboard\.dismiss\(\)/, "AgentsHubV3 must retain Keyboard.dismiss()");
    assert.equal(/<ScrollView\s+horizontal[\s\S]{0,600}全部电脑/.test(hubSrc), false, "AgentsHubV3 must have zero horizontal host filter chip bar");
  });

  test("IMG_0307: MobileTodoChecklistCard, subagents todos, scroll FABs, V3 header switcher pill, and softened inline code chips", () => {
    const chatSrc = stripCommentsPreserveStrings(readRepo("apps/mobile/src/components/chat.tsx"));
    const subagentsSrc = stripCommentsPreserveStrings(readRepo("apps/mobile/src/components/subagents.tsx"));
    const mdSrc = stripCommentsPreserveStrings(readRepo("apps/mobile/src/components/md.tsx"));
    const agentKeySrc = stripCommentsPreserveStrings(readRepo("apps/mobile/src/app/agent/[key].tsx"));

    // MobileTodoChecklistCard in chat.tsx
    const todoStart = chatSrc.indexOf("const MobileTodoChecklistCard = memo(");
    const todoEnd = chatSrc.indexOf("const StreamingElapsed = memo(", todoStart);
    assert.ok(todoStart > 0 && todoEnd > todoStart);
    const todoCardSrc = chatSrc.slice(todoStart, todoEnd);
    assert.equal(/marginLeft:\s*26/.test(todoCardSrc), false, "MobileTodoChecklistCard must remove awkward marginLeft: 26 indent");
    assert.equal(/line-through/.test(todoCardSrc), false, "MobileTodoChecklistCard must remove heavy strikethrough on completed items");
    assert.match(todoCardSrc, /useState\(false\)/, "MobileTodoChecklistCard must support collapsible toggle state");
    assert.match(todoCardSrc, /height:\s*3/, "MobileTodoChecklistCard must include sleek 3px progress bar");
    assert.match(todoCardSrc, /borderLeftWidth:\s*item\.active\s*\?\s*2\.5\s*:\s*0/, "In-progress todo row must have 2.5px accent left bar");

    // subagents.tsx todo list
    assert.equal(/line-through/.test(subagentsSrc), false, "subagents.tsx todo list must remove heavy strikethrough");
    assert.match(subagentsSrc, /height:\s*3/, "subagents.tsx todo card must include sleek 3px progress bar");

    // Floating scroll FABs in chat.tsx
    assert.match(chatSrc, /resolveMobileScrollFabVisibility/, "chat.tsx must export and wire resolveMobileScrollFabVisibility");
    assert.match(chatSrc, /scrollFab\.showTop/, "chat.tsx must gate ↑ button on scrollFab.showTop");
    assert.match(chatSrc, /scrollFab\.showBottom/, "chat.tsx must gate ↓ button on scrollFab.showBottom");
    assert.match(chatSrc, /inset:\s*bottomInset\s*\+\s*MOBILE_CHAT_BOTTOM_CLEARANCE_PX/, "EndRow must reserve generous clearance above scroll capsule");
    const jumpBtnSrc = chatSrc.slice(chatSrc.indexOf("function JumpButton("));
    assert.match(jumpBtnSrc, /width:\s*32[\s\S]{0,60}height:\s*32/, "JumpButton must be a compact 32x32 capsule");

    // Softened inline code chips in chat.tsx & md.tsx
    assert.match(chatSrc, /code_inline:\s*\{[\s\S]{0,180}backgroundColor:\s*p\.lineSoft[\s\S]{0,120}borderWidth:\s*0/, "chat.tsx code_inline must use soft translucent p.lineSoft with borderWidth: 0");
    assert.match(mdSrc, /k === ["']code_inline["'][\s\S]{0,120}borderWidth:\s*0/, "md.tsx compiledStyleFor must strip default harsh border/padding from lib.styles.code_inline");

    // Header [N] box replaced with semantic icon + count pill in agent/[key].tsx
    assert.match(agentKeySrc, /name="layers-outline"/, "V3 header agent switcher pill must render semantic layers-outline icon");
    assert.match(agentKeySrc, /切换 Agent（共 \$\{switcherAgents\.length\} 个）/, "V3 header switcher pill must expose descriptive accessibilityLabel");
    assert.equal(/borderWidth:\s*1\.5,\s*borderColor:\s*p\.ink/.test(agentKeySrc), false, "V3 header must remove bare cryptic boxed [N] border");
  });

  test("Zero emoji, zero native web controls, zero legacy Sakura/Plum hex literals, and zero bare *.dark statusColors calls", () => {
    const EMOJI_RE = /\p{Extended_Pictographic}/u;
    const FORBIDDEN_WEB_CONTROLS = [
      /<select\b/i,
      /<option\b/i,
      /<input\b[^>]*type=["'](?:checkbox|radio|range|color|date)["']/i,
      /\bwindow\.(?:confirm|alert|prompt)\s*\(/,
    ];
    const FORBIDDEN_LEGACY_HEXES = [
      "#FF7EA8",
      "#FFE3EC",
      "#FBE7EF",
      "#FFF6F9",
      "#FFC2D6",
      "#F1E4EC",
      "#B8336A",
      "#27212F",
      "#3A3246",
      "#C9B6F7",
      "#17131F",
      "#211B2C",
    ];
    const BAD_STATUS_CALL = /\b(?:statusColors|spaceColors)\s*\([^)]*\b[A-Za-z_$][\w$]*\.dark\b/;

    for (const rel of TARGET_FILES) {
      const raw = readRepo(rel);
      const code = stripCommentsPreserveStrings(raw);
      assert.equal(EMOJI_RE.test(code), false, `${rel} must contain ZERO emojis`);
      assert.equal(BAD_STATUS_CALL.test(code), false, `${rel} must never pass bare *.dark to statusColors/spaceColors`);
      for (const re of FORBIDDEN_WEB_CONTROLS) {
        assert.equal(re.test(code), false, `${rel} must not use forbidden native web control matching ${re}`);
      }
      const upper = code.toUpperCase();
      for (const hex of FORBIDDEN_LEGACY_HEXES) {
        assert.equal(upper.includes(hex), false, `${rel} must not contain legacy hex literal ${hex}`);
      }
    }
  });
});
