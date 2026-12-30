import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Agent, Device } from "@herdr-pocket/protocol";
import {
  MOBILE_SEARCH_LIMITS,
  MOBILE_SEARCH_TIER_ORDER,
  buildMobileSmartSearchResults,
  createMobileDeepSearchController,
  mergeMobileMessageHits,
  searchCachedMobileConversations,
  searchMobileRemoteHosts,
  shouldTriggerMobileDeepSearch,
  type MobileMessageSearchHit,
} from "../src/mobile/mobileSmartSearch.ts";
import { splitHighlightSegments, type CachedSessionSearchEntry } from "../src/shell/fuzzySearch.ts";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(TEST_DIR, "..");

function readDesktopFile(relPath: string): string {
  return fs.readFileSync(path.join(DESKTOP_ROOT, relPath), "utf8");
}

function makeDevice(overrides: Partial<Device> & { id: string; name: string }): Device {
  return {
    kind: "host",
    online: true,
    createdAt: 1_700_000_000_000,
    lastSeenAt: 1_700_000_100_000,
    ...overrides,
  };
}

function makeAgent(
  overrides: Partial<Agent> & { key: string; deviceId: string; space?: string },
): Agent {
  const { space, ...rest } = overrides;
  return {
    localId: rest.key,
    name: rest.name ?? "",
    harness: "claude-code",
    status: "idle",
    cwd: "/work/demo",
    where: rest.where ?? space,
    updatedAt: 1_700_000_100_000,
    ...rest,
  };
}

describe("HarmonyOS / Mobile H5 smart prioritized search (Space -> Title -> Message)", () => {
  const devices: Record<string, Device> = {
    "mac-a": makeDevice({ id: "mac-a", name: "MacBook Pro" }),
    "mac-b": makeDevice({ id: "mac-b", name: "Studio Linux", online: true }),
    "mac-off": makeDevice({ id: "mac-off", name: "Offline Mini", online: false }),
  };

  test("strictly orders sections Space -> Title -> Message even when message scores are higher", () => {
    assert.deepEqual([...MOBILE_SEARCH_TIER_ORDER], ["space", "title", "message"]);

    const agents: Agent[] = [
      makeAgent({
        key: "mac-a/hc:1",
        deviceId: "mac-a",
        title: "排查扫码支付超时",
        space: "酒馆",
        status: "blocked",
        interaction: { kind: "permission", source: "terminal", prompt: "确认超时重试？" },
        updatedAt: 1_700_000_200_000,
      }),
      makeAgent({
        key: "mac-a/hc:2",
        deviceId: "mac-a",
        title: "酒馆首页动效优化",
        space: "前端体验",
        status: "working",
        updatedAt: 1_700_000_210_000,
      }),
      makeAgent({
        key: "mac-a/hc:3",
        deviceId: "mac-a",
        title: "日志压缩任务",
        space: "运维",
        preview: "刚刚完成了酒馆门店大屏日志归档",
        updatedAt: 1_700_000_190_000,
      }),
    ];

    const remoteHits: MobileMessageSearchHit[] = [
      {
        tier: "message",
        id: "remote:mac-a:sess-high:ev-1",
        agentKey: "mac-a/hc:3",
        deviceId: "mac-a",
        deviceName: "MacBook Pro",
        sessionKey: "sess-high",
        harness: "claude-code",
        title: "日志压缩任务",
        titlePositions: [],
        spaceName: "运维",
        eventId: "ev-1",
        eventKind: "assistant_message",
        snippet: "酒馆门店订单同步已完成校验",
        snippetPositions: [0, 1],
        ts: 1_700_000_250_000,
        score: 99_999,
        source: "live",
      },
    ];

    const results = buildMobileSmartSearchResults({
      query: "酒馆",
      agents,
      devices,
      cachedHits: searchCachedMobileConversations("酒馆", [], agents, devices),
      remoteHits,
    });

    assert.deepEqual(
      results.sections.map((s) => s.tier),
      ["space", "title", "message"],
      "Section order must strictly be space -> title -> message",
    );
    assert.deepEqual(
      results.sections.map((s) => s.label),
      ["空间", "标题", "消息内容"],
    );
    assert.equal(results.spaces[0]?.spaceName, "酒馆");
    assert.equal(results.spaces[0]?.counts.blocked, 1);
    assert.equal(results.titles[0]?.agent.key, "mac-a/hc:2");
    assert.equal(results.titles[0]?.matchedTitle, true);
    assert.ok(results.messages.length >= 1);
  });

  test("ranks direct agent title matches strictly above secondary metadata matches (cwd/space/host/harness)", () => {
    const agents: Agent[] = [
      makeAgent({
        key: "mac-a/hc:meta",
        deviceId: "mac-a",
        title: "数据库备份脚本",
        space: "登录回调",
        cwd: "/work/登录回调/auth/登录回调",
        status: "blocked",
        updatedAt: 1_700_000_999_000,
      }),
      makeAgent({
        key: "mac-a/hc:direct",
        deviceId: "mac-a",
        title: "登录回调签名修复",
        space: "安全中心",
        cwd: "/work/sec",
        status: "idle",
        updatedAt: 1_700_000_100_000,
      }),
    ];

    const results = buildMobileSmartSearchResults({
      query: "登录回调",
      agents,
      devices,
    });

    assert.equal(results.titles.length, 2);
    assert.equal(results.titles[0]?.agent.key, "mac-a/hc:direct");
    assert.equal(results.titles[0]?.matchedTitle, true);
    assert.equal(results.titles[0]?.matchedTitleFull, true);
    assert.ok((results.titles[0]?.titlePositions.length ?? 0) >= 4);

    assert.equal(results.titles[1]?.agent.key, "mac-a/hc:meta");
    assert.equal(results.titles[1]?.matchedTitle, false);
    assert.ok((results.titles[1]?.spacePositions.length ?? 0) >= 4);
  });

  test("supports fzf subsequence, CJK Pinyin initials, multi-token cross-field, chat: prefix, and surrogate-safe highlights", () => {
    const agents: Agent[] = [
      makeAgent({
        key: "mac-a/hc:jg",
        deviceId: "mac-a",
        title: "登录回调校验",
        space: "酒馆",
        cwd: "/work/oauthCallback",
      }),
      makeAgent({
        key: "mac-a/hc:rl",
        deviceId: "mac-a",
        title: "日历视图修复",
        space: "日历",
        cwd: "/work/calendar",
      }),
    ];

    // Pinyin initials: "jg" -> "酒馆"
    const pinyinSpace = buildMobileSmartSearchResults({ query: "jg", agents, devices });
    assert.equal(pinyinSpace.spaces[0]?.spaceName, "酒馆");
    assert.ok(pinyinSpace.spaces[0]!.namePositions.length >= 2);
    const spaceSegs = splitHighlightSegments(
      pinyinSpace.spaces[0]!.spaceName,
      pinyinSpace.spaces[0]!.namePositions,
    );
    assert.equal(
      spaceSegs.map((s) => s.text).join(""),
      "酒馆",
      "Highlight segments must losslessly reconstruct space text",
    );

    // Pinyin initials: "dlhd" -> "登录回调校验"
    const pinyinTitle = buildMobileSmartSearchResults({ query: "dlhd", agents, devices });
    assert.equal(pinyinTitle.titles[0]?.agent.key, "mac-a/hc:jg");
    assert.equal(pinyinTitle.titles[0]?.matchedTitle, true);

    // Multi-token cross-field: "酒馆 登录"
    const cross = buildMobileSmartSearchResults({ query: "酒馆 登录", agents, devices });
    assert.equal(cross.titles[0]?.agent.key, "mac-a/hc:jg");
    assert.equal(cross.titles[0]?.matchedTitle, true);

    // Fuzzy subsequence on cwd: "oauthcb" -> "/work/oauthCallback"
    const fuzzyPath = buildMobileSmartSearchResults({ query: "oauthcb", agents, devices });
    assert.equal(fuzzyPath.titles[0]?.agent.key, "mac-a/hc:jg");

    // Inline `chat:` prefix targets message tier only without polluting spaces/titles
    const cachedEntries: CachedSessionSearchEntry[] = [
      {
        agentKey: "mac-a/hc:jg",
        deviceId: "mac-a",
        deviceLabel: "MacBook Pro",
        isLocal: false,
        sessionKey: "s-jg",
        harness: "claude-code",
        title: "登录回调校验",
        spaceName: "酒馆",
        cwd: "/work/oauthCallback",
        events: [
          {
            id: "ev-chat-1",
            kind: "assistant_message",
            ts: 1_700_000_300_000,
            text: "已完成 OAuth 登录回调验签与重放保护",
          },
        ],
      },
    ];
    const cachedHits = searchCachedMobileConversations("chat:验签", cachedEntries, agents, devices);
    const chatOnly = buildMobileSmartSearchResults({
      query: "chat:验签",
      agents,
      devices,
      cachedHits,
    });
    assert.equal(chatOnly.spaces.length, 0);
    assert.equal(chatOnly.titles.length, 0);
    assert.equal(chatOnly.messages.length, 1);
    assert.equal(chatOnly.messages[0]?.eventId, "ev-chat-1");
  });

  test("searches cached sessions + agent.preview fallback and deduplicates cache > live > uniflo", () => {
    const agents: Agent[] = [
      makeAgent({
        key: "mac-a/hc:a1",
        deviceId: "mac-a",
        sessionKey: "sess-a1",
        title: "支付对账",
        space: "酒馆",
        preview: "已完成支付对账脚本并修复签名误差",
      }),
      makeAgent({
        key: "mac-a/hc:a2",
        deviceId: "mac-a",
        sessionKey: "sess-a2",
        title: "工单巡检",
        space: "运维",
        preview: "工单巡检发现签名超时需要自动重试",
      }),
    ];

    const cachedEntries: CachedSessionSearchEntry[] = [
      {
        agentKey: "mac-a/hc:a1",
        deviceId: "mac-a",
        deviceLabel: "MacBook Pro",
        isLocal: false,
        sessionKey: "sess-a1",
        harness: "claude-code",
        title: "支付对账",
        spaceName: "酒馆",
        events: [
          {
            id: "ev-10",
            kind: "user_message",
            ts: 1_700_000_400_000,
            text: "请排查支付对账的签名误差问题",
          },
          {
            id: "ev-11",
            kind: "assistant_message",
            ts: 1_700_000_410_000,
            text: "已完成支付对账脚本并修复签名误差",
          },
        ],
      },
    ];

    const cacheHits = searchCachedMobileConversations("签名", cachedEntries, agents, devices);
    // sess-a1 preview overlaps ev-11 so ev-11 (non-preview) wins; sess-a2 preview adds a hit
    assert.ok(cacheHits.some((h) => h.agentKey === "mac-a/hc:a1" && !h.isPreview));
    assert.ok(cacheHits.some((h) => h.agentKey === "mac-a/hc:a2" && h.isPreview));
    assert.equal(
      cacheHits.filter((h) => h.agentKey === "mac-a/hc:a1" && h.snippet.includes("已完成支付对账脚本")).length,
      1,
      "Overlapping preview hit must deduplicate against cached session event",
    );

    // Multi-token preview check: must require ALL tokens
    const missPreview = searchCachedMobileConversations("签名 不存在的词", [], agents, devices);
    assert.equal(missPreview.length, 0);

    // Deduplication priority: cache > live > uniflo for the same (sessionKey, eventId)
    const remoteDupes: MobileMessageSearchHit[] = [
      {
        tier: "message",
        id: "remote-uniflo",
        deviceId: "mac-a",
        deviceName: "MacBook Pro",
        sessionKey: "sess-a1",
        harness: "claude-code",
        title: "支付对账",
        titlePositions: [],
        spaceName: null,
        eventId: "ev-10",
        eventKind: "user_message",
        snippet: "请排查支付对账的签名误差问题",
        snippetPositions: [8, 9],
        ts: 1_700_000_400_000,
        score: 240,
        source: "uniflo",
      },
      {
        tier: "message",
        id: "remote-live",
        agentKey: "mac-a/hc:a1",
        deviceId: "mac-a",
        deviceName: "MacBook Pro",
        sessionKey: "sess-a1",
        harness: "claude-code",
        title: "支付对账",
        titlePositions: [],
        spaceName: "酒馆",
        eventId: "ev-10",
        eventKind: "user_message",
        snippet: "请排查支付对账的签名误差问题",
        snippetPositions: [8, 9],
        ts: 1_700_000_400_000,
        score: 260,
        source: "live",
      },
    ];

    const merged = mergeMobileMessageHits(cacheHits, remoteDupes);
    const ev10Hits = merged.filter((h) => h.sessionKey === "sess-a1" && h.eventId === "ev-10");
    assert.equal(ev10Hits.length, 1);
    assert.equal(ev10Hits[0]?.source, "cache");

    // When only live + uniflo exist, live beats uniflo
    const liveVsUniflo = mergeMobileMessageHits([], remoteDupes);
    assert.equal(liveVsUniflo.length, 1);
    assert.equal(liveVsUniflo[0]?.source, "live");
  });

  test("deep search controller enforces threshold, aborts previous requests, and discards out-of-order stale responses", async () => {
    assert.equal(shouldTriggerMobileDeepSearch(""), false);
    assert.equal(shouldTriggerMobileDeepSearch("a"), false);
    assert.equal(shouldTriggerMobileDeepSearch("ab"), true);
    assert.equal(shouldTriggerMobileDeepSearch("酒"), true);

    const delivered: Array<{ query: string; count: number }> = [];
    const loadingStates: boolean[] = [];
    const signals: AbortSignal[] = [];

    let resolveFirst!: (val: { hits: MobileMessageSearchHit[]; partial: boolean }) => void;
    let resolveSecond!: (val: { hits: MobileMessageSearchHit[]; partial: boolean }) => void;

    const ctrl = createMobileDeepSearchController(
      {
        onLoadingChange: (l) => loadingStates.push(l),
        onResult: (q, res) => delivered.push({ query: q, count: res.hits.length }),
      },
      0,
    );

    ctrl.schedule("酒馆", (_q, signal) => {
      signals.push(signal);
      return new Promise((resolve) => {
        resolveFirst = resolve;
      });
    });

    ctrl.schedule("酒馆支付", (_q, signal) => {
      signals.push(signal);
      return new Promise((resolve) => {
        resolveSecond = resolve;
      });
    });

    assert.equal(signals.length, 2);
    assert.equal(signals[0]?.aborted, true, "Stale request AbortSignal must be aborted on newer query");
    assert.equal(signals[1]?.aborted, false);

    // Resolve Q2 first, then Q1 late (out-of-order network race)
    resolveSecond({
      hits: [
        {
          tier: "message",
          id: "m-2",
          deviceId: "mac-a",
          deviceName: "MacBook Pro",
          sessionKey: "s2",
          harness: "claude-code",
          title: "第二条",
          titlePositions: [],
          spaceName: "酒馆",
          snippet: "酒馆支付结果",
          snippetPositions: [0, 1, 2, 3],
          score: 120,
          source: "live",
        },
      ],
      partial: false,
    });
    await new Promise((r) => setTimeout(r, 10));

    resolveFirst({
      hits: [
        {
          tier: "message",
          id: "m-1-stale",
          deviceId: "mac-a",
          deviceName: "MacBook Pro",
          sessionKey: "s1",
          harness: "claude-code",
          title: "过期结果",
          titlePositions: [],
          spaceName: "酒馆",
          snippet: "酒馆旧响应",
          snippetPositions: [0, 1],
          score: 999,
          source: "live",
        },
      ],
      partial: false,
    });
    await new Promise((r) => setTimeout(r, 10));

    assert.deepEqual(delivered, [{ query: "酒馆支付", count: 1 }]);
    assert.equal(loadingStates[loadingStates.length - 1], false);
  });

  test("searchMobileRemoteHosts fans out in parallel across online hosts, respects hostFilter, and isolates failures", async () => {
    const calledHosts: string[] = [];
    const agentsMap: Record<string, Agent[]> = {
      "mac-a": [makeAgent({ key: "mac-a/hc:1", deviceId: "mac-a", title: "前端", space: "酒馆" })],
      "mac-b": [makeAgent({ key: "mac-b/hc:2", deviceId: "mac-b", title: "后端", space: "中台" })],
    };

    const fakeRpc = (async (hostId: string, method: string, params: { q: string; scope?: string }) => {
      assert.equal(method, "palette.search");
      assert.equal(params.scope, "content");
      calledHosts.push(hostId);
      if (hostId === "mac-b") {
        throw new Error("simulated timeout");
      }
      return {
        contentHits: [
          {
            sessionKey: "s-live-1",
            agentKey: "mac-a/hc:1",
            harness: "claude-code",
            title: "前端",
            eventId: "e1",
            eventKind: "assistant_message",
            snippet: "已经完成 OAuth 回调校验",
            ts: 1_700_000_500_000,
            score: 180,
            source: "live_rg" as const,
          },
        ],
        fileHits: [],
        engine: "rg",
        tookMs: 6,
      };
    }) as unknown as Parameters<typeof searchMobileRemoteHosts>[1]["rpcInvoker"];

    const ac = new AbortController();
    const res = await searchMobileRemoteHosts("OAuth", {
      agentsMap,
      devices,
      hostFilter: null,
      signal: ac.signal,
      rpcInvoker: fakeRpc,
    });

    assert.deepEqual(calledHosts.sort(), ["mac-a", "mac-b"], "Must skip offline host mac-off");
    assert.equal(res.partial, true, "Per-host error must surface partial=true without dropping healthy host hits");
    assert.equal(res.hits.length, 1);
    assert.equal(res.hits[0]?.source, "live");
    assert.equal(res.hits[0]?.spaceName, "酒馆");
    assert.ok(res.hits[0]!.snippetPositions.length >= 5);

    // With hostFilter="mac-a", only mac-a is queried and partial is false
    calledHosts.length = 0;
    const filtered = await searchMobileRemoteHosts("OAuth", {
      agentsMap,
      devices,
      hostFilter: "mac-a",
      signal: ac.signal,
      rpcInvoker: fakeRpc,
    });
    assert.deepEqual(calledHosts, ["mac-a"]);
    assert.equal(filtered.partial, false);
  });

  test("handles high-load stress (1000 agents + 60 cached sessions) within bounded caps and strict tier ordering", () => {
    const bulkAgents: Agent[] = [];
    for (let i = 0; i < 1000; i++) {
      bulkAgents.push(
        makeAgent({
          key: `mac-a/hc:bulk-${i}`,
          deviceId: "mac-a",
          title: i % 10 === 0 ? `核心同步任务-${i}` : `常规构建-${i}`,
          space: `同步空间-${i % 35}`,
          preview: i % 15 === 0 ? `正在同步第 ${i} 批消息内容` : undefined,
          updatedAt: 1_700_000_000_000 + i * 1000,
        }),
      );
    }

    const bulkCached: CachedSessionSearchEntry[] = [];
    for (let s = 0; s < 60; s++) {
      const events = [];
      for (let e = 0; e < 50; e++) {
        events.push({
          id: `ev-${s}-${e}`,
          kind: e % 2 === 0 ? "user_message" : "assistant_message",
          ts: 1_700_000_000_000 + s * 10_000 + e * 100,
          text: e % 10 === 0 ? `第 ${s} 会话确认同步协议无误` : `常规日志输出条目 ${e}`,
        });
      }
      bulkCached.push({
        agentKey: `mac-a/hc:bulk-${s}`,
        deviceId: "mac-a",
        deviceLabel: "MacBook Pro",
        isLocal: false,
        sessionKey: `sess-bulk-${s}`,
        harness: "codex",
        title: `核心同步任务-${s}`,
        spaceName: `同步空间-${s % 35}`,
        events,
      });
    }

    const t0 = performance.now();
    const cachedHits = searchCachedMobileConversations("同步", bulkCached, bulkAgents, devices);
    const results = buildMobileSmartSearchResults({
      query: "同步",
      agents: bulkAgents,
      devices,
      cachedHits,
    });
    const elapsedMs = performance.now() - t0;

    assert.deepEqual(
      results.sections.map((s) => s.tier),
      ["space", "title", "message"],
    );
    assert.ok(results.spaces.length <= MOBILE_SEARCH_LIMITS.MAX_SPACE_HITS);
    assert.ok(results.titles.length <= MOBILE_SEARCH_LIMITS.MAX_TITLE_HITS);
    assert.ok(results.messages.length <= MOBILE_SEARCH_LIMITS.MAX_MESSAGE_HITS);
    assert.ok(elapsedMs < 1500, `Expected <1500ms under 1000-agent + 3000-event load, got ${elapsedMs.toFixed(1)}ms`);
  });

  test("wiring & visual hygiene guardrails across MobileAgentsTab, MobileAgentsTabV3, MobileSmartSearchPanel, and CSS", () => {
    const classicSrc = readDesktopFile("src/mobile/MobileAgentsTab.tsx");
    const v3Src = readDesktopFile("src/mobile/MobileAgentsTabV3.tsx");
    const panelSrc = readDesktopFile("src/mobile/MobileSmartSearchPanel.tsx");
    const coreSrc = readDesktopFile("src/mobile/mobileSmartSearch.ts");
    const cssSrc = readDesktopFile("src/styles/mobile-smart-search.css");

    // Both Classic and V3 wire MobileSmartSearchPanel and unified placeholder
    for (const [name, src] of [
      ["MobileAgentsTab.tsx", classicSrc],
      ["MobileAgentsTabV3.tsx", v3Src],
    ] as const) {
      assert.match(src, /<MobileSmartSearchPanel\b/, `${name} must render MobileSmartSearchPanel`);
      assert.match(src, /placeholder=\{MOBILE_SEARCH_PLACEHOLDER\}/, `${name} must use MOBILE_SEARCH_PLACEHOLDER`);
    }

    assert.match(panelSrc, /"搜索空间、标题或消息内容\.\.\."/);
    assert.match(panelSrc, /MOBILE_SEARCH_TIER_ORDER\.map\(/, "Panel must render tiers from MOBILE_SEARCH_TIER_ORDER");
    assert.match(panelSrc, /data-search-tier="space"/);
    assert.match(panelSrc, /data-search-tier="title"/);
    assert.match(panelSrc, /data-search-tier="message"/);
    assert.match(panelSrc, /setPendingChatJump\(/, "Message tap must jump into ChatUI match when agent is live");
    assert.match(panelSrc, /历史会话「/, "Archived Uniflo hit without live agent must inform user via toast");

    // Zero emojis and zero forbidden terms in all newly added files
    const emojiRe = /\p{Extended_Pictographic}/u;
    const forbiddenHexRe = /#(?:fff|000)\b/i;
    const forbiddenHasRe = /:has\(/;
    const forbiddenPeerTerm = new RegExp(`\\bP${"2"}P\\b`, "i");
    const forbiddenBrandA = "\u8c46\u5305";

    for (const [name, src] of [
      ["mobileSmartSearch.ts", coreSrc],
      ["MobileSmartSearchPanel.tsx", panelSrc],
      ["mobile-smart-search.css", cssSrc],
    ] as const) {
      assert.equal(emojiRe.test(src), false, `${name} must not contain emojis`);
      assert.equal(forbiddenPeerTerm.test(src), false, `${name} must not contain forbidden peer acronym`);
      assert.equal(src.includes(forbiddenBrandA), false, `${name} must not contain forbidden brand string`);
    }

    assert.equal(forbiddenHexRe.test(cssSrc), false, "mobile-smart-search.css must use semantic theme tokens, not literal black/white hex");
    assert.equal(forbiddenHasRe.test(cssSrc), false, "mobile-smart-search.css must avoid unsupported :has() selector");
  });
});
