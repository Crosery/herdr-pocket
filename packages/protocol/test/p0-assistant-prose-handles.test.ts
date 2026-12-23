/**
 * Permanent P0 Protocol Regression Suite (`TICK-B12-PROSE-HANDLE-DEDUP`):
 * - Verifies `clipAgentTitleHandle` clips Latin/ASCII-word and mixed titles cleanly on word
 *   boundaries (<= 22 chars, never mid-word like "Colleagu", no dangling punctuation like
 *   "AI Real-", no truncated single-letter orphans like "Uniflo F"), keeps mixed titles like
 *   "VOD开发 性能压测" intact, and strictly preserves 8-char CJK collision parity.
 * - Verifies `deriveMeaningfulDetailLabel` extracts natural `Label：summary` / `Label: summary`
 *   pairs without mis-splitting URLs, timestamps (`15:47`), drive paths, or `file:line`, and
 *   falls back to calm headings without ever emitting mechanical `"细节 1" / "细节 2"`.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  FALLBACK_DETAIL_LABELS,
  MAX_ASCII_HANDLE_CHARS,
  MAX_CJK_HANDLE_CHARS,
  MAX_DETAIL_LABEL_CHARS,
  clipAgentTitleHandle,
  deriveMeaningfulDetailLabel,
  fallbackDetailLabel,
} from "../src/index.ts";

function createMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("P0 Protocol: clipAgentTitleHandle (word-boundary Latin + CJK 8-char parity)", () => {
  test("clips English multi-word titles strictly on word boundaries without mid-word chops", () => {
    assert.equal(clipAgentTitleHandle("Colleague Communication"), "Colleague");
    assert.equal(clipAgentTitleHandle("AI Real-time"), "AI Real-time");
    assert.equal(clipAgentTitleHandle("AI Real-time Voice"), "AI Real-time Voice");
    assert.equal(clipAgentTitleHandle("AI Real-time Voice Sync"), "AI Real-time Voice");
    assert.equal(clipAgentTitleHandle("Uniflo Fix Verification"), "Uniflo Fix");
    assert.equal(clipAgentTitleHandle("Monitor Tavern Logs"), "Monitor Tavern Logs");
    assert.equal(clipAgentTitleHandle("Monitor Tavern Logs Rotation"), "Monitor Tavern Logs");
    assert.equal(clipAgentTitleHandle("Task A"), "Task A");
    assert.equal(clipAgentTitleHandle("Task B"), "Task B");
    assert.equal(clipAgentTitleHandle("v050-ui"), "v050-ui");
  });

  test("handles hyphen/underscore/slash/colon separators, dangling punctuation, and truncated single-letter orphans", () => {
    assert.equal(clipAgentTitleHandle("AI Real-time-Sync-Pipeline"), "AI Real-time-Sync");
    assert.equal(clipAgentTitleHandle("Alpha-Beta-Gamma-Delta-Epsilon"), "Alpha-Beta-Gamma-Delta");
    assert.equal(clipAgentTitleHandle("Alpha-Beta-Gamma-DeltaX"), "Alpha-Beta-Gamma");
    assert.equal(clipAgentTitleHandle("Colleague_Communication"), "Colleague");
    assert.equal(clipAgentTitleHandle("foo/bar/baz/qux/component"), "foo/bar/baz/qux");
    assert.equal(clipAgentTitleHandle("API: SuperLongEndpointRefactoring"), "API");
    assert.equal(clipAgentTitleHandle("AI Real-"), "AI Real");
    assert.equal(clipAgentTitleHandle("Monitor Tavern:"), "Monitor Tavern");
    assert.equal(clipAgentTitleHandle("Uniflo Fix - "), "Uniflo Fix");
    assert.equal(clipAgentTitleHandle("Alpha-Beta-Gamma-D-Epsilon"), "Alpha-Beta-Gamma");
    assert.equal(clipAgentTitleHandle("Project Verification X Run"), "Project Verification");
    assert.equal(clipAgentTitleHandle("AI Real-time - A - B SuperLong"), "AI Real-time");
  });

  test("preserves mixed CJK/ASCII titles like 'VOD开发 性能压测' while enforcing 8-char CJK-dominant cap", () => {
    assert.equal(clipAgentTitleHandle("VOD开发 性能压测"), "VOD开发 性能压测");
    assert.equal(clipAgentTitleHandle("VOD开发 性能压测 VerificationSuite"), "VOD开发 性能压测");

    // Pure CJK and CJK-majority titles MUST retain MAX_CJK_HANDLE_CHARS = 8 collision parity
    assert.equal(clipAgentTitleHandle("同一个标题的两个任务甲"), "同一个标题的两个");
    assert.equal(clipAgentTitleHandle("同一个标题的两个任务乙"), "同一个标题的两个");
    assert.equal(
      clipAgentTitleHandle("同一个标题的两个任务甲"),
      clipAgentTitleHandle("同一个标题的两个任务乙"),
    );
    assert.equal(clipAgentTitleHandle("修复支付回调重复入账的问题"), "修复支付回调重复");
    assert.equal(clipAgentTitleHandle("123修复支付回调重复入账"), "123修复支付回");
    assert.equal(Array.from(clipAgentTitleHandle("修复支付回调重复入账的问题")).length, MAX_CJK_HANDLE_CHARS);
  });

  test("handles overlong unbroken single Latin tokens, whitespace normalization, and empty inputs safely", () => {
    const unbroken = "supercalifragilisticexpialidocious";
    const clipped = clipAgentTitleHandle(unbroken);
    assert.equal(clipped, unbroken.slice(0, MAX_ASCII_HANDLE_CHARS));
    assert.equal(Array.from(clipped).length, MAX_ASCII_HANDLE_CHARS);

    assert.equal(clipAgentTitleHandle(""), "");
    assert.equal(clipAgentTitleHandle("   \n\t\r  "), "");
    assert.equal(clipAgentTitleHandle("  Hello   \n\t  World  "), "Hello World");
    assert.equal(clipAgentTitleHandle("---"), "---");
  });

  test("seeded 200-case property-based invariant check on clipAgentTitleHandle", () => {
    const rng = createMulberry32(0x0346_b121);
    const asciiWords = [
      "Colleague",
      "Communication",
      "Uniflo",
      "Fix",
      "Verification",
      "Monitor",
      "Tavern",
      "Logs",
      "Real-time",
      "Voice",
      "Sync",
      "Relay",
      "Gateway",
      "Pipeline",
      "A",
      "X",
    ];
    const seps = [" ", " ", "-", "_", "/", ": "];
    const cjkPhrases = ["支付回调", "日志排查", "性能压测", "接口联调", "状态同步"];

    for (let i = 0; i < 200; i += 1) {
      const isCjkCase = rng() < 0.3;
      let raw: string;
      if (isCjkCase) {
        const count = 2 + Math.floor(rng() * 3);
        raw = Array.from({ length: count }, () => cjkPhrases[Math.floor(rng() * cjkPhrases.length)]!).join("");
      } else {
        const count = 2 + Math.floor(rng() * 4);
        let acc = asciiWords[Math.floor(rng() * asciiWords.length)]!;
        for (let k = 1; k < count; k += 1) {
          acc += seps[Math.floor(rng() * seps.length)]! + asciiWords[Math.floor(rng() * asciiWords.length)]!;
        }
        raw = acc;
      }

      const out = clipAgentTitleHandle(raw);
      assert.ok(out.length > 0, `non-blank "${raw}" must not produce empty handle`);
      assert.equal(out, out.trim(), `handle must not have leading/trailing whitespace: "${out}"`);
      assert.ok(!/[\r\n\t]/.test(out), `handle must be single-line: "${out}"`);
      const len = Array.from(out).length;
      if (isCjkCase) {
        assert.ok(len <= MAX_CJK_HANDLE_CHARS, `CJK handle "${out}" exceeded ${MAX_CJK_HANDLE_CHARS}`);
      } else {
        assert.ok(len <= MAX_ASCII_HANDLE_CHARS, `Latin handle "${out}" exceeded ${MAX_ASCII_HANDLE_CHARS}`);
        assert.ok(!/[-_/·:,]$/.test(out), `Latin handle "${out}" must not end with dangling punctuation`);
        if (raw.length > MAX_ASCII_HANDLE_CHARS && /[\s\-_/·:,]/.test(raw.slice(0, MAX_ASCII_HANDLE_CHARS))) {
          assert.ok(
            !/[\s\-_/·:,][A-Za-z]$/.test(out) || Array.from(out).length <= 3,
            `truncated handle "${out}" from "${raw}" must not end with single-letter orphan`,
          );
        }
      }
    }
  });
});

describe("P0 Protocol: deriveMeaningfulDetailLabel (natural headings, zero mechanical '细节 N')", () => {
  test("extracts natural Chinese and English 'Label: summary' pairs including bullet-prefixed lines", () => {
    assert.deepEqual(deriveMeaningfulDetailLabel("让它做的：补示例", 0), {
      label: "让它做的",
      summary: "补示例",
    });
    assert.deepEqual(deriveMeaningfulDetailLabel("- 验证结果：42 条单测全绿", 1), {
      label: "验证结果",
      summary: "42 条单测全绿",
    });
    assert.deepEqual(deriveMeaningfulDetailLabel("Status: all 42 tests passed", 0), {
      label: "Status",
      summary: "all 42 tests passed",
    });
    assert.deepEqual(deriveMeaningfulDetailLabel("时间：15:47 完成构建", 0), {
      label: "时间",
      summary: "15:47 完成构建",
    });
    assert.deepEqual(deriveMeaningfulDetailLabel("链接：https://pocket.example.com/status", 1), {
      label: "链接",
      summary: "https://pocket.example.com/status",
    });
    assert.deepEqual(deriveMeaningfulDetailLabel("URL: https://pocket.example.com/status", 1), {
      label: "URL",
      summary: "https://pocket.example.com/status",
    });
    assert.deepEqual(deriveMeaningfulDetailLabel("HTTP/2: 已启用长连接", 2), {
      label: "HTTP/2",
      summary: "已启用长连接",
    });

    // Exact MAX_DETAIL_LABEL_CHARS (14) splits; 15 chars falls back
    const label14 = "一二三四五六七八九十甲乙丙丁";
    assert.equal(Array.from(label14).length, MAX_DETAIL_LABEL_CHARS);
    assert.deepEqual(deriveMeaningfulDetailLabel(`${label14}：正文内容`, 0), {
      label: label14,
      summary: "正文内容",
    });
    const label15 = `${label14}戊`;
    assert.deepEqual(deriveMeaningfulDetailLabel(`${label15}：正文内容`, 0), {
      label: "进展",
      summary: `${label15}：正文内容`,
    });
  });

  test("never mis-splits URLs, clock timestamps, Windows drive paths, host:port, or file:line", () => {
    const nonSplitLines = [
      "https://pocket.example.com/logs 检查通过",
      "http://pocket.example.com/healthz 返回 200",
      "wss://pocket.example.com/v1/ws 已重连",
      "15:47 完成了灰度构建",
      "15:47：完成构建",
      "[15:47] 构建耗时 12 秒",
      "2026-12-23 15:47 发布校验通过",
      "C:\\workspace\\demo 构建完成",
      "pocket.example.com:8080 响应正常",
      "src/app.ts:42 类型检查已修复",
      "只有冒号没正文：",
    ];
    for (let i = 0; i < nonSplitLines.length; i += 1) {
      const line = nonSplitLines[i]!;
      const res = deriveMeaningfulDetailLabel(line, i);
      assert.equal(res.label, fallbackDetailLabel(i), `must not mis-split "${line}"`);
      assert.equal(res.summary, line);
    }
  });

  test("provides calm positional fallbacks and NEVER produces mechanical '细节 N' labels", () => {
    assert.deepEqual([...FALLBACK_DETAIL_LABELS], ["进展", "详情", "补充", "参考"]);
    assert.deepEqual(deriveMeaningfulDetailLabel("构建已通过", 0), { label: "进展", summary: "构建已通过" });
    assert.deepEqual(deriveMeaningfulDetailLabel("未发现报错", 1), { label: "详情", summary: "未发现报错" });
    assert.deepEqual(deriveMeaningfulDetailLabel("日志已归档", 2), { label: "补充", summary: "日志已归档" });
    assert.deepEqual(deriveMeaningfulDetailLabel("已通知相关群", 3), { label: "参考", summary: "已通知相关群" });
    assert.deepEqual(deriveMeaningfulDetailLabel("额外说明", 4), { label: "要点 5", summary: "额外说明" });
    assert.deepEqual(deriveMeaningfulDetailLabel("", 0), { label: "进展", summary: "" });
    assert.deepEqual(deriveMeaningfulDetailLabel("异常索引兜底", -3), { label: "进展", summary: "异常索引兜底" });

    for (let i = 0; i < 64; i += 1) {
      const res = deriveMeaningfulDetailLabel(`普通说明项 ${i}`, i);
      assert.doesNotMatch(res.label, /^细节\s*\d+$/);
    }
  });
});
