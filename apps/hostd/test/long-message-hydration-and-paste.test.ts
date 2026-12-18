import { strict as assert } from "node:assert";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";
import { HcScreens, PASTE_CHUNK_MAX_BYTES, chunkPastePayloadUtf8 } from "../src/hcscreen.ts";
import { Host } from "../src/host.ts";
import {
  cleanEvent,
  hydrateAntigravityEvents,
  hydrateAntigravityEventsAsync,
  sameAsPage,
  toConvEvent,
} from "../src/uniflo.ts";
import { sanitizeAntigravityUserMessageText } from "@herdr-pocket/protocol";

const SH = { skip: process.platform === "win32" && "shell-script fakes" };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function writeAntigravityTranscripts(
  root: string,
  convId: string,
  fullRows: Array<Record<string, unknown>>,
): { compactPath: string; fullPath: string } {
  const dir = join(root, "brain", convId, ".system_generated", "logs");
  mkdirSync(dir, { recursive: true });
  const compactPath = join(dir, "transcript.jsonl");
  const fullPath = join(dir, "transcript_full.jsonl");
  writeFileSync(compactPath, "{}\n", "utf8");
  writeFileSync(fullPath, `${fullRows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
  return { compactPath, fullPath };
}

function buildSyntheticSwarmPrompt(): string {
  return [
    "/swarm **需求清单**：",
    "1. **头像状态稳定**：切换面板时头像背景保持一致，不出现蓝色闪烁，并补充自动化回归验证；",
    "2. **引导流程闭环**：按新用户视角完整走通助理引导，支持直接接入本地 harness 并记录服务端状态，避免重复弹窗；",
    "3. **图标主题能力**：整理全部默认 harness 图标，新增默认图标主题并允许用户二次自定义；",
    "4. **文案与状态门禁**：引导文案保持简洁克制，不要把内部指令硬编码进设置页与说明文档；",
    "5. **好友协作网络**：设想把多个客户端的私人助理连接起来，通过侧边栏管理联系人与群聊，传输层采用非对称加密与临时分享链接，先输出结构化设计稿供评审。",
    "   这个功能可以先不急着实现，但需要先把核心协议、数据结构与交互草图整理清楚，再确认是否存在理解偏差。",
    "6. **动作链路插件**：规划可自部署的决策模型插件，每次由主模型制定目标、由决策模型执行单步动作，并在任务完成后汇总验证结果。",
    "",
    "补充要求：同时排查长消息发送、文件预览加载慢、复制卡顿以及焦点偶发丢失问题，并执行全量安全门与边界压测。",
  ].join("\n");
}

function buildSyntheticSkillBody(): string {
  const lead = "You are the coordinator of a multi-agent swarm.\n".repeat(420);
  const tail = [
    "  chatter in `main` wakes",
    "  every worker, exactly as if there were no channels. Do not over-split either:",
    "  a channel per worker is no channels at all. Archive an area when it is done.",
    "- **A worker (or you) can run out of quota.** If a worker's turn fails with an error",
    "  showing quota exhaustion (`status` still calls it `waiting`), switch its model.",
    "- **Nothing restarts on its own after quota runs out.** Post to each by name so it picks up its work.",
  ].join("\n");
  return `${lead}${tail}`;
}

/**
 * Framed `hc connect` test double that records every DATA frame separately (with byte length,
 * UTF-8 validity, and arrival timestamp) and supports configurable multi-frame initial paint
 * as well as snapshot vs watchRaw behavior.
 */
function createRecordingFramedHc(
  dir: string,
  opts?: {
    attachFrames?: string[];
    attachFrameDelayMs?: number;
    snapshotPaint?: string;
    watchRawPaint?: string;
  },
): { bin: string; framesLog: string } {
  const bin = join(dir, "hc");
  const framesLog = join(dir, "frames.ndjson");
  writeFileSync(framesLog, "", "utf8");
  const attachFrames = opts?.attachFrames ?? ["\x1b[?2004h❯ "];
  const attachFrameDelayMs = opts?.attachFrameDelayMs ?? 0;
  const snapshotPaint = opts?.snapshotPaint ?? "\x1b[?2004h❯ ";
  const watchRawPaint = opts?.watchRawPaint ?? "prompt ready> ";
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const H = 9;
const frame = (ch, kind, p) => {
  const h = Buffer.alloc(H);
  h.writeUInt32LE(ch, 0);
  h[4] = kind;
  h.writeUInt32LE(p.length, 5);
  return Buffer.concat([h, p]);
};
const ATTACH_FRAMES = ${JSON.stringify(attachFrames)};
const FRAME_DELAY = ${JSON.stringify(attachFrameDelayMs)};
const SNAPSHOT_PAINT = ${JSON.stringify(snapshotPaint)};
const WATCH_RAW_PAINT = ${JSON.stringify(watchRawPaint)};
let buf = Buffer.alloc(0);
let framed = false;
let nextCh = 10;
const chToTerm = new Map();
process.stdin.on("data", (d) => {
  buf = Buffer.concat([buf, d]);
  if (!framed) {
    const nl = buf.indexOf(10);
    if (nl < 0) return;
    buf = buf.subarray(nl + 1);
    framed = true;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { features: ["framed", "automatic_input"] } }) + "\\n");
  }
  while (buf.length >= H) {
    const ch = buf.readUInt32LE(0);
    const kind = buf[4];
    const len = buf.readUInt32LE(5);
    if (buf.length < H + len) return;
    const p = buf.subarray(H, H + len);
    buf = buf.subarray(H + len);
    if (ch === 0) {
      const m = JSON.parse(p.toString("utf8"));
      if (m.method === "terminal.attach") {
        const outCh = nextCh++;
        chToTerm.set(outCh, m.params.terminal);
        process.stdout.write(frame(0, 0, Buffer.from(JSON.stringify({
          jsonrpc: "2.0",
          id: m.id,
          result: { channel: outCh, automatic_input: true, terminal: { cols: m.params.cols, rows: m.params.rows } },
        }))));
        if (m.params.observe) {
          process.stdout.write(frame(outCh, 0, Buffer.from(SNAPSHOT_PAINT, "utf8")));
        } else if (!m.params.resumed) {
          process.stdout.write(frame(outCh, 0, Buffer.from(WATCH_RAW_PAINT, "utf8")));
        } else {
          ATTACH_FRAMES.forEach((chunk, idx) => {
            const sendChunk = () => process.stdout.write(frame(outCh, 0, Buffer.from(chunk, "utf8")));
            if (idx === 0 || FRAME_DELAY <= 0) sendChunk();
            else setTimeout(sendChunk, FRAME_DELAY * idx);
          });
        }
      }
    } else if (kind === 0) {
      const text = p.toString("utf8");
      appendFileSync(${JSON.stringify(framesLog)}, JSON.stringify({
        terminal: chToTerm.get(ch) || "",
        channel: ch,
        bytes: p.length,
        hasReplacementChar: text.includes("\\uFFFD"),
        hexHead: p.subarray(0, Math.min(8, p.length)).toString("hex"),
        data: text,
        at: Date.now(),
      }) + "\\n");
    }
  }
});
`,
    "utf8",
  );
  chmodSync(bin, 0o755);
  return { bin, framesLog };
}

interface RecordedFrame {
  terminal: string;
  channel: number;
  bytes: number;
  hasReplacementChar: boolean;
  hexHead: string;
  data: string;
  at: number;
}

function readRecordedFrames(framesLog: string, terminal?: string): RecordedFrame[] {
  const raw = readFileSync(framesLog, "utf8").trim();
  if (!raw) return [];
  const all = raw.split("\n").map((l) => JSON.parse(l) as RecordedFrame);
  return terminal ? all.filter((f) => f.terminal === terminal) : all;
}

test("BUG-7-HYDRATE-01: exact /swarm compact truncation crossing </USER_REQUEST> into <ADDITIONAL_METADATA><SKILL> + <USER_SETTINGS_CHANGE> restores clean user prompt", async () => {
  const root = mkdtempSync(join(tmpdir(), "pocket-bug7-swarm-"));
  try {
    const userPrompt = buildSyntheticSwarmPrompt();
    const skillBody = buildSyntheticSkillBody();
    const fullContent = [
      "<USER_REQUEST>",
      userPrompt,
      "</USER_REQUEST>",
      "<ADDITIONAL_METADATA>",
      "The current local time is: 2026-12-18T20:52:20+08:00.",
      `<SKILL>\n${skillBody}</SKILL>`,
      "</ADDITIONAL_METADATA>",
      "<USER_SETTINGS_CHANGE>",
      "The user changed setting `Model Selection` from None to Gemini 4 Neon (XHigh).",
      "</USER_SETTINGS_CHANGE>",
    ].join("\n");

    // Replicate exact Antigravity compact truncation + Uniflo stripping:
    // compact cuts mid-item-5 inside <USER_REQUEST>, resumes inside <SKILL>, and Uniflo strips
    // leading `<USER_REQUEST>\n` and trailing `<USER_SETTINGS_CHANGE>...</USER_SETTINGS_CHANGE>`.
    const cutHeadEnd = userPrompt.indexOf("这个功能可以先不急着实现") + 6;
    const compactHead = userPrompt.slice(0, cutHeadEnd);
    const skillTailStart = skillBody.indexOf("  chatter in `main` wakes");
    const compactTail = `${skillBody.slice(skillTailStart)}</SKILL>\n</ADDITIONAL_METADATA>`;
    const unifloCorrupted = `${compactHead}\n<truncated 21946 bytes>\n${compactTail}`;

    assert.equal(sameAsPage({ id: "s0", kind: "user_message", text: unifloCorrupted }), false);

    const { compactPath } = writeAntigravityTranscripts(root, "conv-bug7-exact", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: fullContent },
    ]);

    const rawEvent: ConvEvent & Record<string, unknown> = {
      id: "s0",
      session: "antigravity:conv-bug7-exact",
      ts: 1_797_598_340_000,
      pos: "0",
      kind: "user_message",
      text: unifloCorrupted,
    };

    const hydratedSync = hydrateAntigravityEvents("antigravity:conv-bug7-exact", [rawEvent], compactPath, root);
    const hydratedAsync = await hydrateAntigravityEventsAsync("antigravity:conv-bug7-exact", [rawEvent], compactPath, root);

    for (const [label, list] of [
      ["sync", hydratedSync],
      ["async", hydratedAsync],
    ] as const) {
      assert.equal(list.length, 1);
      const text = String(list[0]!.text ?? "");
      assert.equal(text, userPrompt, `${label}: must restore exact clean user prompt`);
      assert.ok(!text.includes("<truncated "), `${label}: truncation marker must be eliminated`);
      assert.ok(!text.includes("chatter in `main`"), `${label}: raw skill text must never leak`);
      assert.ok(!text.includes("</SKILL>"), `${label}: </SKILL> tag must never leak`);
      assert.ok(!text.includes("<ADDITIONAL_METADATA>"), `${label}: metadata wrapper must never leak`);
      assert.ok(!text.includes("<USER_SETTINGS_CHANGE>"), `${label}: settings change wrapper must never leak`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("BUG-7-HYDRATE-02: handles /plan <PLAN>, bare trailing <USER_SETTINGS_CHANGE>, </USER_REQUEST> inside <SKILL>, short-head cross-boundary cut, and rejects tampered transcripts", async () => {
  const root = mkdtempSync(join(tmpdir(), "pocket-bug7-variants-"));
  try {
    // 1. /plan crossing into <ADDITIONAL_METADATA><PLAN>...</PLAN></ADDITIONAL_METADATA>
    const planPrompt = `/plan 请梳理以下模块的读写边界与容灾方案：\n${"模块A接口说明与状态机约束。".repeat(80)}\n最终输出设计文档。`;
    const planBody = `${"Step details for plan mode.\n".repeat(200)}Embed screenshots and validation results.`;
    const planFull = `<USER_REQUEST>\n${planPrompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n<PLAN>\n${planBody}</PLAN>\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nModel changed.\n</USER_SETTINGS_CHANGE>`;
    const planCorrupt = `${planPrompt.slice(0, 600)}\n<truncated 8200 bytes>\n${planBody.slice(-120)}</PLAN>\n</ADDITIONAL_METADATA>`;

    // 2. Trailing <USER_SETTINGS_CHANGE> directly after </USER_REQUEST> (no <ADDITIONAL_METADATA>)
    const settingsOnlyPrompt = `长消息正文：${"背景说明与验收标准。".repeat(90)}结尾标记。`;
    const settingsOnlyFull = `<USER_REQUEST>\n${settingsOnlyPrompt}\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting.\n</USER_SETTINGS_CHANGE>`;
    const settingsOnlyCorrupt = `${settingsOnlyPrompt.slice(0, 300)}\n<truncated 900 bytes>\n${settingsOnlyPrompt.slice(-120)}`;

    // 3. Literal </USER_REQUEST> mentioned BOTH inside user prompt AND inside trailing <SKILL> doc!
    const nestedClosePrompt = `请检查 parser 如何处理 </USER_REQUEST> 字面量：${"详细用例描述。".repeat(70)}结束。`;
    const skillWithLiteralClose = `${"Skill rule line.\n".repeat(300)}Never emit raw </USER_REQUEST> into user bubbles.\nFinal skill guidance line.`;
    const nestedCloseFull = `<USER_REQUEST>\n${nestedClosePrompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n<SKILL>\n${skillWithLiteralClose}</SKILL>\n</ADDITIONAL_METADATA>`;
    const nestedCloseCorrupt = `${nestedClosePrompt.slice(0, 260)}\n<truncated 9900 bytes>\nFinal skill guidance line.</SKILL>\n</ADDITIONAL_METADATA>`;

    // 4. Short user prompt where compact head already crossed </USER_REQUEST> into <ADDITIONAL_METADATA>
    const shortSwarmPrompt = "/swarm 并行修复这3个回归问题并补测试";
    const shortSkill = buildSyntheticSkillBody();
    const shortFull = `<USER_REQUEST>\n${shortSwarmPrompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nTime: 2026-12-18\n<SKILL>\n${shortSkill}</SKILL>\n</ADDITIONAL_METADATA>`;
    const shortCorrupt = `${shortSwarmPrompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nTime: 2026-12-18\n<SKILL>\n${shortSkill.slice(0, 200)}\n<truncated 18000 bytes>\n${shortSkill.slice(-260)}</SKILL>\n</ADDITIONAL_METADATA>`;

    // 5. Tampered transcript_full.jsonl with mismatched head -> MUST NOT hydrate!
    const tamperedFull = `<USER_REQUEST>\n完全无关的篡改内容 ${"X".repeat(1200)}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n<SKILL>\n${shortSkill}</SKILL>\n</ADDITIONAL_METADATA>`;
    const tamperedCorrupt = `${planPrompt.slice(0, 600)}\n<truncated 8200 bytes>\n${shortSkill.slice(-120)}</SKILL>\n</ADDITIONAL_METADATA>`;

    // 6. Tampered transcript_full.jsonl with matching head but mismatched tail -> MUST NOT hydrate!
    const wrongTailFull = `<USER_REQUEST>\n${planPrompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n<SKILL>\nUnrelated skill content.</SKILL>\n</ADDITIONAL_METADATA>`;
    const wrongTailCorrupt = `${planPrompt.slice(0, 600)}\n<truncated 8200 bytes>\nFABRICATED_NONEXISTENT_TAIL_XYZ_999</SKILL>\n</ADDITIONAL_METADATA>`;

    const { compactPath } = writeAntigravityTranscripts(root, "conv-bug7-variants", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", content: planFull },
      { step_index: 2, source: "USER_EXPLICIT", type: "USER_INPUT", content: settingsOnlyFull },
      { step_index: 3, source: "USER_EXPLICIT", type: "USER_INPUT", content: nestedCloseFull },
      { step_index: 4, source: "USER_EXPLICIT", type: "USER_INPUT", content: shortFull },
      { step_index: 5, source: "USER_EXPLICIT", type: "USER_INPUT", content: tamperedFull },
      { step_index: 6, source: "USER_EXPLICIT", type: "USER_INPUT", content: wrongTailFull },
    ]);

    const events: Array<ConvEvent & Record<string, unknown>> = [
      { id: "s1", session: "antigravity:conv-bug7-variants", ts: 1, pos: "1", kind: "user_message", text: planCorrupt },
      { id: "s2", session: "antigravity:conv-bug7-variants", ts: 2, pos: "2", kind: "user_message", text: settingsOnlyCorrupt },
      { id: "s3", session: "antigravity:conv-bug7-variants", ts: 3, pos: "3", kind: "user_message", text: nestedCloseCorrupt },
      { id: "s4", session: "antigravity:conv-bug7-variants", ts: 4, pos: "4", kind: "user_message", text: shortCorrupt },
      { id: "s5", session: "antigravity:conv-bug7-variants", ts: 5, pos: "5", kind: "user_message", text: tamperedCorrupt },
      { id: "s6", session: "antigravity:conv-bug7-variants", ts: 6, pos: "6", kind: "user_message", text: wrongTailCorrupt },
    ];

    const out = await hydrateAntigravityEventsAsync("antigravity:conv-bug7-variants", events, compactPath, root);
    assert.equal(out[0]!.text, planPrompt, "/plan truncation must hydrate cleanly without </PLAN></ADDITIONAL_METADATA>");
    assert.equal(out[1]!.text, settingsOnlyPrompt, "bare trailing <USER_SETTINGS_CHANGE> must unwrap cleanly");
    assert.equal(out[2]!.text, nestedClosePrompt, "</USER_REQUEST> inside <SKILL> must not hijack outer close boundary");
    assert.equal(out[3]!.text, shortSwarmPrompt, "short prompt whose compact head crossed </USER_REQUEST> must restore only user prompt");
    assert.equal(out[4]!.text, tamperedCorrupt, "tampered full transcript with mismatched head must be rejected");
    assert.equal(out[5]!.text, wrongTailCorrupt, "tampered full transcript with mismatched tail must be rejected");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("BUG-7-CLEAN-03: defense-in-depth cleanEvent & toConvEvent strip leaked Antigravity metadata/skill tails when transcript_full.jsonl is unavailable and preserve 50KB/200KB user messages", () => {
  const userHead = buildSyntheticSwarmPrompt().slice(0, 620);
  const leakedSkillTail = `${buildSyntheticSkillBody().slice(-400)}</SKILL>\n</ADDITIONAL_METADATA>`;
  const unhydrated = `${userHead}\n<truncated 21946 bytes>\n${leakedSkillTail}`;

  const cleaned = cleanEvent({
    id: "s0",
    session: "antigravity:missing-full",
    ts: 1000,
    kind: "user_message",
    text: unhydrated,
  });
  assert.ok(cleaned && cleaned.kind === "user_message");
  assert.ok(cleaned.text.startsWith(userHead.trim()), "user prompt head must be preserved");
  assert.ok(!cleaned.text.includes("chatter in `main`"), "leaked skill text must be stripped even without transcript_full.jsonl");
  assert.ok(!cleaned.text.includes("</SKILL>"), "orphaned </SKILL> must be stripped");
  assert.ok(!cleaned.text.includes("</ADDITIONAL_METADATA>"), "orphaned </ADDITIONAL_METADATA> must be stripped");

  // Non-truncated user_message with raw <USER_REQUEST> + <ADDITIONAL_METADATA><SKILL> wrapper
  const wrappedShort = `<USER_REQUEST>\n/swarm 检查编译问题\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n<SKILL>\nInternal skill text\n</SKILL>\n</ADDITIONAL_METADATA>`;
  const cleanedWrapped = cleanEvent({
    id: "s1",
    session: "antigravity:raw-wrap",
    ts: 1001,
    kind: "user_message",
    text: wrappedShort,
  });
  assert.ok(cleanedWrapped && cleanedWrapped.kind === "user_message");
  assert.equal(cleanedWrapped.text, "/swarm 检查编译问题");

  // 50KB & 200KB CJK + Markdown + fenced codeblock user messages survive toConvEvent intact without premature clipping!
  const block = "## 章节标题\n- 项目说明：支持多行中文与代码块\n```ts\nexport const demo = (x: string) => x.trim();\n```\n";
  const msg50k = block.repeat(Math.ceil(50_000 / Buffer.byteLength(block, "utf8")));
  const msg200k = block.repeat(Math.ceil(200_000 / Buffer.byteLength(block, "utf8")));
  assert.ok(Buffer.byteLength(msg50k, "utf8") >= 50_000);
  assert.ok(Buffer.byteLength(msg200k, "utf8") >= 200_000);

  for (const [label, text] of [
    ["50KB", msg50k],
    ["200KB", msg200k],
  ] as const) {
    const conv = toConvEvent({
      id: `u-${label}`,
      session: "antigravity:huge",
      ts: 2000,
      kind: "user_message",
      text,
    });
    assert.ok(conv && conv.kind === "user_message");
    assert.equal(conv.text, text, `${label} user_message must survive toConvEvent completely intact`);
    assert.equal(conv.truncated, undefined, `${label} user_message must not be marked truncated`);
  }
});

test("BUG-7-PASTE-04: HcScreens watchRaw preserves knownBracketedPaste and multi-frame/split ?2004h detection prevents raw-newline message splitting", SH, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pocket-bug7-bp-"));
  try {
    // Part A: snapshot observes ?2004h, then watchRaw connects and receives normal output without ?2004h.
    // Known bracketedPaste MUST stay true so multi-line paste is wrapped in \x1b[200~...\x1b[201~ (never raw \n).
    const rec = createRecordingFramedHc(dir, {
      snapshotPaint: "\x1b[?2004h❯ ",
      watchRawPaint: "still running without re-emitting mode\r\n❯ ",
    });
    const screens = new HcScreens(rec.bin);
    let stopRaw: (() => void) | undefined;
    try {
      const snap = await screens.snapshot("t-bp", 0);
      assert.equal(snap.bracketedPaste, true);
      let sawRaw = false;
      stopRaw = await screens.watchRaw(
        "t-bp",
        { cols: 120, rows: 40, history: 0 },
        () => {
          sawRaw = true;
        },
        () => {},
      );
      await wait(60);
      assert.equal(sawRaw, true);

      const multiLine = "/swarm 第一行需求\n第二行需求\n第三行需求";
      await screens.paste("t-bp", multiLine, 120, 40, true, { harness: "antigravity" });
      await wait(50);
      const wire = readRecordedFrames(rec.framesLog, "t-bp")
        .map((f) => f.data)
        .join("");
      assert.equal(
        wire,
        `\x1b[200~${multiLine.replace(/\n/g, "\r")}\x1b[201~\r`,
        "watchRaw output lacking ?2004h must NOT reset knownBracketedPaste to false and split multi-line paste",
      );
    } finally {
      stopRaw?.();
      screens.stop();
    }

    // Part B: firstPaint split across 2 frames with \x1b[?2004h itself split across frame boundary (\x1b[?20 | 04h)!
    const splitDir = mkdtempSync(join(tmpdir(), "pocket-bug7-bp-split-"));
    try {
      const recSplit = createRecordingFramedHc(splitDir, {
        attachFrames: ["❯ initial screen\x1b[?20", "04h"],
        attachFrameDelayMs: 6,
      });
      const screensSplit = new HcScreens(recSplit.bin);
      try {
        const multiLine = "行一\n行二\n行三";
        await screensSplit.paste("t-split-bp", multiLine, 120, 40, true, { harness: "antigravity" });
        await wait(50);
        const wire = readRecordedFrames(recSplit.framesLog, "t-split-bp")
          .map((f) => f.data)
          .join("");
        assert.equal(
          wire,
          `\x1b[200~${multiLine.replace(/\n/g, "\r")}\x1b[201~\r`,
          "split ?2004h across multi-frame firstPaint must still enable bracketed paste",
        );
      } finally {
        screensSplit.stop();
      }
    } finally {
      rmSync(splitDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BUG-7-PASTE-05: 50KB and 200KB CJK + Markdown + codeblock + 4-byte UTF-8 payloads chunk cleanly inside ONE bracketed-paste envelope with backpressure, serialization, and exact 2-boundary verifyForeground", SH, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pocket-bug7-huge-paste-"));
  try {
    const rec = createRecordingFramedHc(dir, { attachFrames: ["\x1b[?2004h❯ "] });
    const screens = new HcScreens(rec.bin);
    try {
      const unit = [
        "### 模块校验 🚀 \u{20000}四字节边界",
        "1. 多行中文段落与 `inline code` 混合，验证 UTF-8 切片不截断多字节字符；",
        "```ts",
        'const sample = "line1\\nline2"; // keep exact bytes',
        "```",
        "",
      ].join("\n");
      const payload50k = `/swarm ${unit.repeat(Math.ceil(50_000 / Buffer.byteLength(unit, "utf8")))}`;
      const payload200k = `/swarm ${unit.repeat(Math.ceil(200_000 / Buffer.byteLength(unit, "utf8")))}`;
      assert.ok(Buffer.byteLength(payload50k, "utf8") >= 50_000);
      assert.ok(Buffer.byteLength(payload200k, "utf8") >= 200_000);

      for (const [term, text] of [
        ["t-50k", payload50k],
        ["t-200k", payload200k],
      ] as const) {
        let verifyCalls = 0;
        await screens.paste(term, text, 120, 40, true, {
          harness: "antigravity",
          verifyForeground: async () => {
            verifyCalls += 1;
          },
        });
        await wait(80);
        const frames = readRecordedFrames(rec.framesLog, term);
        assert.ok(frames.length >= 3, `${term}: large paste must stream in bounded UTF-8 chunks + final Enter frame (got ${frames.length})`);
        assert.equal(verifyCalls, 2, `${term}: verifyForeground must fire strictly twice (before paste body + before Enter), not per chunk`);

        const bodyFrames = frames.slice(0, -1);
        const enterFrame = frames[frames.length - 1]!;
        assert.equal(enterFrame.data, "\r", `${term}: final frame must be standalone Enter`);
        for (const f of bodyFrames) {
          assert.ok(f.bytes <= 4096, `${term}: each paste chunk must be <= 4096 bytes (got ${f.bytes})`);
          assert.equal(f.hasReplacementChar, false, `${term}: chunk must never split a multi-byte UTF-8 character`);
        }

        const reassembled = frames.map((f) => f.data).join("");
        const expected = `\x1b[200~${text.replace(/\r?\n/g, "\r")}\x1b[201~\r`;
        assert.equal(reassembled, expected, `${term}: reassembled bytes must match single bracketed-paste envelope + single Enter`);
        assert.equal(reassembled.split("\x1b[200~").length - 1, 1, `${term}: must emit exactly ONE bracketed paste start`);
        assert.equal(reassembled.split("\x1b[201~").length - 1, 1, `${term}: must emit exactly ONE bracketed paste end`);
        assert.ok(
          enterFrame.at >= bodyFrames[bodyFrames.length - 1]!.at,
          `${term}: Enter must arrive strictly after final paste chunk`,
        );
      }

      // Concurrent paste() calls on the SAME terminal must serialize cleanly (zero interleaved chunks!).
      const msgA = `MSG_A_${"甲".repeat(3000)}_END_A`;
      const msgB = `MSG_B_${"乙".repeat(3000)}_END_B`;
      await Promise.all([
        screens.paste("t-serial", msgA, 120, 40, true, { harness: "antigravity" }),
        screens.paste("t-serial", msgB, 120, 40, true, { harness: "antigravity" }),
      ]);
      await wait(80);
      const serialWire = readRecordedFrames(rec.framesLog, "t-serial")
        .map((f) => f.data)
        .join("");
      assert.equal(
        serialWire,
        `\x1b[200~${msgA}\x1b[201~\r\x1b[200~${msgB}\x1b[201~\r`,
        "concurrent pastes to the same terminal must serialize atomically with zero chunk interleaving",
      );
    } finally {
      screens.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BUG-7-HOST-06: Host terminal.send accepts 50KB and 200KB messages cleanly (no bogus 20k rejection) and rejects >MAX_TERMINAL_SEND_CHARS with clear error", async () => {
  const sent: Array<{ localId: string; text: string; enter: boolean }> = [];
  const host = new Host({
    config: { server: "http://127.0.0.1:9", token: "test", deviceId: "host-bug7", name: "fixture" },
    autoStartUniflo: false,
    log() {},
  });
  try {
    const hAny = host as unknown as {
      agents: Array<Record<string, unknown>>;
      selfByKey: Map<string, Record<string, unknown>>;
      hc: { send: (id: string, text: string, enter: boolean) => Promise<void>; terminals: Map<string, unknown> };
      handlers: Record<string, (p: Record<string, unknown>, from: string) => Promise<unknown>>;
    };
    const agent = {
      key: "host-bug7/hc:t1",
      deviceId: "host-bug7",
      source: "hc",
      localId: "t1",
      harness: "antigravity",
      status: "idle",
      isShell: false,
      sessionKey: "antigravity:conv-huge",
    };
    hAny.agents = [agent];
    hAny.selfByKey.set(agent.key, agent);
    hAny.hc.send = async (localId: string, text: string, enter: boolean) => {
      sent.push({ localId, text, enter });
    };

    const msg50k = `/swarm ${"长需求测试段落。\n".repeat(3200)}`; // ~29k chars, >70KB UTF-8
    const msg200k = `/swarm ${"A".repeat(200_000)}`; // 200k chars, >200KB

    await hAny.handlers["terminal.send"]!({ agent: agent.key, text: msg50k, enter: true }, "viewer-1");
    await hAny.handlers["terminal.send"]!({ agent: agent.key, text: msg200k, enter: true }, "viewer-1");
    await wait(30);

    assert.equal(sent.length, 2);
    assert.equal(sent[0]!.text, msg50k);
    assert.equal(sent[1]!.text, msg200k);

    await assert.rejects(
      () => hAny.handlers["terminal.send"]!({ agent: agent.key, text: "x".repeat(300_000), enter: true }, "viewer-1"),
      /过长|too long|max/i,
      "oversized payload past ceiling must fail with clear length error, not misleading 'text is required'",
    );
  } finally {
    host.stop();
  }
});

test("BUG-7-ADVERSARIAL-07: chunkPastePayloadUtf8 boundary sweep (2/3/4-byte UTF-8 + \\x1b[201~ sentinel), backpressure drain, dead-pipe abort, legitimate XML prose preservation, and 64x concurrent hydration stress", SH, async () => {
  // 1. Exhaustive boundary sweep around PASTE_CHUNK_MAX_BYTES for 2/3/4-byte UTF-8 & \x1b[201~ atomicity
  const endSentinel = "\x1b[201~";
  for (const filler of ["é", "中", "🚀", "\u{20000}"]) {
    for (let pad = 0; pad < 16; pad++) {
      const base = `\x1b[200~${"a".repeat(PASTE_CHUNK_MAX_BYTES - 12 + pad)}${filler.repeat(4)}${endSentinel}`;
      const buf = Buffer.from(base, "utf8");
      const chunks = chunkPastePayloadUtf8(buf, PASTE_CHUNK_MAX_BYTES);
      assert.ok(Buffer.concat(chunks).equals(buf), `pad=${pad} filler=${filler}: concat must match exact bytes`);
      for (const c of chunks) {
        assert.ok(c.length <= PASTE_CHUNK_MAX_BYTES, `chunk exceeded cap: ${c.length}`);
        assert.equal(c.toString("utf8").includes("\uFFFD"), false, "must never split a multi-byte UTF-8 char");
      }
      const lastChunkStr = chunks[chunks.length - 1]!.toString("utf8");
      assert.ok(lastChunkStr.endsWith(endSentinel), "trailing \\x1b[201~ sentinel must stay intact inside final chunk");
      if (chunks.length >= 2) {
        const prevTail = chunks[chunks.length - 2]!.toString("utf8");
        assert.ok(!prevTail.endsWith("\x1b[201") && !prevTail.endsWith("\x1b[20") && !prevTail.endsWith("\x1b["), "sentinel must not split across last 2 chunks");
      }
    }
  }

  // 2. Legitimate user prose discussing <SKILL>...</SKILL> or <PLAN>...</PLAN> without truncation MUST NOT be stripped
  const legitimateProse = "请帮我检查 parser 对 <SKILL>demo</SKILL> 和 <PLAN>step1</PLAN> 的处理逻辑，不要误删用户自己的讨论内容。";
  const sanLegit = sanitizeAntigravityUserMessageText(legitimateProse);
  assert.equal(sanLegit.text, legitimateProse);
  assert.equal(sanLegit.stripped, false);

  // 3. Explicit backpressure (`stdin.write` returning false) must wait for `drain` BEFORE sending Enter,
  //    and destroying stdin while paused on backpressure must reject promptly instead of hanging.
  const dir = mkdtempSync(join(tmpdir(), "pocket-bug7-bp-drain-"));
  try {
    const rec = createRecordingFramedHc(dir, { attachFrames: ["\x1b[?2004h❯ "] });
    const screens = new HcScreens(rec.bin);
    try {
      // Prime connection & attach channel
      await screens.paste("t-bp-drain", "init", 120, 40, false, { harness: "antigravity" });
      const sAny = screens as unknown as { child: { stdin: NodeJS.WritableStream & { write: (...args: unknown[]) => boolean } } };
      const origWrite = sAny.child.stdin.write.bind(sAny.child.stdin);
      let backpressuredWrites = 0;
      let drainedBeforeNextWrite = true;
      let waitingForDrain = false;
      sAny.child.stdin.write = ((chunk: unknown, cb?: unknown) => {
        if (waitingForDrain) drainedBeforeNextWrite = false;
        origWrite(chunk, cb);
        if (Buffer.isBuffer(chunk) && chunk.length > 500) {
          backpressuredWrites += 1;
          waitingForDrain = true;
          setTimeout(() => {
            waitingForDrain = false;
            sAny.child.stdin.emit("drain");
          }, 15);
          return false;
        }
        return true;
      }) as typeof sAny.child.stdin.write;

      const longMsg = `BACKPRESSURE_${"测".repeat(2200)}_END`;
      await screens.paste("t-bp-drain", longMsg, 120, 40, true, { harness: "antigravity" });
      assert.ok(backpressuredWrites >= 2, `expected >= 2 backpressured chunks, got ${backpressuredWrites}`);
      assert.equal(drainedBeforeNextWrite, true, "next chunk and Enter must wait for stdin drain before writing");

      // Dead pipe while awaiting drain must reject cleanly (never hang)
      sAny.child.stdin.write = ((_chunk: unknown, _cb?: unknown) => {
        setTimeout(() => {
          sAny.child.stdin.emit("close");
        }, 10);
        return false;
      }) as typeof sAny.child.stdin.write;
      await assert.rejects(
        () => screens.paste("t-bp-drain", "after-close", 120, 40, true, { harness: "antigravity" }),
        /closed|not writable/i,
      );
    } finally {
      screens.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 4. 64 concurrent async hydrations of mixed /swarm, /plan, and 200KB messages stay 100% deterministic
  const hRoot = mkdtempSync(join(tmpdir(), "pocket-bug7-stress-64-"));
  try {
    const promptSwarm = buildSyntheticSwarmPrompt();
    const skill = buildSyntheticSkillBody();
    const stressUnit = "第N行多字节中文与Markdown代码块校验。\n```ts\nconst ok = true;\n```\n";
    const prompt200k = `超长压力测试：\n${stressUnit.repeat(Math.ceil(205_000 / Buffer.byteLength(stressUnit, "utf8")))}终尾。`;
    assert.ok(Buffer.byteLength(prompt200k, "utf8") >= 200_000);
    const { compactPath } = writeAntigravityTranscripts(hRoot, "conv-stress-64", [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: `<USER_REQUEST>\n${promptSwarm}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n<SKILL>\n${skill}</SKILL>\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nChanged\n</USER_SETTINGS_CHANGE>`,
      },
      {
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: `<USER_REQUEST>\n${prompt200k}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nTime: 2026-12-18\n</ADDITIONAL_METADATA>`,
      },
    ]);
    const batch: Array<ConvEvent & Record<string, unknown>> = [
      {
        id: "s0",
        session: "antigravity:conv-stress-64",
        ts: 1,
        pos: "0",
        kind: "user_message",
        text: `${promptSwarm.slice(0, 450)}\n<truncated 21946 bytes>\n${skill.slice(-220)}</SKILL>\n</ADDITIONAL_METADATA>`,
      },
      {
        id: "s1",
        session: "antigravity:conv-stress-64",
        ts: 2,
        pos: "1",
        kind: "user_message",
        text: `${prompt200k.slice(0, 800)}\n<truncated 198000 bytes>\n${prompt200k.slice(-300)}`,
      },
    ];
    const results = await Promise.all(
      Array.from({ length: 64 }, () =>
        hydrateAntigravityEventsAsync("antigravity:conv-stress-64", batch, compactPath, hRoot),
      ),
    );
    for (const r of results) {
      assert.equal(r[0]!.text, promptSwarm);
      assert.equal(r[1]!.text, prompt200k);
    }
  } finally {
    rmSync(hRoot, { recursive: true, force: true });
  }
});

test("BUG-7-CLEAN-08: trailing metadata stripping never deletes middle user prose and stays O(N) against ReDoS", () => {
  // 1. Two <ADDITIONAL_METADATA> blocks with important user prose in between:
  //    only the rightmost trailing block may be stripped; middle prose MUST survive intact.
  const twoAdditional = [
    "Please inspect:",
    "<ADDITIONAL_METADATA>example 1</ADDITIONAL_METADATA>",
    "",
    "IMPORTANT USER TEXT",
    "",
    "<ADDITIONAL_METADATA>example 2</ADDITIONAL_METADATA>",
  ].join("\n");
  const resAdditional = sanitizeAntigravityUserMessageText(twoAdditional);
  assert.equal(resAdditional.stripped, true);
  assert.ok(resAdditional.text.includes("IMPORTANT USER TEXT"), "middle prose must not be wiped");
  assert.ok(
    resAdditional.text.includes("<ADDITIONAL_METADATA>example 1</ADDITIONAL_METADATA>"),
    "earlier inline/quoted example block before middle prose must remain intact",
  );
  assert.ok(!resAdditional.text.includes("example 2"), "rightmost trailing metadata block should be stripped");

  // 2. Same invariant for <USER_SETTINGS_CHANGE> blocks separated by user prose
  const twoSettings = [
    "Compare these two:",
    "<USER_SETTINGS_CHANGE>first sample</USER_SETTINGS_CHANGE>",
    "",
    "CRITICAL MIDDLE NOTE",
    "",
    "<USER_SETTINGS_CHANGE>second sample</USER_SETTINGS_CHANGE>",
  ].join("\n");
  const resSettings = sanitizeAntigravityUserMessageText(twoSettings);
  assert.equal(resSettings.stripped, true);
  assert.ok(resSettings.text.includes("CRITICAL MIDDLE NOTE"), "middle prose between USER_SETTINGS_CHANGE blocks must survive");
  assert.ok(resSettings.text.includes("first sample"));
  assert.ok(!resSettings.text.includes("second sample"));

  // 3. Real stacked Antigravity trailing blocks (<ADDITIONAL_METADATA> + <USER_SETTINGS_CHANGE>) still strip cleanly
  const stacked = [
    "User prompt body line 1",
    "User prompt body line 2",
    "<ADDITIONAL_METADATA>",
    "Context block",
    "</ADDITIONAL_METADATA>",
    "<USER_SETTINGS_CHANGE>",
    "Model switched",
    "</USER_SETTINGS_CHANGE>",
  ].join("\n");
  const resStacked = sanitizeAntigravityUserMessageText(stacked);
  assert.equal(resStacked.stripped, true);
  assert.equal(resStacked.text, "User prompt body line 1\nUser prompt body line 2");

  // 4. Orphaned trailing closing tag after an already-closed block must NOT swallow prose between them
  const orphanClose =
    "Start\n<ADDITIONAL_METADATA>ok</ADDITIONAL_METADATA>\nKEEP ME\n</ADDITIONAL_METADATA>";
  const resOrphan = sanitizeAntigravityUserMessageText(orphanClose);
  assert.equal(resOrphan.stripped, false);
  assert.equal(resOrphan.text, orphanClose);

  // 5. Adversarial ReDoS probe: 50,000 repeated unclosed opening tags must finish in well under 200ms
  const t0 = performance.now();
  const unclosedStorm = `${"<ADDITIONAL_METADATA>".repeat(50_000)}tail`;
  assert.equal(sanitizeAntigravityUserMessageText(unclosedStorm).text, unclosedStorm);
  const unclosedThenClose = `${"<ADDITIONAL_METADATA>".repeat(50_000)}</ADDITIONAL_METADATA>`;
  const resStorm = sanitizeAntigravityUserMessageText(unclosedThenClose);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 500, `expected linear-time sanitization (<500ms), took ${elapsedMs.toFixed(1)}ms`);
  assert.equal(resStorm.stripped, false, "mid-line unclosed storm without line-start tag must not strip wildly");
});

test("BUG-7-PASTE-09: HcScreens.paste delegates to instance-overridden send() when child is not spawned", async () => {
  const screens = new HcScreens("/nonexistent/hc-stub");
  const sAny = screens as any;
  const sentFrames: Array<{ ch: number; kind: number; text: string }> = [];
  sAny.activeRaw.set(
    "t-stub-send",
    new Set([{ channel: 7, cols: 120, rows: 40, bracketedPaste: true, automaticInput: false }]),
  );
  sAny.knownBracketedPaste.set("t-stub-send", true);
  sAny.send = (ch: number, kind: number, payload: Buffer) => {
    sentFrames.push({ ch, kind, text: payload.toString("utf8") });
    return true;
  };
  await screens.paste("t-stub-send", "line 1\nline 2", 120, 40, true, { harness: "antigravity" });
  const joined = sentFrames.map((f) => f.text).join("");
  assert.equal(joined, "\x1b[200~line 1\rline 2\x1b[201~\r");
});
