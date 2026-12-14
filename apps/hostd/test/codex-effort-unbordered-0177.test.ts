import assert from "node:assert/strict";
import test from "node:test";
import { Host } from "../src/host.ts";
import type { Agent, RpcParams } from "@herdr-pocket/protocol";

const MODEL = "crosery/gpt-6.3-astra";
const LEVELS = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"] as const;

/**
 * Builds an exact codex-cli 0.177.4 shaded-unbordered terminal snapshot (no `────` composer rules),
 * including a Markdown table with `━━━━`/`────` borders earlier in the transcript — matching the
 * exact live `t4wk` regression where `codexEffort.ts` falsely rejected idle sessions with
 * "请先处理终端草稿或等待空闲，再重试".
 */
function buildCodex0177Screen(opts: {
  promptText?: string;
  dimHint?: boolean;
  effort?: string;
  ackLine?: string;
  includeMarkdownTable?: boolean;
  activeFooter?: string;
} = {}) {
  const promptText = opts.promptText ?? "Ask Codex to do anything";
  const dimHint = opts.dimHint ?? true;
  const effort = opts.effort ?? "high";
  const prefixLines: string[] = [];
  if (opts.includeMarkdownTable !== false) {
    prefixLines.push(
      "   验收项                                    实测结果",
      "  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━  ━━━━━━━━━━━━━━",
      "   当前构建包逐文件 HTTP 请求及字节比对      29/29 通过",
      "  ────────────────────────────────────────  ──────────────",
      "   冻结文件 SHA256 校验                      70/70 一致",
      "",
      "  已同步结果，等待指令。",
    );
  }
  if (opts.ackLine) {
    prefixLines.push("", opts.ackLine);
  }
  const blankShadeAnsi = "\u001b[0;48;2;244;244;244m" + " ".repeat(120) + "\u001b[0m";
  const promptLines = promptText.split("\n");
  const promptPlain = promptLines.map((line, i) => (i === 0 ? `› ${line}` : line));
  const promptAnsi = promptLines.map((line, i) => {
    if (i === 0 && dimHint) {
      return `\u001b[0;1;48;2;244;244;244m›\u001b[0;48;2;244;244;244m \u001b[0;2;48;2;244;244;244m${line}\u001b[0;48;2;244;244;244m   \u001b[0m`;
    }
    if (i === 0) {
      return `\u001b[0;1;48;2;244;244;244m›\u001b[0;48;2;244;244;244m ${line}\u001b[0m`;
    }
    return `\u001b[0;48;2;244;244;244m  ${line}\u001b[0m`;
  });

  const footerPlain = opts.activeFooter
    ? [`  ${opts.activeFooter}`]
    : !dimHint
      ? [
          `  GPT-6.3 Astra · crosery ${effort} · ~/work_file/project · 只读评审`,
          "  tab to queue message",
        ]
      : [
          `  GPT-6.3 Astra · crosery ${effort} · ~/work_file/project · 只读评审`,
          "  ← for agents · ? for shortcuts                                 ⚠ 2 warnings · f2 to view",
        ];

  const textLines = [...prefixLines, "", "", ...promptPlain, "", ...footerPlain];
  const ansiLines = [...prefixLines, "", blankShadeAnsi, ...promptAnsi, blankShadeAnsi, ...footerPlain];
  const promptRow = prefixLines.length + 2;
  return {
    text: textLines.join("\n"),
    ansi: ansiLines.join("\n"),
    promptRow,
  };
}

function createFixture(initial = buildCodex0177Screen()) {
  const raw: Agent = {
    deviceId: "mac",
    key: "mac/hc:t4wk",
    localId: "t4wk",
    source: "hc",
    harness: "codex",
    model: MODEL,
    thinkingLevel: "high",
    status: "idle",
    isShell: false,
    programPid: 32934,
    sessionKey: "codex:01a27000-0000-7000-8000-000000000177",
    updatedAt: 1,
  };
  const host = new Host({
    config: { deviceId: raw.deviceId, name: "mac", server: "http://127.0.0.1:1", token: "fixture" },
    autoStartUniflo: false,
    log: () => {},
  });
  host.hc.terminals.set(raw.localId, {
    address: raw.localId,
    foreground: { pid: 32934, name: "codex", argv: ["codex", "-m", MODEL, "--no-daemon"] },
  });
  let state = initial;
  let cursorX = 2;
  const writes: string[] = [];
  host["publishNow"] = () => {
    host.agents = [host["observedModels"].project(raw)];
  };
  host["publishNow"]();
  host.hc.list = async () => {};
  host.hc.input = async () => {
    throw new Error("must not clear or type into user draft");
  };
  host.hc.keys = async () => assert.fail("must not open model picker on effort-only switch");
  host.hc.snapshotText = async () => state.text;
  host.hc.snapshotWithMeta = async () => ({
    text: state.text,
    ansi: state.ansi,
    cursor: { x: cursorX, y: state.promptRow, visible: true },
    cols: 160,
    rows: 40,
  });
  host.hc.send = async (_id, line, _enter, opts) => {
    writes.push(line);
    state = buildCodex0177Screen({ promptText: line, dimHint: false, effort: raw.thinkingLevel });
    cursorX = line.length + 2;
    await opts?.beforeEnter?.();
    const level = line.split("=")[1]!;
    state = buildCodex0177Screen({
      effort: level,
      ackLine: `• Model changed to ${MODEL} ${level} for this session only`,
    });
    cursorX = 2;
  };
  const change = (thinkingLevel: string) =>
    host["handlers"]["agent.setModel"](
      { agent: raw.key, thinkingLevel } as RpcParams<"agent.setModel">,
      "fixture",
    );
  return {
    host,
    raw,
    writes,
    change,
    setState(next: ReturnType<typeof buildCodex0177Screen>, x = 2) {
      state = next;
      cursorX = x;
    },
  };
}

test("BUG-CODEX-EFFORT-0177-01: idle codex-cli 0.177 shaded unbordered composer with Markdown table history switches all 7 effort levels cleanly", async () => {
  const f = createFixture();
  for (const level of ["medium", ...LEVELS]) {
    const res = await f.change(level);
    assert.equal(res.application, "observed");
    assert.equal(res.currentModel, MODEL);
    assert.equal(res.currentThinking, level);
  }
  assert.equal(f.writes.length, 8);
  assert.equal(f.writes[0], "/model --reasoning=medium");
  assert.equal(f.writes.at(-1), "/model --reasoning=persistent");
});

test("BUG-CODEX-EFFORT-0177-02: supports rotating dim follow-up placeholder while still rejecting typed drafts, multiline input, and startup/cancel states", async () => {
  // Rotating dim placeholder "Ask a follow-up question" must succeed
  const ok = createFixture(buildCodex0177Screen({ promptText: "Ask a follow-up question", dimHint: true }));
  const res = await ok.change("xhigh");
  assert.equal(res.application, "observed");
  assert.equal(res.currentThinking, "xhigh");

  // Typed drafts, non-dim placeholder, multiline draft, and active startup/cancel footer MUST be rejected with zero writes
  const badCases = [
    buildCodex0177Screen({ promptText: "Ask Codex to do anything", dimHint: false }),
    buildCodex0177Screen({ promptText: "Ask Codex to do anything else", dimHint: true }),
    buildCodex0177Screen({ promptText: "unsent draft", dimHint: false }),
    buildCodex0177Screen({ promptText: "line 1\nline 2", dimHint: false }),
    buildCodex0177Screen({ promptText: "Ask Codex to do anything", dimHint: true, activeFooter: "Waiting for startup · esc cancel" }),
  ];
  for (const bad of badCases) {
    const f = createFixture(bad);
    await assert.rejects(f.change("xhigh"), /草稿|空闲/);
    assert.deepEqual(f.writes, []);
  }
});

test("BUG-CODEX-EFFORT-0177-03: footer boundary cannot swallow multiline draft containing '? for shortcuts', rejects SGR RGB/256 false dim, and rechecks active state before Enter", async () => {
  // 1. Multiline draft whose 2nd line contains "? for shortcuts" before blank + footer
  const sneakyDraft = buildCodex0177Screen({
    promptText: "\n  Press ? for shortcuts to continue",
    dimHint: false,
  });
  const f1 = createFixture(sneakyDraft);
  await assert.rejects(f1.change("xhigh"), /草稿|空闲/);
  assert.deepEqual(f1.writes, []);

  // 2. Active "Working · esc interrupt" (without "to") rejected both before paste and before Enter
  const f2 = createFixture(buildCodex0177Screen({ activeFooter: "Working · esc interrupt" }));
  await assert.rejects(f2.change("xhigh"), /草稿|空闲/);
  assert.deepEqual(f2.writes, []);

  // 3. Non-dim typed placeholder with RGB (38;2;254;254;254) or 256-color (48;5;2) or cancelled dim (2;22) MUST NOT pass as dim
  for (const fakeAnsiPrefix of ["\u001b[38;2;254;254;254m", "\u001b[48;5;2m", "\u001b[0;2;22m"]) {
    const base = buildCodex0177Screen({ promptText: "Ask Codex to do anything", dimHint: false });
    const fakeAnsi = base.ansi.replace("Ask Codex to do anything", `${fakeAnsiPrefix}Ask Codex to do anything\u001b[0m`);
    const fFake = createFixture({ ...base, ansi: fakeAnsi });
    await assert.rejects(fFake.change("xhigh"), /草稿|空闲/);
    assert.deepEqual(fFake.writes, []);
  }

  // 4. Mid-flight appearance of either continuation draft OR "Working · esc interrupt" between paste and beforeEnter aborts Enter
  for (const midState of [
    (line: string) =>
      buildCodex0177Screen({ promptText: `${line}\n  Press ? for shortcuts to continue`, dimHint: false }),
    (line: string) =>
      buildCodex0177Screen({ promptText: line, dimHint: false, activeFooter: "Working · esc interrupt" }),
  ]) {
    const fMid = createFixture();
    let enters = 0;
    fMid.host.hc.send = async (_id, line, _enter, opts) => {
      fMid.setState(midState(line), line.length + 2);
      await opts?.beforeEnter?.();
      enters++;
    };
    await assert.rejects(fMid.change("xhigh"), /未按回车/);
    assert.equal(enters, 0);
  }
});
