import assert from "node:assert/strict";
import test from "node:test";
import {
  agentSpace,
  agentSubtitle,
  agentTab,
  agentTitle,
  basename,
  compactNum,
  dueTime,
  greeting,
  money,
  relTime,
  shortPath,
  stableHash,
} from "../src/lib/format.ts";
import { fixCjkEmphasis, hasList } from "../src/lib/markdown.ts";
import { modelErrorText } from "../src/lib/modelErrors.ts";
import {
  numTurn,
  shouldWaitForAnswer,
  upsertCallLine,
  type CallLine,
} from "../src/lib/voiceOrder.ts";

/** Deterministic Mulberry32 PRNG (seeded, zero unseeded randomness). */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HAIR = "\u200a";

// ---------------------------------------------------------------------------
// markdown.ts
// ---------------------------------------------------------------------------

test("fixCjkEmphasis inserts hair spaces only where CommonMark flanking fails around CJK punctuation", () => {
  assert.equal(fixCjkEmphasis(""), "");
  assert.equal(fixCjkEmphasis("没有星号的中文。"), "没有星号的中文。");

  // CJK text directly touching **「...」** needs hair spaces on both outer sides
  assert.equal(
    fixCjkEmphasis("说**「引号」**吧"),
    `说${HAIR}**「引号」**${HAIR}吧`,
  );
  // Single-asterisk emphasis with punctuation
  assert.equal(
    fixCjkEmphasis("看*（重点）*啊"),
    `看${HAIR}*（重点）*${HAIR}啊`,
  );
  // Already bounded by whitespace/punctuation: no redundant hair space
  assert.equal(fixCjkEmphasis("疑问。**结果**！"), "疑问。**结果**！");
  assert.equal(fixCjkEmphasis("hello **world** today"), "hello **world** today");

  // Bullet list markers ("* ") are not treated as emphasis delimiters
  assert.equal(fixCjkEmphasis("* 第一项\n* 第二项"), "* 第一项\n* 第二项");

  // Inline code spans remain untouched
  assert.equal(
    fixCjkEmphasis("说明`说**「引号」**吧`和说**「真的」**啊"),
    `说明\`说**「引号」**吧\`和说${HAIR}**「真的」**${HAIR}啊`,
  );

  // Standard fenced code blocks (backticks and tildes) remain untouched
  const fenced = [
    "前文**「加粗」**尾",
    "```ts",
    "const x = '说**「不改」**吧';",
    "```",
    "~~~",
    "说*「也不改」*吧",
    "~~~",
    "后文**「再加粗」**尾",
  ].join("\n");
  const fixed = fixCjkEmphasis(fenced).split("\n");
  assert.equal(fixed[0], `前文${HAIR}**「加粗」**${HAIR}尾`);
  assert.equal(fixed[2], "const x = '说**「不改」**吧';");
  assert.equal(fixed[5], "说*「也不改」*吧");
  assert.equal(fixed[7], `后文${HAIR}**「再加粗」**${HAIR}尾`);
});

test("fixCjkEmphasis is idempotent across 200 seeded mixed CJK/ASCII/code/markdown inputs", () => {
  const rng = createRng(0xc1c7e4f);
  const tokens = [
    "中文",
    "说",
    "「",
    "」",
    "（",
    "）",
    "。",
    " ",
    "**",
    "*",
    "`code**「x」**`",
    "word",
    "\n",
    "\n```\n说**「raw」**吧\n```\n",
    "- ",
    "\u200b",
  ];
  for (let trial = 0; trial < 200; trial++) {
    const n = 1 + Math.floor(rng() * 24);
    let md = "";
    for (let i = 0; i < n; i++) md += tokens[Math.floor(rng() * tokens.length)]!;
    const once = fixCjkEmphasis(md);
    const twice = fixCjkEmphasis(once);
    assert.equal(twice, once, `idempotence violated at trial ${trial}: ${JSON.stringify(md)}`);
    // Stripping inserted hair spaces never changes original text
    assert.equal(once.split(HAIR).join(""), md.split(HAIR).join(""), `content mutated at trial ${trial}`);
  }
});

test("hasList detects markdown bullet and numbered lists with exact indentation and digit boundaries", () => {
  assert.equal(hasList(""), false);
  assert.equal(hasList("plain paragraph"), false);
  assert.equal(hasList("- item"), true);
  assert.equal(hasList("   * item"), true);
  assert.equal(hasList("+ item"), true);
  assert.equal(hasList("1. first"), true);
  assert.equal(hasList("999) max-3-digits"), true);
  assert.equal(hasList("intro\n  2. nested"), true);

  // Off-by-one boundaries: 4 leading spaces (code block), 4 digits, missing space, empty item
  assert.equal(hasList("    - indented code"), false);
  assert.equal(hasList("1000. four digits"), false);
  assert.equal(hasList("-nospace"), false);
  assert.equal(hasList("-   "), false);
  assert.equal(hasList("1. "), false);
});

// ---------------------------------------------------------------------------
// format.ts
// ---------------------------------------------------------------------------

test("basename and shortPath handle POSIX, Windows, trailing slashes, and empty/null inputs", () => {
  assert.equal(basename(undefined), "");
  assert.equal(basename(null), "");
  assert.equal(basename(""), "");
  assert.equal(basename("/Users/demo/project"), "project");
  assert.equal(basename("/Users/demo/project///"), "project");
  assert.equal(basename("C:\\Users\\demo\\repo\\"), "repo");
  assert.equal(basename("C:\\Users\\demo\\repo"), "repo");
  assert.equal(basename("/"), "/");
  assert.equal(basename("single"), "single");

  assert.equal(shortPath(undefined), "");
  assert.equal(shortPath(null), "");
  assert.equal(shortPath(""), "");
  assert.equal(shortPath("/Users/alice/work/app"), "~/work/app");
  assert.equal(shortPath("/home/bob/src"), "~/src");
  assert.equal(shortPath("/home/bob"), "~");
  assert.equal(shortPath("C:\\Users\\alice\\proj"), "~\\proj");
  assert.equal(shortPath("d:\\users\\bob\\proj"), "~\\proj");
  assert.equal(shortPath("/var/log/app"), "/var/log/app");
});

test("relTime obeys all threshold boundary triples and clamps future clock skew", () => {
  const now = 1_750_000_000_000;
  assert.equal(relTime(null, now), "");
  assert.equal(relTime(undefined, now), "");
  assert.equal(relTime(0, now), "");

  // Future timestamps clamp to 刚刚 (negative diff -> 0)
  assert.equal(relTime(now + 60_000, now), "刚刚");
  assert.equal(relTime(now, now), "刚刚");

  // 44s / 45s / 46s boundary
  assert.equal(relTime(now - 44_000, now), "刚刚");
  assert.equal(relTime(now - 45_000, now), "1 分钟前");
  assert.equal(relTime(now - 46_000, now), "1 分钟前");

  // Minutes -> hours boundary
  assert.equal(relTime(now - 59 * 60_000, now), "59 分钟前");
  assert.equal(relTime(now - 60 * 60_000, now), "1 小时前");

  // Hours -> days boundary
  assert.equal(relTime(now - 23 * 3_600_000, now), "23 小时前");
  assert.equal(relTime(now - 24 * 3_600_000, now), "1 天前");

  // Days -> locale date boundary
  assert.equal(relTime(now - 29 * 86_400_000, now), "29 天前");
  const old = relTime(now - 31 * 86_400_000, now);
  assert.ok(old.length > 0 && !old.endsWith("天前"));
});

test("dueTime formats relative countdowns and calendar day labels across boundaries", () => {
  // Use local-time Date constructor so day/hour expectations are timezone-independent
  const base = new Date(2026, 4, 10, 10, 0, 0, 0).getTime(); // May 10, 2026 10:00 local

  assert.equal(dueTime(base, base).rel, "到点了");
  assert.equal(dueTime(base - 5_000, base).rel, "到点了");
  assert.equal(dueTime(base, base).abs, "今天 10:00");

  assert.equal(dueTime(base + 59_999, base).rel, "不到 1 分钟");
  assert.equal(dueTime(base + 60_000, base).rel, "1 分钟后");
  assert.equal(dueTime(base + 59 * 60_000, base).rel, "59 分钟后");

  // 1..3 hours: exact hours vs hours + minutes
  assert.equal(dueTime(base + 60 * 60_000, base).rel, "1 小时后");
  assert.equal(dueTime(base + 95 * 60_000, base).rel, "1 小时 35 分钟后");
  assert.equal(dueTime(base + 179 * 60_000, base).rel, "2 小时 59 分钟后");
  assert.equal(dueTime(base + 180 * 60_000, base).rel, "3 小时后");

  // Day labels: 昨天 / 今天 / 明天 / 后天 / same-year / next-year
  const yesterday = new Date(2026, 4, 9, 9, 5, 0, 0).getTime();
  const tomorrow = new Date(2026, 4, 11, 9, 5, 0, 0).getTime();
  const dayAfter = new Date(2026, 4, 12, 8, 30, 0, 0).getTime();
  const nextWeek = new Date(2026, 4, 20, 14, 15, 0, 0).getTime();
  const nextYear = new Date(2027, 0, 5, 7, 0, 0, 0).getTime();

  assert.equal(dueTime(yesterday, base).abs, "昨天 09:05");
  assert.equal(dueTime(tomorrow, base).abs, "明天 09:05");
  assert.equal(dueTime(dayAfter, base).abs, "后天 08:30");
  assert.ok(dueTime(nextWeek, base).abs.startsWith("5月20日 ") && !dueTime(nextWeek, base).abs.includes("2026年"));
  assert.ok(dueTime(nextYear, base).abs.startsWith("2027年1月5日 "));
  assert.equal(dueTime(dayAfter, base).rel, "2 天后");
});

test("agentTitle, agentSubtitle, agentSpace, agentTab, money, compactNum, greeting, and stableHash", () => {
  const baseAgent = {
    key: "d1:hc:1",
    deviceId: "d1",
    source: "hc" as const,
    localId: "loc-1",
    harness: "claude",
    status: "idle" as const,
    statusSince: 1,
    updatedAt: 1,
    isShell: false,
  };

  // Title fallback precedence: title -> preview -> basename(cwd) -> localId
  assert.equal(agentTitle({ ...baseAgent, title: "  Fix Bug  ", preview: "p", cwd: "/a/b" }), "Fix Bug");
  assert.equal(agentTitle({ ...baseAgent, title: "   ", preview: " Preview ", cwd: "/a/b" }), "Preview");
  assert.equal(agentTitle({ ...baseAgent, cwd: "/Users/demo/myapp" }), "myapp");
  assert.equal(agentTitle({ ...baseAgent }), "loc-1");

  // Subtitle dedupes identical `where` and `basename(cwd)`
  assert.equal(agentSubtitle({ ...baseAgent, where: "app", cwd: "/x/app", turn: 4 }), "app · 第 4 轮");
  assert.equal(agentSubtitle({ ...baseAgent, where: "ws / 1", cwd: "/x/repo", turn: 0 }), "ws / 1 · repo");

  // Space & tab splitting
  assert.equal(agentSpace({ ...baseAgent, where: "测试 / 1 / pane" }), "测试");
  assert.equal(agentTab({ ...baseAgent, where: "测试 / 1 / pane" }), "1 / pane");
  assert.equal(agentSpace({ ...baseAgent, where: "   " }), null);
  assert.equal(agentTab({ ...baseAgent, where: "only-space" }), null);

  // money & compactNum valid domain
  assert.equal(money(undefined), null);
  assert.equal(money(0), "<$0.01");
  assert.equal(money(0.009), "<$0.01");
  assert.equal(money(0.01), "$0.01");
  assert.equal(money(12.345), "$12.35");

  assert.equal(compactNum(undefined), null);
  assert.equal(compactNum(0), "0");
  assert.equal(compactNum(999), "999");
  assert.equal(compactNum(1000), "1k");
  assert.equal(compactNum(15_400), "15k");
  assert.equal(compactNum(1_000_000), "1M");
  assert.equal(compactNum(1_250_000), "1.3M");

  // greeting across all 24 hours
  for (let h = 0; h < 24; h++) {
    const g = greeting(new Date(2026, 0, 1, h, 0, 0));
    const expected = h < 5 ? "夜深啦" : h < 11 ? "早上好" : h < 14 ? "中午好" : h < 18 ? "下午好" : "晚上好";
    assert.equal(g, expected, `hour=${h}`);
  }

  // stableHash determinism, unsigned 32-bit range, low collision rate over 500 keys
  assert.equal(stableHash("workspace-a"), stableHash("workspace-a"));
  const hashes = new Set<number>();
  for (let i = 0; i < 500; i++) {
    const h = stableHash(`space-${i}-中文`);
    assert.ok(Number.isInteger(h) && h >= 0 && h <= 0xffffffff);
    hashes.add(h);
  }
  assert.ok(hashes.size >= 498, `expected low collisions, got ${hashes.size}/500`);
});

// ---------------------------------------------------------------------------
// modelErrors.ts
// ---------------------------------------------------------------------------

test("modelErrorText classifies all provider failure categories, precedence, and fallback", () => {
  assert.deepEqual(modelErrorText(undefined), { title: "没有回话", detail: "" });
  assert.deepEqual(modelErrorText(null), { title: "没有回话", detail: "" });
  assert.deepEqual(modelErrorText("   \n\t "), { title: "没有回话", detail: "" });

  const cases: ReadonlyArray<readonly [string, string]> = [
    ["HTTP 401 Unauthorized", "密钥不对，或这个密钥没有权限"],
    ["HTTP 403 Forbidden", "密钥不对，或这个密钥没有权限"],
    ["invalid_api_key provided", "密钥不对，或这个密钥没有权限"],
    ["密钥无效", "密钥不对，或这个密钥没有权限"],
    ["HTTP 404 model_not_found", "地址或模型名不对，服务商找不到它"],
    ["没有这个模型（404）", "地址或模型名不对，服务商找不到它"],
    ["HTTP 429 too many requests", "被限流了，或额度用完了"],
    ["insufficient_quota 余额不足", "被限流了，或额度用完了"],
    ["HTTP 502 Bad Gateway", "服务商那边出错了，过会儿再试"],
    ["upstream overloaded", "服务商那边出错了，过会儿再试"],
    ["request timed out after 30s", "等太久没回话"],
    ["请求超时 aborted", "等太久没回话"],
    ["fetch failed: ECONNREFUSED 127.0.0.1", "连不上这个地址"],
    ["self-signed certificate in chain", "连不上这个地址"],
    ["model returned empty answer", "它回了空话"],
    ["HTTP 400 Bad Request: invalid temperature", "服务商不接受这个请求，多半是模型名或参数不对"],
    ["  custom weird error  ", "没通"],
  ];

  for (const [raw, expectedTitle] of cases) {
    const out = modelErrorText(raw);
    assert.equal(out.title, expectedTitle, `raw=${raw}`);
    assert.equal(out.detail, raw.trim(), `detail preserved for raw=${raw}`);
  }

  // Rule precedence: 401 auth wins over generic "invalid" (400)
  assert.equal(
    modelErrorText("HTTP 401 invalid api key").title,
    "密钥不对，或这个密钥没有权限",
  );
});

// ---------------------------------------------------------------------------
// voiceOrder.ts
// ---------------------------------------------------------------------------

test("numTurn parses non-negative safe integers and rejects negatives, floats, overflow, and junk", () => {
  assert.equal(numTurn(0), 0);
  assert.equal(numTurn(1), 1);
  assert.equal(numTurn(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
  assert.equal(numTurn("0"), 0);
  assert.equal(numTurn("  42\t\n"), 42);

  for (const bad of [
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    "",
    "   ",
    "-1",
    "+1",
    "1.0",
    "0x10",
    "1e3",
    "9007199254740992", // MAX_SAFE_INTEGER + 1
    null,
    undefined,
    true,
    {},
    [],
  ]) {
    assert.equal(numTurn(bad), undefined, `expected undefined for ${JSON.stringify(bad)}`);
  }
});

test("upsertCallLine orders late user captions before assistant replies, updates in place, and bounds maxLines", () => {
  const initial: CallLine[] = [
    { id: "a:1", role: "assistant", text: "Answer 1", final: false, turn: 1 },
  ];
  // Late user transcript for turn 1 must be placed BEFORE assistant turn 1
  const afterLateUser = upsertCallLine(initial, {
    id: "u:1",
    role: "user",
    text: "Question 1",
    final: true,
    turn: 1,
  });
  assert.deepEqual(
    afterLateUser.map((l) => l.id),
    ["u:1", "a:1"],
  );
  // Input array is not mutated
  assert.equal(initial.length, 1);

  // In-place update preserves existing turn when omitted in update
  const updated = upsertCallLine(afterLateUser, {
    id: "a:1",
    role: "assistant",
    text: "Answer 1 complete",
    final: true,
  });
  assert.equal(updated.length, 2);
  assert.equal(updated[1]!.text, "Answer 1 complete");
  assert.equal(updated[1]!.turn, 1);

  // Seeded out-of-order turn stream: for every turn present in the window, user appears before assistant
  const rng = createRng(0x901ce01);
  let lines: CallLine[] = [];
  const events: CallLine[] = [];
  for (let t = 1; t <= 12; t++) {
    events.push({ id: `u:${t}`, role: "user", text: `U${t}`, final: true, turn: t });
    events.push({ id: `a:${t}`, role: "assistant", text: `A${t}`, final: true, turn: t });
  }
  // Deterministically swap adjacent pairs so assistant sometimes arrives before user for the same turn
  for (let i = 0; i < events.length; i += 2) {
    if (rng() > 0.5) {
      const tmp = events[i]!;
      events[i] = events[i + 1]!;
      events[i + 1] = tmp;
    }
  }
  for (const ev of events) {
    lines = upsertCallLine(lines, ev, 30);
  }
  assert.equal(lines.length, 24);
  for (let t = 1; t <= 12; t++) {
    const uIdx = lines.findIndex((l) => l.id === `u:${t}`);
    const aIdx = lines.findIndex((l) => l.id === `a:${t}`);
    assert.ok(uIdx >= 0 && aIdx >= 0 && uIdx < aIdx, `turn ${t}: user(${uIdx}) must precede assistant(${aIdx})`);
  }

  // Sliding window respects positive maxLines
  let capped: CallLine[] = [];
  for (let i = 1; i <= 10; i++) {
    capped = upsertCallLine(capped, { id: `u:${i}`, role: "user", text: `m${i}`, final: true, turn: i }, 4);
  }
  assert.deepEqual(
    capped.map((l) => l.id),
    ["u:7", "u:8", "u:9", "u:10"],
  );
});

test("shouldWaitForAnswer enforces speaking and turn monotonicity truth table", () => {
  assert.equal(shouldWaitForAnswer(undefined, 5, false), true);
  assert.equal(shouldWaitForAnswer(undefined, 5, true), false);
  assert.equal(shouldWaitForAnswer(6, 5, false), true);
  assert.equal(shouldWaitForAnswer(5, 5, false), false);
  assert.equal(shouldWaitForAnswer(4, 5, false), false);
  assert.equal(shouldWaitForAnswer(6, 5, true), false);
});
