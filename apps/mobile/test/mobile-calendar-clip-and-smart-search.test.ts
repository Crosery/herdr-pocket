/**
 * Permanent regression & stress suite for:
 * 1. Mobile Calendar day-badge anti-clipping & selected-day dot contrast (`MobileCalendarTab.tsx`)
 * 2. Desktop-grade intelligent Mobile Search with strict 3-tier priority (`空间名` -> `标题名` -> `消息内容`)
 *    covering fzf-v2 scoring, multi-token AND, CJK Pinyin initials, surrogate-safe snippets,
 *    cached `session.events` + `agent.preview` + remote `palette.search` merge/dedup,
 *    generation-fenced stale-response discarding, 2,000-agent + 200-session perf stress,
 *    Demo mock `palette.search`, and Classic + V3 wiring guardrails.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { Agent, Device } from "@herdr-pocket/protocol";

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
interface NodeFsApi {
  existsSync: (p: string) => boolean;
  readFileSync: (p: string | URL, enc: "utf8") => string;
}

const fsSpec = "node:fs";
const modSpec = "node:module";
const urlSpec = "node:url";
const nodeFs = (await import(fsSpec)) as NodeFsApi;
const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };

function readMobileText(relPath: string): string {
  return nodeFs.readFileSync(new URL(`../${relPath}`, import.meta.url), "utf8");
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: protoUrl, shortCircuit: true };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL
    ) {
      const base = new URL(specifier, context.parentURL);
      for (const ext of [".ts", ".tsx"]) {
        const candidate = new URL(base.href + ext);
        if (nodeFs.existsSync(fileURLToPath(candidate))) {
          return nextResolve(candidate.href, context);
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    return nextLoad(url, context);
  },
});

const searchMod = await import("../src/lib/mobileSmartSearch.ts");

function makeDevice(id: string, name: string, online = true): Device {
  return {
    id,
    name,
    kind: "host",
    online,
    createdAt: 1_700_000_000_000,
    lastSeenAt: 1_700_000_100_000,
  };
}

function makeAgent(overrides: Partial<Agent> & { key: string; deviceId: string }): Agent {
  return {
    source: "hc",
    localId: overrides.key.split(":").pop() ?? "t1",
    harness: "claude",
    isShell: false,
    status: "idle",
    title: "Agent",
    where: "默认空间 / 1",
    cwd: "~/work/app",
    updatedAt: 1_700_000_100_000,
    ...overrides,
  };
}

describe("Task 1: Mobile Calendar day-badge anti-clipping & selected-day dot contrast", () => {
  test("MobileCalendarTab eliminates fixed height:8 clipping, fixes selected-day dot contrast on p.surface, and centralizes named metrics", () => {
    const src = stripComments(readMobileText("src/components/MobileCalendarTab.tsx"));

    // Centralized named constants (zero bare magic clipping sizes)
    assert.match(src, /const CALENDAR_DAY_CELL_CIRCLE_SIZE = 34;/);
    assert.match(src, /const CALENDAR_INDICATOR_MIN_HEIGHT = 16;/);
    assert.match(src, /const CALENDAR_INDICATOR_DOT_SIZE = 5;/);
    assert.match(src, /const CALENDAR_INDICATOR_FONT_SIZE = 10;/);
    assert.match(src, /const CALENDAR_INDICATOR_LINE_HEIGHT = 14;/);
    assert.match(src, /const CALENDAR_INDICATOR_MAX_FONT_SCALE = 1\.2;/);
    assert.match(src, /const CALENDAR_CELL_PADDING_VERTICAL = 5;/);
    assert.match(src, /const CALENDAR_TOP_PILL_MIN_HEIGHT = 32;/);

    // Fixed height: 8 clipping bug MUST NOT exist anywhere; top bar pills use minHeight instead of rigid height: 30
    assert.equal(/\bheight:\s*8\b/.test(src), false, "Calendar indicator View must NOT clip text with fixed height: 8");
    const topBarStart = src.indexOf("{monthTitle}");
    const topBarEnd = src.indexOf("CALENDAR_WEEKDAYS_ZH.map", topBarStart);
    const topBarSlice = src.slice(topBarStart, topBarEnd);
    assert.ok(topBarStart > 0 && topBarEnd > topBarStart && topBarSlice.length > 0);
    assert.equal(/\bheight:\s*30\b/.test(topBarSlice), false, "Top bar pills must use minHeight instead of rigid height: 30");
    assert.match(src, /minHeight:\s*CALENDAR_INDICATOR_MIN_HEIGHT/);
    assert.match(topBarSlice, /minHeight:\s*CALENDAR_TOP_PILL_MIN_HEIGHT/);

    // Android OEM font padding & lineHeight guards on indicator, day number, weekday, and top pills
    const fontPadCount = (src.match(/includeFontPadding:\s*false/g) ?? []).length;
    const maxScaleCount = (src.match(/maxFontSizeMultiplier=\{CALENDAR_INDICATOR_MAX_FONT_SCALE\}/g) ?? []).length;
    assert.ok(fontPadCount >= 6, `Expected >= 6 includeFontPadding:false guards, got ${fontPadCount}`);
    assert.ok(maxScaleCount >= 6, `Expected >= 6 maxFontSizeMultiplier guards, got ${maxScaleCount}`);
    assert.match(src, /lineHeight:\s*CALENDAR_INDICATOR_LINE_HEIGHT/);
    assert.match(src, /textAlignVertical:\s*"center"/);
    assert.match(src, /color:\s*selected \? p\.ink : p\.muted/);

    // Selected-day dot sits on p.surface BELOW the circle — MUST NEVER use p.onPrimary (white-on-white bug)
    const dotBlock = src.slice(src.indexOf("const dotColor ="), src.indexOf("return (", src.indexOf("const dotColor =")));
    assert.ok(dotBlock.length > 0);
    assert.equal(dotBlock.includes("p.onPrimary"), false, "dotColor below selected circle must NEVER use p.onPrimary");
    assert.match(dotBlock, /stats\.urgent > 0[\s\S]*p\.almaDotBlocked[\s\S]*stats\.pending > 0[\s\S]*p\.primary[\s\S]*p\.faint/);

    // Card bottom padding, wrapped Selected Day Task List header, and bottom scroll padding
    assert.match(src, /paddingBottom:\s*Math\.max\(bottomPad,\s*space\.xxl\)/);
    assert.match(src, /flexWrap:\s*"wrap"[\s\S]{0,120}rowGap:\s*4/);
  });
});

describe("Task 2: Desktop-grade Mobile Smart Search (strict 空间 -> 标题 -> 消息内容 priority)", () => {
  test("fzfScore honors exact > prefix > contiguous > boundary > subsequence, CJK Pinyin initials, and UTF-16 surrogate safety", () => {
    const exact = searchMod.fzfScore("calendar", "calendar");
    const prefix = searchMod.fzfScore("calendar", "calendar-sync");
    const wordBoundary = searchMod.fzfScore("calendar", "my-calendar-tab");
    const midWord = searchMod.fzfScore("calendar", "xcalendarx");
    const subseq = searchMod.fzfScore("calendar", "cxaxlxexnxdxaxr");
    assert.ok(exact && prefix && wordBoundary && midWord && subseq);
    assert.ok(exact.score > prefix.score, "exact must beat prefix");
    assert.ok(prefix.score > wordBoundary.score, "prefix must beat non-prefix word boundary");
    assert.ok(wordBoundary.score > midWord.score, "word boundary must beat mid-word contiguous");
    assert.ok(midWord.score > subseq.score, "contiguous substring must beat gapped subsequence");

    // Multi-token AND matching
    const multi = searchMod.fzfScoreMultiToken("mac calendar", [
      { text: "Fix Calendar Clipping", weight: 3, tag: "agent" },
      { text: "My MacBook", weight: 1, tag: "host" },
    ]);
    assert.ok(multi && multi.score > 0);
    assert.equal(
      searchMod.fzfScoreMultiToken("mac missingword", [
        { text: "Fix Calendar Clipping", weight: 3, tag: "agent" },
        { text: "My MacBook", weight: 1, tag: "host" },
      ]),
      null,
    );

    // CJK Pinyin initials (verify when runtime Intl ICU zh-Hans-CN-u-co-pinyin is active)
    let icuPinyinActive = false;
    try {
      const col = new Intl.Collator("zh-Hans-CN-u-co-pinyin");
      icuPinyinActive = col.compare("阿", "八") < 0 && col.compare("夕", "丫") < 0;
    } catch {
      icuPinyinActive = false;
    }
    if (icuPinyinActive) {
      const jg = searchMod.fzfScore("jg", "自助酒馆");
      const rl = searchMod.fzfScore("rl", "日历排期");
      assert.ok(jg && jg.positions.length === 2, "Pinyin initials `jg` must match `酒馆`");
      assert.ok(rl && rl.positions.length === 2, "Pinyin initials `rl` must match `日历`");
    }

    // Surrogate-safe snippet extraction & highlight splitting (CJK Ext-B surrogate pair \uD840\uDC00)
    const extB = "\uD840\uDC00";
    const longText = `${extB.repeat(40)} prefix context before calendar-clipping fix ${extB.repeat(40)}`;
    const extracted = searchMod.extractMatchedSnippet(longText, "calendar-clipping", 44);
    assert.ok(extracted);
    assert.equal(extracted.snippet.includes("calendar-clipping"), true);
    // Ensure zero unpaired surrogates in snippet or splitHighlightSegments
    const assertWellFormed = (s: string) => {
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
          assert.ok(i + 1 < s.length && s.charCodeAt(i + 1) >= 0xdc00 && s.charCodeAt(i + 1) <= 0xdfff);
          i++;
        } else {
          assert.equal(c >= 0xdc00 && c <= 0xdfff, false, "Found unpaired low surrogate");
        }
      }
    };
    assertWellFormed(extracted.snippet);
    const segs = searchMod.splitHighlightSegments(`${extB}calendar${extB}`, [0, 2, 3, 4, 5, 6, 7, 8, 9, 11]);
    assert.equal(segs.map((s) => s.text).join(""), `${extB}calendar${extB}`);
    for (const seg of segs) assertWellFormed(seg.text);
  });

  test("buildMobileSmartSearchResults enforces strict 3-tier order (space -> title -> message) and primary title > metadata sub-ranking", () => {
    assert.deepEqual(searchMod.MOBILE_SEARCH_TIER_ORDER, ["space", "title", "message"]);

    const devices: Record<string, Device> = {
      h1: makeDevice("h1", "MacBook Pro", true),
      h2: makeDevice("h2", "Cloud VPS", true),
    };
    const agents: Agent[] = [
      makeAgent({
        key: "h1:a1",
        deviceId: "h1",
        title: "重构登录回调",
        where: "酒馆交付 / 1",
        cwd: "~/work/taproom",
        status: "working",
        sessionKey: "s-space",
        updatedAt: 2000,
      }),
      makeAgent({
        key: "h1:a2",
        deviceId: "h1",
        title: "酒馆菜单同步脚本",
        where: "自动化工具 / 1",
        cwd: "~/work/tools",
        status: "idle",
        sessionKey: "s-title",
        updatedAt: 1500,
      }),
      makeAgent({
        key: "h2:a3",
        deviceId: "h2",
        title: "排查支付异常",
        where: "运维中心 / 2",
        cwd: "/srv/ops/jiuguan-pay",
        status: "done",
        sessionKey: "s-msg",
        preview: "已经核对酒馆门店昨晚的流水日志，没有丢单。",
        updatedAt: 1000,
      }),
    ];

    const cachedHits = searchMod.searchCachedMobileConversations(
      "酒馆",
      [
        {
          agentKey: "h1:a1",
          deviceId: "h1",
          deviceName: "MacBook Pro",
          sessionKey: "s-space",
          harness: "claude",
          title: "重构登录回调",
          spaceName: "酒馆交付",
          events: [
            { id: "ev-1", kind: "user_message", text: "请把酒馆门店二维码重新生成一下", ts: 2100 },
          ],
        },
      ],
      agents,
      20,
      { h1: "MacBook Pro", h2: "Cloud VPS" },
    );

    const bundle = searchMod.buildMobileSmartSearchResults({
      query: "酒馆",
      agents,
      devices,
      isOnline: (a) => Boolean(devices[a.deviceId]?.online),
      cachedHits,
      remoteHits: [
        // Duplicate of cached ev-1 (must dedup keeping `cache` source!)
        {
          sessionKey: "s-space",
          agentKey: "h1:a1",
          deviceId: "h1",
          harness: "claude",
          title: "重构登录回调",
          eventId: "ev-1",
          eventKind: "user_message",
          snippet: "请把酒馆门店二维码重新生成一下",
          ts: 2100,
          score: 88,
          source: "live_rg",
        },
        // Archived Uniflo hit not in live agents
        {
          sessionKey: "uniflo-archived-99",
          deviceId: "h2",
          harness: "codex",
          title: "酒馆压测历史归档",
          eventId: "ev-arch-1",
          eventKind: "assistant_message",
          snippet: "历史酒馆压测报告显示 P99 延迟稳定在 38ms。",
          ts: 900,
          score: 75,
          source: "uniflo",
        },
      ],
    });

    assert.deepEqual(bundle.tiers, ["space", "title", "message"]);
    // Tier 1: Space match (`酒馆交付`)
    assert.equal(bundle.spaces.length, 1);
    assert.equal(bundle.spaces[0]?.spaceName, "酒馆交付");
    assert.ok(bundle.spaces[0]!.namePositions.length >= 2);

    // Tier 2: Title primary (`酒馆菜单同步脚本`) MUST rank strictly above secondary metadata match (`h1:a1` matched via spaceName only)
    assert.ok(bundle.titles.length >= 2);
    assert.equal(bundle.titles[0]?.agent.key, "h1:a2");
    assert.equal(bundle.titles[0]?.matchedTitle, true);
    assert.equal(bundle.titles[1]?.agent.key, "h1:a1");
    assert.equal(bundle.titles[1]?.matchedTitle, false);

    // Tier 3: Message hits include cached ev-1 (deduped against live_rg!), preview fallback for h2:a3, and archived uniflo hit
    const ev1Hits = bundle.messages.filter((m) => m.sessionKey === "s-space" && m.eventId === "ev-1");
    assert.equal(ev1Hits.length, 1, "Duplicate (sessionKey, eventId) across cache & live_rg must deduplicate to 1 hit");
    assert.equal(ev1Hits[0]?.source, "cache", "cache source must take precedence over live_rg");
    assert.equal(bundle.messages.some((m) => m.agentKey === "h2:a3" && m.snippet.includes("流水日志")), true);
    assert.equal(bundle.messages.some((m) => m.sessionKey === "uniflo-archived-99" && m.source === "uniflo"), true);
  });

  test("mergeMobileMessageHits deduplicates snippet overlaps without eventId and respects cache > live_rg > uniflo precedence", () => {
    const merged = searchMod.mergeMobileMessageHits(
      [
        {
          id: "cache:s1:0",
          sessionKey: "s1",
          deviceId: "h1",
          harness: "claude",
          title: "Sync",
          titlePositions: [],
          snippet: "…Fix calendar clipping on HyperOS Android phones immediately…",
          snippetPositions: [5, 6, 7],
          ts: 5000,
          score: 60,
          source: "cache",
        },
      ],
      [
        {
          sessionKey: "s1",
          agentKey: "h1:a1",
          deviceId: "h1",
          harness: "claude",
          title: "Sync",
          snippet: "Fix calendar clipping on HyperOS Android phones immediately",
          ts: 5000,
          score: 95,
          source: "live_rg",
        },
        {
          sessionKey: "s1",
          deviceId: "h1",
          harness: "claude",
          title: "Sync",
          snippet: "Fix calendar clipping on HyperOS Android phones immediately",
          ts: 5000,
          score: 90,
          source: "uniflo",
        },
      ],
      10,
      "calendar clipping",
    );

    assert.equal(merged.length, 1);
    assert.equal(merged[0]?.source, "cache");
    assert.equal(merged[0]?.agentKey, "h1:a1", "Dedup merge should enrich missing agentKey from live_rg hit");
    assert.equal(merged[0]?.score, 95);
  });

  test("createMobileDeepSearchController discards stale out-of-order responses and isolates partial host failures", async () => {
    const resolvers: Record<string, (val: { contentHits: { sessionKey: string; harness: string; snippet: string; score: number; source: "live_rg" }[]; fileHits: never[]; engine: string; tookMs: number }) => void> = {};

    const controller = searchMod.createMobileDeepSearchController({
      debounceMs: 0,
      timeoutMs: 500,
      searchHost: (hostId, params) => {
        if (hostId === "h-fail") return Promise.reject(new Error("offline"));
        return new Promise((resolve) => {
          resolvers[`${hostId}:${params.q}`] = resolve;
        });
      },
    });

    const states: { loading: boolean; snippets: string[]; error: string | null }[] = [];
    const onUpdate = (s: { loading: boolean; hits: { snippet: string }[]; error: string | null }) => {
      states.push({ loading: s.loading, snippets: s.hits.map((h) => h.snippet), error: s.error });
    };

    // Query 1 (slow)
    controller.schedule("oldquery", [{ id: "h1", name: "Mac" }, { id: "h-fail", name: "Dead" }], onUpdate);
    // Query 2 (newer) supersedes Query 1 BEFORE Query 1 resolves
    controller.schedule("newquery", [{ id: "h1", name: "Mac" }, { id: "h-fail", name: "Dead" }], onUpdate);

    // Resolve Query 2 FIRST
    resolvers["h1:newquery"]?.({
      contentHits: [{ sessionKey: "s-new", harness: "claude", snippet: "newquery matched", score: 80, source: "live_rg" }],
      fileHits: [],
      engine: "rg",
      tookMs: 4,
    });
    await new Promise((r) => setTimeout(r, 15));

    // Resolve stale Query 1 AFTER Query 2 — MUST be discarded!
    resolvers["h1:oldquery"]?.({
      contentHits: [{ sessionKey: "s-old", harness: "claude", snippet: "STALE_SHOULD_NOT_APPEAR", score: 999, source: "live_rg" }],
      fileHits: [],
      engine: "rg",
      tookMs: 40,
    });
    await new Promise((r) => setTimeout(r, 15));

    const last = states[states.length - 1];
    assert.ok(last);
    assert.equal(last.loading, false);
    assert.deepEqual(last.snippets, ["newquery matched"]);
    assert.equal(last.error, null, "Partial host failure must not override healthy host results with an error");
    assert.equal(
      states.some((st) => st.snippets.includes("STALE_SHOULD_NOT_APPEAR")),
      false,
      "Stale earlier query response MUST NEVER overwrite newer search state",
    );

    // Cancel discards any pending resolution
    controller.schedule("cancelme", [{ id: "h1", name: "Mac" }], onUpdate);
    const countBeforeCancel = states.length;
    controller.cancel();
    resolvers["h1:cancelme"]?.({
      contentHits: [{ sessionKey: "s-can", harness: "claude", snippet: "CANCELLED_LEAK", score: 50, source: "live_rg" }],
      fileHits: [],
      engine: "rg",
      tookMs: 2,
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(states.length, countBeforeCancel, "Cancelled search must not emit late updates");
  });

  test("2,000-agent + 200-session (4,000 events) synchronous search stress stays fast and deterministic", () => {
    const devices: Record<string, Device> = {
      h1: makeDevice("h1", "Studio Mac", true),
      h2: makeDevice("h2", "Build Box", true),
    };
    const agents: Agent[] = [];
    for (let i = 0; i < 2000; i++) {
      const host = i % 2 === 0 ? "h1" : "h2";
      const spIdx = i % 40;
      const spaceName = spIdx === 7 ? "核心网关集群" : `工作空间-${spIdx}`;
      agents.push(
        makeAgent({
          key: `${host}:a${i}`,
          deviceId: host,
          title: i === 1234 ? "网关重连熔断修复" : `常规巡检任务 #${i}`,
          where: `${spaceName} / ${(i % 5) + 1}`,
          cwd: `/work/space-${spIdx}/agent-${i}`,
          status: i % 11 === 0 ? "working" : i % 17 === 0 ? "blocked" : "idle",
          sessionKey: `sess-${i}`,
          updatedAt: 1_700_000_000_000 + i * 1000,
        }),
      );
    }

    const cachedSessions = Array.from({ length: 200 }, (_, si) => ({
      agentKey: agents[si]!.key,
      deviceId: agents[si]!.deviceId,
      deviceName: devices[agents[si]!.deviceId]!.name,
      sessionKey: `sess-${si}`,
      harness: "claude",
      title: agents[si]!.title ?? "",
      spaceName: `工作空间-${si % 40}`,
      events: Array.from({ length: 20 }, (__, ei) => ({
        id: `e-${si}-${ei}`,
        kind: ei % 2 === 0 ? "user_message" : "assistant_message",
        text:
          si === 150 && ei === 18
            ? "已完成网关熔断重试与断线压测验证，零丢包。"
            : `常规输出记录 session ${si} turn ${ei} without target keyword`,
        ts: 1_700_000_500_000 + si * 100 + ei,
      })),
    }));

    const t0 = performance.now();
    const cachedHits = searchMod.searchCachedMobileConversations("网关", cachedSessions, agents, 30);
    const results = searchMod.buildMobileSmartSearchResults({
      query: "网关",
      agents,
      devices,
      isOnline: () => true,
      cachedHits,
    });
    const elapsedMs = performance.now() - t0;

    assert.ok(elapsedMs < 250, `Expected 2000-agent + 4000-event search < 250ms, took ${elapsedMs.toFixed(1)}ms`);
    assert.ok(results.spaces.length >= 1 && results.spaces[0]?.spaceName === "核心网关集群");
    assert.ok(results.titles.length >= 1 && results.titles[0]?.agent.key === "h1:a1234" && results.titles[0]?.matchedTitle);
    assert.ok(results.messages.length >= 1 && results.messages[0]?.snippet.includes("网关熔断"));
  });

  test("MobileSmartSearchResults, agents.tsx, AgentsHubV3.tsx, and mock.ts wire strict 3-tier order & hygiene guardrails", () => {
    const uiSrc = stripComments(readMobileText("src/components/MobileSmartSearchResults.tsx"));
    const classicSrc = stripComments(readMobileText("src/app/(tabs)/agents.tsx"));
    const v3Src = stripComments(readMobileText("src/components/AgentsHubV3.tsx"));
    const mockSrc = readMobileText("src/lib/mock.ts");
    const calSrc = stripComments(readMobileText("src/components/MobileCalendarTab.tsx"));
    const engineSrc = stripComments(readMobileText("src/lib/mobileSmartSearch.ts"));

    // Strict visual section order: 空间 -> 标题 -> 消息内容
    const spaceSecIdx = uiSrc.indexOf('title="空间"');
    const titleSecIdx = uiSrc.indexOf('title="标题"');
    const msgSecIdx = uiSrc.indexOf('title="消息内容"');
    assert.ok(
      spaceSecIdx > 0 && titleSecIdx > spaceSecIdx && msgSecIdx > titleSecIdx,
      "MobileSmartSearchResults must render tiers in strict order: 空间 -> 标题 -> 消息内容",
    );
    assert.match(uiSrc, /getQueriesData[\s\S]{0,80}queryKey:\s*\["session\.events"\]/);
    assert.match(uiSrc, /call\(hostId,\s*"palette\.search",\s*params\)/);
    assert.match(uiSrc, /<StatusIndicatorGlyph\b/);
    assert.match(uiSrc, /<SpaceBadge\b/);
    assert.match(uiSrc, /<HarnessAvatar\b/);
    assert.match(uiSrc, /Keyboard\.dismiss\(\)/);

    // Classic & V3 wiring + placeholder + top-anchored search above list + archived toast
    for (const [name, src, listTag] of [
      ["agents.tsx", classicSrc, "<FlashList"],
      ["AgentsHubV3.tsx", v3Src, "<FlatList"],
    ] as const) {
      assert.match(src, /useMobileSmartSearch\(/, `${name} must wire useMobileSmartSearch`);
      assert.match(src, /<MobileSmartSearchResults\b/, `${name} must render MobileSmartSearchResults`);
      assert.equal(src.includes('placeholder="搜索空间、标题或消息内容..."'), true, `${name} must update search placeholder`);
      assert.equal(src.includes("当前未在运行中"), true, `${name} must handle archived-only Uniflo hit toast`);
      const pIdx = src.indexOf("<PocketSearch");
      const lIdx = src.indexOf(listTag);
      assert.ok(pIdx > 0 && lIdx > pIdx, `${name} must keep <PocketSearch ABOVE ${listTag}`);
      assert.equal(/<ScrollView[\s\S]*?horizontal/.test(src), false, `${name} must have ZERO horizontal ScrollView`);
      assert.match(src, /Keyboard\.dismiss\(\)/, `${name} must dismiss keyboard on result tap`);
    }

    // Demo mock upgrades palette.search to search mock conversations & return genuine contentHits
    const mockSearchStart = mockSrc.indexOf('case "palette.search":');
    const mockSearchEnd = mockSrc.indexOf('case "agent.ports":', mockSearchStart);
    assert.ok(mockSearchStart > 0 && mockSearchEnd > mockSearchStart);
    const mockSearchSlice = mockSrc.slice(mockSearchStart, mockSearchEnd);
    assert.match(mockSearchSlice, /baseConversation\(/);
    assert.match(mockSearchSlice, /source:\s*"live_rg"/);
    assert.match(mockSearchSlice, /contentHits:\s*contentHits\.slice/);

    // Hygiene audit across ALL touched & created files
    const EMOJI_RE = /\p{Extended_Pictographic}/u;
    const FORBIDDEN_HEXES = ["#FEE9F2", "#FF7EA8", "#FFE3EC", "#B8336A", "#1E1A26", "#27212F", "#15803D", "#059669", "#10B981"];
    for (const [label, code] of [
      ["MobileCalendarTab.tsx", calSrc],
      ["mobileSmartSearch.ts", engineSrc],
      ["MobileSmartSearchResults.tsx", uiSrc],
      ["agents.tsx", classicSrc],
      ["AgentsHubV3.tsx", v3Src],
    ] as const) {
      assert.equal(EMOJI_RE.test(code), false, `${label} must contain ZERO emojis`);
      assert.equal(code.includes("p.mint"), false, `${label} must contain ZERO p.mint`);
      assert.equal(code.includes("p.almaDotDone"), false, `${label} must contain ZERO p.almaDotDone`);
      assert.equal(/\bP2P\b/.test(code), false, `${label} must contain ZERO P2P copy`);
      assert.equal(code.includes("豆包"), false, `${label} must contain ZERO 豆包`);
      assert.equal(code.includes("阿墨"), false, `${label} must contain ZERO 阿墨`);
      const upper = code.toUpperCase();
      for (const hex of FORBIDDEN_HEXES) {
        assert.equal(upper.includes(hex), false, `${label} must contain ZERO forbidden hex ${hex}`);
      }
    }
  });
});
