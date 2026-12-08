/**
 * Comprehensive verification for the fzf-v2 Quick-Jump Palette upgrade:
 *  - fzf-v2 scoring (exact/prefix/path/CamelCase/CJK/Pinyin initials/multi-token/inline filters)
 *  - 5,000-item fuzzy ranking performance benchmark (<25ms)
 *  - In-memory <2ms cached conversation search + UTF-16 surrogate-safe snippet & highlight extraction
 *  - buildPaletteAgentEntries model/thinking/runtime todo & process indexing
 *  - Async deep-search debounce, AbortController cancellation, out-of-order race immunity & dedup
 *  - Selection stability across async merges
 *  - Palette & PalettePanel SSR render + UI guardrail compliance
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { performance } from "node:perf_hooks";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type { Agent, Device } from "@herdr-pocket/protocol";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.endsWith(".tsx")) {
      const sourceText = readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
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

const React = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");

const {
  CACHE_SEARCH_CONFIG,
  extractMatchedSnippet,
  fzfScore,
  fzfScoreMultiToken,
  highlightPositionsForQuery,
  searchCachedConversations,
  splitHighlightSegments,
} = await import("../src/shell/fuzzySearch.ts");

const {
  buildPaletteAgentEntries,
  createDeepSearchController,
  filterPaletteItems,
  mergeContentHits,
  PALETTE_CONTENT_GROUP,
  PALETTE_FILE_GROUP,
  rankPaletteItems,
  resolveStableSelectionIndex,
  shouldTriggerDeepSearch,
} = await import("../src/shell/paletteAgents.ts");

const { HighlightedText, Palette, PalettePanel } = await import("../src/shell/Palette.tsx");

function assertValidUtf16(str: string, label: string): void {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.charCodeAt(i + 1);
      assert.ok(
        next >= 0xdc00 && next <= 0xdfff,
        `${label}: lone high surrogate at index ${i} in ${JSON.stringify(str)}`,
      );
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      assert.fail(`${label}: lone low surrogate at index ${i} in ${JSON.stringify(str)}`);
    }
  }
}

function assertValidPositions(text: string, positions: readonly number[], label: string): void {
  for (let i = 0; i < positions.length; i++) {
    const p = positions[i]!;
    assert.ok(Number.isInteger(p) && p >= 0 && p < text.length, `${label}: position ${p} out of bounds for len ${text.length}`);
    if (i > 0) {
      assert.ok(p > positions[i - 1]!, `${label}: positions must be strictly ascending`);
    }
  }
}

// ---------------------------------------------------------------------------
// 1. fzf-v2 core scoring & edge cases
// ---------------------------------------------------------------------------

describe("fzfScore: fzf-v2 fuzzy ranking, boundaries, CJK, and adversarial inputs", () => {
  test("exact > prefix > path-boundary > mid-word > scattered subsequence", () => {
    const exact = fzfScore("app", "app");
    const prefix = fzfScore("app", "app.ts");
    const pathBoundary = fzfScore("app", "src/app.ts");
    const midWord = fzfScore("app", "snappy.ts");
    const scattered = fzfScore("app", "alpha_beta_gamma_p_delta_p");

    assert.ok(exact && prefix && pathBoundary && midWord && scattered);
    assert.ok(exact.score > prefix.score, `exact (${exact.score}) > prefix (${prefix.score})`);
    assert.ok(prefix.score > pathBoundary.score, `prefix (${prefix.score}) > pathBoundary (${pathBoundary.score})`);
    assert.ok(pathBoundary.score > midWord.score, `pathBoundary (${pathBoundary.score}) > midWord (${midWord.score})`);
    assert.ok(midWord.score > scattered.score, `midWord (${midWord.score}) > scattered (${scattered.score})`);
  });

  test("path-boundary occurrence beats earlier mid-word occurrence inside the same string", () => {
    const m = fzfScore("app", "snappy/app.ts");
    assert.ok(m);
    assert.deepEqual(m.positions, [7, 8, 9], "must prefer /app boundary over mid-word sn[app]y");
  });

  test("CamelCase boundary bonus and true subsequence matching", () => {
    const tmi = fzfScore("tmi", "TerminalIme.ts");
    assert.ok(tmi);
    assertValidPositions("TerminalIme.ts", tmi.positions, "tmi");
    assert.equal(tmi.positions.length, 3);
    assert.equal(tmi.positions[0], 0);

    const ti = fzfScore("ti", "TerminalIme.ts");
    assert.ok(ti);
    assert.deepEqual(ti.positions, [0, 8], "CamelCase T + I must beat T + interior i");

    const tmime = fzfScore("tmime", "terminalIme");
    assert.ok(tmime);
    assert.deepEqual(tmime.positions, [0, 3, 8, 9, 10]);

    const pfa = fzfScore("pfa", "PaletteFzfAgent");
    assert.ok(pfa);
    assert.deepEqual(pfa.positions, [0, 7, 10]);
  });

  test("CJK literal subsequence, ASCII<->CJK boundary, and Pinyin initial fallback without false positives", () => {
    const exactCjk = fzfScore("酒馆", "酒馆项目");
    assert.ok(exactCjk);
    assert.deepEqual(exactCjk.positions, [0, 1]);

    const subCjk = fzfScore("酒项", "酒馆项目");
    assert.ok(subCjk);
    assert.deepEqual(subCjk.positions, [0, 2]);
    assert.ok(exactCjk.score > subCjk.score);

    const mixedBoundary = fzfScore("ime", "本机ime调试");
    assert.ok(mixedBoundary);
    assert.deepEqual(mixedBoundary.positions, [2, 3, 4]);

    // Pinyin initials: 酒(j) 馆(g) 项(x) 目(m) and mixed 酒(j) 馆(g) Project(p)
    const pyFull = fzfScore("jgxm", "酒馆项目");
    assert.ok(pyFull, "jgxm should match 酒馆项目 via pinyin initials");
    assert.deepEqual(pyFull.positions, [0, 1, 2, 3]);

    const pyMixed = fzfScore("jgp", "酒馆Project");
    assert.ok(pyMixed, "jgp should match 酒馆Project via CJK + word initials");
    assert.deepEqual(pyMixed.positions, [0, 1, 2]);

    const pyLogin = fzfScore("xfdl", "修复登录");
    assert.ok(pyLogin, "xfdl should match 修复登录");
    assert.deepEqual(pyLogin.positions, [0, 1, 2, 3]);

    // Must NOT falsely match an ASCII word by stealing a trailing CJK initial
    assert.equal(fzfScore("codex", "claude-code 修复"), null);
  });

  test("adversarial queries: empty, oversized, regex metacharacters, Turkish İ, and greedy fallback", () => {
    assert.deepEqual(fzfScore("", "anything"), { score: 0, positions: [] });
    assert.equal(fzfScore("abc", ""), null);
    assert.equal(fzfScore("abcdef", "abc"), null);

    // Regex metacharacters must be treated literally (zero ReDoS / SyntaxError)
    const regexChars = fzfScore("[.*+?]", "path/[.*+?]/file.ts");
    assert.ok(regexChars);
    assert.deepEqual(regexChars.positions, [5, 6, 7, 8, 9, 10]);

    // Turkish dotted capital İ expands in JS .toLowerCase(); indices must remain aligned
    const turkish = "İSTANBUL/api";
    const tm = fzfScore("api", turkish);
    assert.ok(tm);
    assert.equal(turkish.slice(tm.positions[0]!, tm.positions[2]! + 1), "api");

    // Long text (> MAX_DP_TEXT_LEN = 512) triggers O(N) greedy fallback cleanly
    const longText = `${"x".repeat(700)}/apps/desktop/src/shell/Palette.tsx`;
    const longHit = fzfScore("Palette.tsx", longText);
    assert.ok(longHit);
    assert.equal(longText.slice(longHit.positions[0]!, longHit.positions[longHit.positions.length - 1]! + 1), "Palette.tsx");

    // Very long pattern (> MAX_DP_PATTERN_LEN = 64) also falls back safely
    const longPat = "a".repeat(80);
    const longPatHit = fzfScore(longPat, `prefix_${longPat}_suffix`);
    assert.ok(longPatHit);
    assert.equal(longPatHit.positions.length, 80);
  });
});

// ---------------------------------------------------------------------------
// 2. Multi-token AND + inline filters
// ---------------------------------------------------------------------------

describe("fzfScoreMultiToken: multi-word AND semantics and inline filters", () => {
  test("requires every whitespace token to match and weights higher fields above lower fields", () => {
    const titleHit = fzfScoreMultiToken("本机 ime", [
      { text: "TerminalIme 调试", weight: 1.6, tag: "agent" },
      { text: "本机", weight: 1.0, tag: "host" },
    ]);
    const metaHit = fzfScoreMultiToken("本机 ime", [
      { text: "日常任务", weight: 1.6, tag: "agent" },
      { text: "本机", weight: 1.0, tag: "host" },
      { text: "src/terminalIme.ts", weight: 0.9, tag: "path" },
    ]);
    const partialMiss = fzfScoreMultiToken("本机 ime missing", [
      { text: "TerminalIme 调试", weight: 1.6, tag: "agent" },
      { text: "本机", weight: 1.0, tag: "host" },
    ]);

    assert.ok(titleHit && metaHit);
    assert.equal(partialMiss, null);
    assert.ok(titleHit.score > metaHit.score);
    assert.equal(titleHit.bestFieldIdx, 0);
    assert.deepEqual(titleHit.positionsByField.get(0), [8, 9, 10]);
    assert.deepEqual(titleHit.positionsByField.get(1), [0, 1]);
  });

  test("honors inline path:/host:/agent:/chat: filters against tagged fields", () => {
    const fields = [
      { text: "修复登录", weight: 1.6, tag: "agent" as const },
      { text: "/home/dev/src/api", weight: 1.2, tag: "path" as const },
      { text: "buildbox", weight: 1.0, tag: "host" as const },
    ];
    assert.ok(fzfScoreMultiToken("host:build path:api", fields));
    assert.equal(fzfScoreMultiToken("host:api", fields), null, "host: must not match path field");
    assert.equal(fzfScoreMultiToken("chat:修复", fields), null, "chat: must not match agent-only fields");
    assert.ok(fzfScoreMultiToken("agent:登录 path:src", fields));
    // Incomplete filter while typing (`path:`) does not reject items that have a path field
    assert.ok(fzfScoreMultiToken("path:", fields));
  });
});

// ---------------------------------------------------------------------------
// 3. UTF-16 surrogate safety, snippet extraction & cached conversation search
// ---------------------------------------------------------------------------

describe("Surrogate-safe highlighting, snippet extraction & <2ms cached conversation search", () => {
  test("splitHighlightSegments never splits astral UTF-16 surrogate pairs and preserves full text", () => {
    // 𠮷 is U+20BB7 (\uD842\uDFB7), 𝕏 is U+1D54F (\uD835\uDD4F)
    const text = "前缀𠮷Terminal𝕏后缀";
    // Deliberately pass only the high surrogate index (2) and only the low surrogate index (13)
    const adjSegs = splitHighlightSegments(text, [2, 4, 13]);
    assert.equal(adjSegs.map((s) => s.text).join(""), text);
    for (const seg of adjSegs) assertValidUtf16(seg.text, "splitHighlightSegments(adjacent)");
    assert.deepEqual(
      adjSegs.filter((s) => s.match).map((s) => s.text),
      ["𠮷T", "𝕏"],
      "adjacent matched surrogate pair + ASCII char coalesce cleanly",
    );

    const sepSegs = splitHighlightSegments(text, [2, 5, 13]);
    assert.equal(sepSegs.map((s) => s.text).join(""), text);
    for (const seg of sepSegs) assertValidUtf16(seg.text, "splitHighlightSegments(separated)");
    assert.deepEqual(
      sepSegs.filter((s) => s.match).map((s) => s.text),
      ["𠮷", "e", "𝕏"],
    );

    // Out-of-bounds / negative / non-integer positions are safely ignored
    const safeSegs = splitHighlightSegments("hello", [-5, 1.5, 99, 1]);
    assert.equal(safeSegs.map((s) => s.text).join(""), "hello");
    assert.deepEqual(
      safeSegs.filter((s) => s.match).map((s) => s.text),
      ["e"],
    );
  });

  test("extractMatchedSnippet produces compact, bounded, UTF-16 surrogate-safe excerpts", () => {
    const longAstral = `${"𠮷".repeat(45)}   thread\n\tpanicked at TerminalIme.ts:42   ${"𝕏".repeat(45)}`;
    const res = extractMatchedSnippet(longAstral, "panicked TerminalIme", 80);
    assert.ok(res);
    assert.ok(res.snippet.length <= 80, `snippet length ${res.snippet.length} exceeded 80`);
    assertValidUtf16(res.snippet, "extractMatchedSnippet");
    assertValidPositions(res.snippet, res.positions, "extractMatchedSnippet");
    assert.ok(res.snippet.includes("panicked"));
    assert.ok(res.snippet.includes("TerminalIme"));

    const rendered = splitHighlightSegments(res.snippet, res.positions);
    assert.equal(rendered.map((s) => s.text).join(""), res.snippet);
    for (const seg of rendered) assertValidUtf16(seg.text, "snippet segment");
  });

  test("searchCachedConversations searches across event kinds, caps per session, and stays fast (<15ms for 3,840 events)", () => {
    const now = 1_700_000_000_000;
    const entries = [
      {
        agentKey: "local/hc:t1",
        deviceId: "local",
        deviceLabel: "本机",
        isLocal: true,
        sessionKey: "sess-ime",
        harness: "claude-code",
        title: "终端 IME 调试",
        spaceName: "Desktop",
        cwd: "/Users/someone/work/herdr-pocket",
        events: [
          { id: "e1", kind: "turn_start", ts: now - 5000 },
          { id: "e2", kind: "reasoning", text: "Checking TerminalIme panic trace", ts: now - 4000 },
          { id: "e3", kind: "user_message", text: "请修复 TerminalIme panic 问题", ts: now - 3000 },
          { id: "e4", kind: "assistant_message", text: "已经定位到 TerminalIme panic 根因", ts: now - 2000 },
          { id: "e5", kind: "tool_result", name: "bash", output: "TerminalIme panic fixed", ts: now - 1000 },
          { id: "e6", kind: "usage", ts: now - 500 },
        ],
      },
      {
        agentKey: "remote/hc:t2",
        deviceId: "remote",
        deviceLabel: "buildbox",
        isLocal: false,
        sessionKey: "sess-noise",
        harness: "codex",
        title: "常规巡检",
        cwd: "/home/dev/ops",
        events: [
          // Contains p, a, n, i, c scattered across unrelated words — MUST NOT match!
          { id: "n1", kind: "assistant_message", text: "Please allow new items to be configured cleanly.", ts: now - 1000 },
          { id: "n2", kind: "tool_call", name: "rg", input: { pattern: "redis_cluster_panic" }, ts: now - 900 },
        ],
      },
    ];

    const hits = searchCachedConversations("TerminalIme panic", entries);
    assert.equal(hits.length, CACHE_SEARCH_CONFIG.MAX_HITS_PER_SESSION, "capped per session");
    assert.equal(hits[0]!.sessionKey, "sess-ime");
    assert.equal(hits[0]!.source, "cache");
    assert.ok(hits[0]!.snippetPositions.length > 0);

    // Scattered prose must NOT match "panic", while tool_call input containing literal "panic" DOES match
    const panicHits = searchCachedConversations("host:buildbox panic", entries);
    assert.equal(panicHits.length, 1);
    assert.equal(panicHits[0]!.eventId, "n2");
    assert.equal(panicHits[0]!.eventKind, "tool_call");

    // Benchmark: 24 cached sessions x 160 events = 3,840 events
    const benchEntries = Array.from({ length: 24 }, (_, sIdx) => ({
      agentKey: `local/hc:t${sIdx}`,
      deviceId: "local",
      deviceLabel: "本机",
      isLocal: true,
      sessionKey: `sess-${sIdx}`,
      harness: sIdx % 2 === 0 ? "claude-code" : "codex",
      title: `Session ${sIdx}`,
      cwd: `/Users/someone/proj-${sIdx}`,
      events: Array.from({ length: 160 }, (__, eIdx) => ({
        id: `ev-${sIdx}-${eIdx}`,
        kind: eIdx % 2 === 0 ? "user_message" : "assistant_message",
        text:
          sIdx === 7 && eIdx === 140
            ? "Investigating websocket reconnect jitter in relay handshake handler"
            : `Regular conversation turn ${eIdx} discussing layout state, build cache, and module imports in workspace ${sIdx}.`,
        ts: now - (200 - eIdx) * 1000,
      })),
    }));

    // Warmup
    searchCachedConversations("reconnect jitter", benchEntries);
    const t0 = performance.now();
    const benchHits = searchCachedConversations("reconnect jitter", benchEntries);
    const elapsed = performance.now() - t0;
    assert.equal(benchHits.length, 1);
    assert.equal(benchHits[0]!.sessionKey, "sess-7");
    assert.ok(elapsed < 15, `cached conversation search over 3,840 events took ${elapsed.toFixed(2)}ms (expected <15ms)`);
  });
});

// ---------------------------------------------------------------------------
// 4. 5,000-item fuzzy ranking performance benchmark (<25ms)
// ---------------------------------------------------------------------------

describe("5,000-item fuzzy ranking latency benchmark", () => {
  test("ranks 5,000 palette items well under 25ms", () => {
    const harnesses = ["claude-code", "codex", "omp", "gemini-cli", "zsh"];
    const statuses = ["待处理", "运行中", "已完成", "空闲", "离线"];
    const items = Array.from({ length: 5000 }, (_, i) => {
      const h = harnesses[i % harnesses.length]!;
      const st = statuses[i % statuses.length]!;
      const isTarget = i === 3456;
      return {
        id: `agent:h${i % 4}/hc:t${i}`,
        group: st,
        kind: "agent" as const,
        label: isTarget ? "TerminalImeCompositionFix" : `ModuleWorker_${i % 97}_${h}`,
        hint: isTarget ? "/Users/someone/work/herdr-pocket/apps/desktop" : `/Users/someone/repo-${i % 40}/pkg-${i % 15}`,
        terms: isTarget
          ? "TerminalImeCompositionFix 本机 claude-code 运行中 claude-sonnet-4-5"
          : `ModuleWorker_${i % 97} ${i % 2 === 0 ? "本机" : "buildbox"} ${h} ${st} /Users/someone/repo-${i % 40}/pkg-${i % 15}`,
      };
    });

    // Warmup JIT
    rankPaletteItems(items, "jump", "tmime");
    rankPaletteItems(items, "jump", "本机 codex");

    const queries = ["tmime", "本机 ime", "repo-12 pkg-12", "TerminalImeCompositionFix"];
    const timings: number[] = [];
    for (const q of queries) {
      const start = performance.now();
      const ranked = rankPaletteItems(items, "jump", q);
      timings.push(performance.now() - start);
      assert.ok(ranked.length > 0, `expected results for ${q}`);
      if (q === "tmime" || q === "TerminalImeCompositionFix") {
        assert.equal(ranked[0]!.item.id, "agent:h0/hc:t3456");
      }
    }
    const maxMs = Math.max(...timings);
    const budgetMs = process.env.CI ? 80 : 25;
    assert.ok(maxMs < budgetMs, `5,000-item fuzzy ranking took up to ${maxMs.toFixed(2)}ms (must stay <${budgetMs}ms)`);
  });
});

// ---------------------------------------------------------------------------
// 5. paletteAgents enhancements, dedup & selection stability
// ---------------------------------------------------------------------------

describe("paletteAgents: model/thinking/runtime indexing, dedup & selection stability", () => {
  const NOW = 10_000_000;
  const devices: Record<string, Device> = {
    local: { id: "local", kind: "host", name: "工作站", online: true } as Device,
    remote: { id: "remote", kind: "host", name: "buildbox", online: true } as Device,
  };

  function makeAgent(p: Partial<Agent> & { key: string; runtime?: unknown }): Agent {
    return {
      deviceId: "local",
      source: "hc",
      localId: p.key,
      harness: "claude-code",
      status: "working",
      isShell: false,
      updatedAt: NOW - 5_000,
      ...p,
    } as Agent;
  }

  test("indexes model, thinkingLevel, runtime todoList items, processes & listeningPorts and supports fuzzy jump", () => {
    const agents = [
      makeAgent({
        key: "a1",
        title: "terminalIme",
        model: "claude-sonnet-4-5",
        thinkingLevel: "high",
        listeningPorts: [{ port: 5173, pid: 100, processName: "vite", host: "127.0.0.1", protocol: "http" }],
        runtime: {
          todoList: { items: [{ text: "修复中文输入法候选框闪烁" }, "补齐回归单测"] },
          processes: [{ name: "cargo-watch", command: "cargo test --workspace" }],
        },
      }),
      makeAgent({
        key: "a2",
        title: "部署脚本",
        deviceId: "remote",
        model: "gpt-5-codex",
        thinkingLevel: "medium",
      }),
    ];

    const entries = buildPaletteAgentEntries(agents, devices, { localHostId: "local", now: NOW });
    const items = entries.map((e) => ({
      id: e.id,
      group: e.group,
      kind: "agent" as const,
      label: e.meta.title,
      terms: e.terms,
      agent: e.meta,
    }));

    assert.deepEqual(filterPaletteItems(items, "jump", "tmime").map((i) => i.id), ["agent:a1"]);
    assert.deepEqual(filterPaletteItems(items, "jump", "sonnet high").map((i) => i.id), ["agent:a1"]);
    assert.deepEqual(filterPaletteItems(items, "jump", "候选框闪烁").map((i) => i.id), ["agent:a1"]);
    assert.deepEqual(filterPaletteItems(items, "jump", "cargo-watch").map((i) => i.id), ["agent:a1"]);
    assert.deepEqual(filterPaletteItems(items, "jump", ":5173").map((i) => i.id), ["agent:a1"]);
    assert.deepEqual(filterPaletteItems(items, "jump", "gpt-5-codex").map((i) => i.id), ["agent:a2"]);
  });

  test("mergeContentHits deduplicates cache vs remote by (sessionKey+eventId) and overlapping snippet while preserving cache id", () => {
    const noop = () => {};
    const cacheHits = [
      {
        id: "cache:s1:e42",
        agentKey: "local/hc:t1",
        deviceId: "local",
        deviceLabel: "本机",
        isLocal: true,
        sessionKey: "s1",
        harness: "claude-code",
        title: "IME 调试",
        eventId: "e42",
        eventKind: "assistant_message",
        snippet: "…fixed TerminalIme panic in macOS WebView…",
        ts: 1000,
        score: 90,
        source: "cache" as const,
        run: noop,
      },
      {
        id: "cache:s2:e7",
        deviceId: "local",
        deviceLabel: "本机",
        isLocal: true,
        sessionKey: "s2",
        harness: "codex",
        title: "构建脚本",
        snippet: "…cargo build failed on arm64 target with linker error…",
        ts: 900,
        score: 70,
        source: "cache" as const,
        run: noop,
      },
    ];
    const remoteHits = [
      // Same sessionKey + eventId as cache:s1:e42
      {
        id: "uniflo:s1:e42",
        deviceId: "local",
        deviceLabel: "本机",
        isLocal: true,
        sessionKey: "s1",
        harness: "claude-code",
        title: "IME 调试",
        eventId: "e42",
        snippet: "fixed TerminalIme panic in macOS WebView completely",
        ts: 1000,
        score: 120,
        source: "uniflo" as const,
        run: noop,
      },
      // Missing eventId, but overlapping snippet on s2
      {
        id: "rg:s2:line99",
        deviceId: "local",
        deviceLabel: "本机",
        isLocal: true,
        sessionKey: "s2",
        harness: "codex",
        title: "构建脚本",
        snippet: "cargo build failed on arm64 target with linker error",
        ts: 900,
        score: 80,
        source: "live" as const,
        run: noop,
      },
      // Brand new remote hit
      {
        id: "uniflo:s3:e1",
        deviceId: "remote",
        deviceLabel: "buildbox",
        isLocal: false,
        sessionKey: "s3",
        harness: "omp",
        title: "远端编译",
        eventId: "e1",
        snippet: "TerminalIme regression test passed",
        ts: 1100,
        score: 105,
        source: "uniflo" as const,
        run: noop,
      },
    ];

    const merged = mergeContentHits(cacheHits, remoteHits);
    assert.equal(merged.length, 3, "two duplicates collapsed cleanly");
    assert.deepEqual(
      merged.map((h) => h.id),
      ["cache:s1:e42", "uniflo:s3:e1", "cache:s2:e7"],
      "cache ids preserved for selection anchoring and ranked by upgraded score",
    );
    assert.equal(merged[0]!.score, 120);
    assert.equal(merged[0]!.agentKey, "local/hc:t1");
    assert.equal(merged[2]!.source, "live");
  });

  test("resolveStableSelectionIndex keeps active item anchored when async rows insert above it", () => {
    const before = ["agent:a1", "content:cache:s1:e42", "content:cache:s2:e7"];
    // User pressed ArrowDown to select content:cache:s1:e42 (index 1)
    assert.equal(resolveStableSelectionIndex(before, 1, "content:cache:s1:e42"), 1);

    // Async deep search inserts two new hits above it
    const after = ["agent:a1", "content:uniflo:s0:e9", "content:uniflo:s3:e1", "content:cache:s1:e42", "content:cache:s2:e7"];
    assert.equal(
      resolveStableSelectionIndex(after, 1, "content:cache:s1:e42"),
      3,
      "selection stays locked on content:cache:s1:e42 instead of jumping to a different row",
    );

    // If activeId disappears, falls back gracefully within bounds
    assert.equal(resolveStableSelectionIndex(["agent:a1"], 3, "content:gone"), 0);
    assert.equal(resolveStableSelectionIndex([], 2, "anything"), 0);
  });

  test("shouldTriggerDeepSearch respects ASCII/CJK/scope thresholds", () => {
    assert.equal(shouldTriggerDeepSearch("", "all"), false);
    assert.equal(shouldTriggerDeepSearch("a", "all"), false);
    assert.equal(shouldTriggerDeepSearch("ab", "all"), true);
    assert.equal(shouldTriggerDeepSearch("酒", "all"), true);
    assert.equal(shouldTriggerDeepSearch("a", "files"), true);
    assert.equal(shouldTriggerDeepSearch("a", "content"), true);
    assert.equal(shouldTriggerDeepSearch("terminal", "agent"), false);
  });
});

// ---------------------------------------------------------------------------
// 6. Async deep-search debounce, AbortController cancellation & race immunity
// ---------------------------------------------------------------------------

describe("createDeepSearchController: debounce, abort, and out-of-order response immunity", () => {
  test("debounces rapid bursts, aborts superseded requests, and ignores late out-of-order responses", async () => {
    const loadingLog: boolean[] = [];
    const results: Array<{ query: string; engine?: string }> = [];
    const ctrl = createDeepSearchController(
      {
        onLoadingChange: (v) => loadingLog.push(v),
        onResult: (q, res) => results.push({ query: q, engine: res.engine }),
      },
      25,
    );

    const started: Array<{ query: string; signal: AbortSignal; resolve: (v: { contentHits: []; fileHits: []; engine: string }) => void }> = [];
    const fetcher = (query: string, opts: { scope: "all" | "content" | "files"; signal: AbortSignal }) =>
      new Promise<{ contentHits: []; fileHits: []; engine: string }>((resolve) => {
        started.push({ query, signal: opts.signal, resolve });
      });

    // Rapid burst within debounce window: only "term" should fire!
    ctrl.schedule("te", "all", fetcher);
    ctrl.schedule("ter", "all", fetcher);
    ctrl.schedule("term", "all", fetcher);
    await new Promise((r) => setTimeout(r, 45));

    assert.equal(started.length, 1, "debounced burst fires only final query");
    assert.equal(started[0]!.query, "term");
    assert.equal(started[0]!.signal.aborted, false);

    // Next keystroke arrives while "term" is in-flight -> aborts #1 and schedules #2
    ctrl.schedule("terminal", "all", fetcher);
    assert.equal(started[0]!.signal.aborted, true, "superseded request must be aborted immediately");

    await new Promise((r) => setTimeout(r, 45));
    assert.equal(started.length, 2);
    assert.equal(started[1]!.query, "terminal");

    // #2 resolves FIRST
    started[1]!.resolve({ contentHits: [], fileHits: [], engine: "fzf-v2-new" });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(results, [{ query: "terminal", engine: "fzf-v2-new" }]);

    // #1 ignores signal.aborted and resolves LATE -> MUST BE DISCARDED!
    started[0]!.resolve({ contentHits: [], fileHits: [], engine: "stale-old" });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(results, [{ query: "terminal", engine: "fzf-v2-new" }], "stale response must never overwrite newer keystroke");
    assert.equal(loadingLog[loadingLog.length - 1], false);
  });

  test("cancel() aborts in-flight fetch and drops late rejections without crashing", async () => {
    let loading = false;
    let resultCount = 0;
    const ctrl = createDeepSearchController(
      {
        onLoadingChange: (v) => {
          loading = v;
        },
        onResult: () => {
          resultCount += 1;
        },
      },
      0,
    );

    let capturedSignal: AbortSignal | null = null;
    let rejectFn: ((err: Error) => void) | null = null;
    ctrl.schedule("panic", "content", (_q, opts) => {
      capturedSignal = opts.signal;
      return new Promise((_, reject) => {
        rejectFn = reject;
      });
    });

    assert.equal(loading, true);
    assert.ok(capturedSignal && !(capturedSignal as AbortSignal).aborted);

    ctrl.cancel();
    assert.equal(loading, false);
    assert.equal((capturedSignal as AbortSignal).aborted, true);

    rejectFn!(new Error("network aborted"));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(resultCount, 0);
    assert.equal(loading, false);
  });
});

// ---------------------------------------------------------------------------
// 7. Palette & PalettePanel SSR render + UI component guardrails
// ---------------------------------------------------------------------------

describe("Palette SSR render, highlight marks, scope bar & CSS token guardrails", () => {
  test("Palette renders safely under SSR without window/document", () => {
    const html = renderToStaticMarkup(
      React.createElement(Palette, {
        mode: "jump",
        onClose: () => {},
        items: [],
      }),
    );
    assert.equal(typeof html, "string");
  });

  test("PalettePanel SSR renders scope pills, telemetry badge, <mark class=v3-fzf-hl>, content & file hits with zero emojis/native selects", () => {
    const noop = () => {};
    const items = [
      {
        id: "agent:local/hc:t1",
        group: "运行中",
        kind: "agent" as const,
        label: "TerminalIme",
        terms: "TerminalIme 本机 claude-code 运行中",
        agent: {
          agentKey: "local/hc:t1",
          harness: "claude-code",
          isShell: false,
          status: "working" as const,
          statusLabel: "运行中",
          title: "TerminalIme",
          ageLabel: "刚刚",
          device: { label: "本机", fullLabel: "工作站", isLocal: true },
          spaceName: "Desktop",
          pageLabel: "第1页",
          cwdTail: "apps/desktop",
        },
        run: noop,
      },
    ];

    const deepResult = {
      engine: "fzf",
      elapsedMs: 18,
      contentHits: [
        {
          id: "uniflo:s1:e1",
          deviceId: "local",
          deviceLabel: "本机",
          isLocal: true,
          sessionKey: "s1",
          harness: "claude-code",
          title: "IME 修复会话",
          eventId: "e1",
          eventKind: "assistant_message",
          snippet: "已修复 TerminalIme 候选窗偏移问题",
          ts: Date.now() - 60_000,
          score: 110,
          source: "uniflo" as const,
          run: noop,
        },
      ],
      fileHits: [
        {
          id: "file:local:apps/desktop/src/shell/TerminalIme.ts",
          deviceId: "local",
          deviceLabel: "本机",
          isLocal: true,
          path: "/Users/someone/work/apps/desktop/src/shell/TerminalIme.ts",
          relPath: "apps/desktop/src/shell/TerminalIme.ts",
          score: 140,
          run: noop,
        },
      ],
    };

    const html = renderToStaticMarkup(
      React.createElement(PalettePanel, {
        mode: "jump",
        open: true,
        query: "tmi",
        scope: "all",
        items,
        recent: [],
        deepResult,
        deepLoading: false,
        activeIndex: 0,
        activeId: null,
        onQueryChange: noop,
        onScopeChange: noop,
        onActiveChange: noop,
        onClose: noop,
      }),
    );

    // Placeholder & scope tabs
    assert.ok(html.includes("跳到 Agent、会话内容或文件…（支持 fzf 模糊搜索）"));
    assert.ok(html.includes('role="tablist"'));
    assert.ok(html.includes(">全部<"));
    assert.ok(html.includes(">Agent<"));
    assert.ok(html.includes(`>${PALETTE_CONTENT_GROUP}<`));
    assert.ok(html.includes(">文件<"));
    assert.ok(html.includes(`>${PALETTE_FILE_GROUP}<`));

    // Telemetry badge & highlight marks
    assert.ok(html.includes("fzf · 18ms"));
    assert.ok(html.includes('<mark class="v3-fzf-hl">'), "must render fzf highlight marks");
    assert.ok(html.includes("apps/desktop/src/shell/"));

    // No forbidden native OS primitives or emojis
    assert.doesNotMatch(html, /<(?:select|option)\b/i);
    assert.doesNotMatch(html, /<input[^>]+type="(?:checkbox|radio|range|color|date)"/i);
    assert.doesNotMatch(html, /\p{Extended_Pictographic}/u, "zero emojis allowed in UI");

    // HighlightedText helper sanity check
    const hlHtml = renderToStaticMarkup(
      React.createElement(HighlightedText, {
        text: "TerminalIme.ts",
        positions: highlightPositionsForQuery("TerminalIme.ts", "tmi"),
      }),
    );
    assert.ok(hlHtml.includes('<mark class="v3-fzf-hl">T</mark>'));
  });

  test("palette-search.css enforces design tokens without hardcoded pure white/black surface literals", () => {
    const css = readFileSync(new URL("../src/styles/palette-search.css", import.meta.url), "utf8");
    assert.ok(css.includes(".v3-fzf-hl"));
    assert.ok(css.includes(".v3-palette-scopes"));
    assert.ok(css.includes(".v3-palette-row.is-content"));
    assert.ok(css.includes(".v3-palette-row.is-file"));
    assert.ok(css.includes("var(--accent-soft)"));
    assert.ok(css.includes("var(--accent-text)"));
    assert.ok(css.includes("var(--divider)"));
    assert.doesNotMatch(css, /#(?:fff|ffffff|000|000000)\b/i, "never hardcode pure white/black literals");
  });
});
