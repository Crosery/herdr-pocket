import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  CLIENT_CONFIG_KEYS,
  CLIENT_CONFIG_SECTIONS,
  CLIENT_CONFIG_VERSION,
  compareConvEvents,
  configKeySpec,
  configValueError,
  defaultClientConfig,
  extractTerminalQueuedMessages,
  formatModelSwitchSummary,
  getConfigValue,
  isAttachedPathLine,
  isCommandErrorOutput,
  isDismissedCommandOutput,
  isJoinId,
  isPairCode,
  isStaleWorkingAfterTurnEnd,
  joinAppLink,
  joinLink,
  matchesOptimisticCommand,
  normalizeConfigValue,
  normalizeHotkey,
  pairAppLink,
  pairLink,
  parseAgentKey,
  parseClientConfig,
  parseConfigText,
  parseJoinLink,
  parseLocalCommandOutputTag,
  parseModelSwitchEvent,
  parseModelSwitchText,
  parsePairInput,
  parsePairLink,
  parseSlashCommandTag,
  sameMessage,
  splitFiles,
  textWithFiles,
  unwrapPastedContent,
  withConfigValue,
  type ConvEvent,
} from "../src/index.ts";

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

describe("safety: message file attachments, paste unwrapping & equivalence", () => {
  test("isAttachedPathLine distinguishes standalone paths from prose, URLs, flags, and multi-path lines", () => {
    const valid = [
      "/tmp/screenshot.png",
      "~/Pictures/photo.jpg",
      "C:\\Users\\demo\\report.pdf",
      "@/tmp/archive.tar.gz",
      '"/var/tmp/My Docs/Screenshot 2026-01-01.png"',
      "'/tmp/file name.txt'",
      "/tmp/My Screenshot 2026.png",
      "/src/types/index.d.ts",
      "/var/data/folder.v2/notes.md",
    ];
    for (const line of valid) {
      assert.equal(isAttachedPathLine(line), true, `expected attached path: ${line}`);
    }

    const rejected = [
      "",
      "   ",
      "/help",
      "/model opus",
      "//network/share/file.png",
      "https://pocket.example.com/a.png",
      "http://127.0.0.1/a.png",
      "/tmp/a.png | cat",
      "/tmp/a.png; rm -rf /",
      "/tmp/a.png --flag",
      "/tmp/a.png 请检查这里",
      "/tmp/a.png这里有问题",
      "/tmp/a.png /tmp/b.png",
      "/tmp/foo bar baz without ext",
      "/tmp/what? file.png",
      "/tmp/file，中文.png",
      "relative/path/file.png",
    ];
    for (const line of rejected) {
      assert.equal(isAttachedPathLine(line), false, `expected rejection: ${line}`);
    }
  });

  test("textWithFiles, splitFiles, unwrapPastedContent, and sameMessage handle complex layouts & invisible chars", () => {
    const combined = textWithFiles("  check these files  ", ["/tmp/a.png", "/tmp/b.pdf"]);
    assert.equal(combined, "check these files\n/tmp/a.png\n/tmp/b.pdf");
    assert.deepEqual(splitFiles(combined), {
      text: "check these files",
      lines: ["/tmp/a.png", "/tmp/b.pdf"],
      count: 2,
    });

    // Empty text with only files
    assert.equal(textWithFiles("   ", ["/tmp/a.png"]), "/tmp/a.png");
    assert.deepEqual(splitFiles("/tmp/a.png\n\n"), {
      text: "",
      lines: ["/tmp/a.png"],
      count: 1,
    });

    // Inline [Image #n, WxH] + trailing [image] blocks
    const mixed = splitFiles("inspect [Image #1, 1280×720] and [Image #2] please [image] [image]");
    assert.equal(mixed.text, "inspect and please");
    assert.equal(mixed.count, 2);
    assert.deepEqual(mixed.lines, ["[Image #1, 1280×720]", "[Image #2]"]);

    // Trailing [image] blocks without [Image #n] tags
    const blocksOnly = splitFiles("look here [image] [image]\n[image]");
    assert.equal(blocksOnly.text, "look here");
    assert.equal(blocksOnly.count, 3);

    // unwrapPastedContent: multiple blocks, multiline, unclosed left intact
    const two = unwrapPastedContent(
      'before <pasted_content id="a">\nline 1\nline 2\n</pasted_content> mid <pasted_content id="b">two</pasted_content> after',
    );
    assert.deepEqual(two.pasted, ["line 1\nline 2", "two"]);
    assert.equal(two.text, "before line 1\nline 2 mid two after");

    const unclosed = unwrapPastedContent('hello <pasted_content id="x">unclosed');
    assert.deepEqual(unclosed, { text: 'hello <pasted_content id="x">unclosed', pasted: [] });

    // sameMessage ignores whitespace shifts, zero-width chars, soft hyphens, and draft text outside paste block
    assert.equal(sameMessage("hello\u200B  world\uFEFF\u00AD", "helloworld"), true);
    assert.equal(sameMessage("stray draft <pasted_content id=\"1\">exact sent</pasted_content>", "exact sent"), true);
    assert.equal(sameMessage("different", "exact sent"), false);
    assert.equal(sameMessage("", "/tmp/a.png", true), false);
    assert.equal(sameMessage("[Image #1]", "/tmp/a.png", true), true);
    assert.equal(sameMessage("", "", false), true);
  });

  test("PBT (100 seeded cases): splitFiles recovers text and count from textWithFiles", () => {
    const rng = createRng(0x5f11e5);
    const words = ["fix", "check", "update", "日志", "测试", "alpha", "beta"];
    const exts = [".png", ".jpg", ".pdf", ".ts", ".tar.gz"];
    for (let i = 0; i < 100; i++) {
      const wordCount = Math.floor(rng() * 5) + 1;
      const body = Array.from({ length: wordCount }, () => words[Math.floor(rng() * words.length)]!).join(" ");
      const fileCount = Math.floor(rng() * 4);
      const paths = Array.from(
        { length: fileCount },
        (_, k) => `/tmp/dir${i}/file_${k}${exts[Math.floor(rng() * exts.length)]!}`,
      );
      const msg = textWithFiles(body, paths);
      const split = splitFiles(msg);
      assert.equal(split.text, body);
      assert.equal(split.count, fileCount);
      assert.deepEqual(split.lines, paths);
      assert.equal(sameMessage(msg, body, fileCount > 0), true);
    }
  });
});

describe("safety: terminal queue extraction & stale working detection", () => {
  test("extractTerminalQueuedMessages parses Antigravity, Claude Code, and generic queue formats with dedupe & limits", () => {
    assert.deepEqual(extractTerminalQueuedMessages(""), []);
    assert.deepEqual(extractTerminalQueuedMessages("   \n\n  "), []);

    // Antigravity single-line and wrapped Alt+M items + ANSI escapes
    const agyScreen = [
      "\x1b[36m▸ first queued task (alt+m to send immediately)\x1b[0m",
      "▸ wrapped second task",
      "  continues here (option+m to send now)",
      "▸ first queued task (alt+m to send immediately)", // duplicate
    ].join("\n");
    assert.deepEqual(extractTerminalQueuedMessages(agyScreen), [
      "first queued task",
      "wrapped second task continues here",
    ]);

    // Claude Code queued block above hint
    const claudeScreen = [
      "⠋ Working on step 1",
      "────────────────────────",
      "1. run unit tests",
      "2. update release notes",
      "Press up to edit queued messages",
    ].join("\n");
    assert.deepEqual(extractTerminalQueuedMessages(claudeScreen), [
      "run unit tests",
      "update release notes",
    ]);

    // Section headers and inline tags
    const genericScreen = [
      "Queued messages:",
      "▸ verify checksums",
      "2. check mirrors",
      "────────────────",
      "Steer (next): prioritize safety tests (esc to cancel)",
      "Follow-up: summarize findings (tab to edit)",
    ].join("\n");
    assert.deepEqual(extractTerminalQueuedMessages(genericScreen), [
      "verify checksums",
      "check mirrors",
      "prioritize safety tests",
      "summarize findings",
    ]);

    // Cap at 20 items & clip >1000 chars
    const many = Array.from({ length: 25 }, (_, i) => `Queued: item-${i}-${"a".repeat(i === 0 ? 1100 : 3)}`).join("\n");
    const extracted = extractTerminalQueuedMessages(many);
    assert.equal(extracted.length, 20);
    assert.equal(extracted[0]!.length, 1001);
    assert.ok(extracted[0]!.endsWith("…"));
  });

  test("isStaleWorkingAfterTurnEnd enforces exact N-1/N/N+1 boundaries at 5000ms and 1500ms slack", () => {
    const turnEndTs = 100_000;
    const evs: ConvEvent[] = [
      { id: "1", session: "s", ts: 90_000, kind: "turn_start" },
      { id: "2", session: "s", ts: turnEndTs, kind: "turn_end" },
      { id: "3", session: "s", ts: turnEndTs + 50, kind: "usage", input: 10, output: 5 },
    ];

    // 5000ms threshold: 4999 -> false, 5000 -> true, 5001 -> true
    assert.equal(
      isStaleWorkingAfterTurnEnd({ status: "working", statusSince: turnEndTs - 2000, events: evs, now: turnEndTs + 4999 }),
      false,
    );
    assert.equal(
      isStaleWorkingAfterTurnEnd({ status: "working", statusSince: turnEndTs - 2000, events: evs, now: turnEndTs + 5000 }),
      true,
    );
    assert.equal(
      isStaleWorkingAfterTurnEnd({ status: "working", statusSince: turnEndTs - 2000, events: evs, now: turnEndTs + 5001 }),
      true,
    );

    // 1500ms statusSince slack: turnEndTs - 1501 -> true, turnEndTs - 1500 -> true, turnEndTs - 1499 -> false
    assert.equal(
      isStaleWorkingAfterTurnEnd({ status: "working", statusSince: turnEndTs - 1501, events: evs, now: turnEndTs + 10_000 }),
      true,
    );
    assert.equal(
      isStaleWorkingAfterTurnEnd({ status: "working", statusSince: turnEndTs - 1500, events: evs, now: turnEndTs + 10_000 }),
      true,
    );
    assert.equal(
      isStaleWorkingAfterTurnEnd({ status: "working", statusSince: turnEndTs - 1499, events: evs, now: turnEndTs + 10_000 }),
      false,
    );

    // Guard rejections: non-working, outgoing pending, empty events, bad statusSince, newer non-usage event
    assert.equal(isStaleWorkingAfterTurnEnd({ status: "idle", statusSince: 1, events: evs, now: 200_000 }), false);
    assert.equal(isStaleWorkingAfterTurnEnd({ status: "working", statusSince: 1, events: evs, now: 200_000, hasRecentOutgoing: true }), false);
    assert.equal(isStaleWorkingAfterTurnEnd({ status: "working", statusSince: 1, events: [], now: 200_000 }), false);
    assert.equal(isStaleWorkingAfterTurnEnd({ status: "working", statusSince: 0, events: evs, now: 200_000 }), false);
    assert.equal(isStaleWorkingAfterTurnEnd({ status: "working", statusSince: Number.NaN, events: evs, now: 200_000 }), false);
    assert.equal(
      isStaleWorkingAfterTurnEnd({
        status: "working",
        statusSince: 1,
        events: [...evs, { id: "4", session: "s", ts: turnEndTs + 100, kind: "turn_start" }],
        now: 200_000,
      }),
      false,
    );
  });
});

describe("safety: pairing & join link codecs and boundaries", () => {
  test("isPairCode and isJoinId enforce exact length boundaries (N-1, N, N+1)", () => {
    // PAIR_CODE: 2..8 letters, optional dash, 2..8 digits
    assert.equal(isPairCode("A12"), false); // 1 letter
    assert.equal(isPairCode("AB12"), true); // 2 letters, 2 digits
    assert.equal(isPairCode("ABCDEFGH-12345678"), true); // 8 letters, 8 digits
    assert.equal(isPairCode("ABCDEFGHI-1234"), false); // 9 letters
    assert.equal(isPairCode("AB-1"), false); // 1 digit
    assert.equal(isPairCode("AB-123456789"), false); // 9 digits

    // JOIN_ID: 8..32 [A-Za-z0-9_-]
    assert.equal(isJoinId("a".repeat(7)), false);
    assert.equal(isJoinId("a".repeat(8)), true);
    assert.equal(isJoinId("aB0_-".repeat(6) + "xy"), true); // 32 chars
    assert.equal(isJoinId("a".repeat(33)), false);
    assert.equal(isJoinId("abc$defg"), false);
  });

  test("pairLink/pairAppLink/joinLink/joinAppLink roundtrip and parsePairInput handles pasted messages", () => {
    const server = "https://pocket.example.com";
    const code = "MEOW-4821";
    const id = "join_ID-12345678";

    assert.equal(pairLink(`${server}///`, code), `${server}/p/${code}`);
    assert.deepEqual(parsePairLink(pairLink(server, "meow4821")), { server, code });
    assert.deepEqual(parsePairLink(pairAppLink(`${server}/`, "meow4821")), { server, code });
    assert.deepEqual(parsePairLink(`${server}/p/meow4821/?from=share#top`), { server, code });

    assert.equal(joinLink(`${server}/`, id), `${server}/j/${id}`);
    assert.deepEqual(parseJoinLink(joinLink(server, id)), { server, id });
    assert.deepEqual(parseJoinLink(joinAppLink(server, id)), { server, id });
    assert.deepEqual(parseJoinLink(`${server}/j/${id}/?ref=qr#hash`), { server, id });

    assert.equal(parsePairLink(""), null);
    assert.equal(parseJoinLink(`${server}/j/short`), null);

    // parsePairInput: pasted chat message, bare code, server+code, invalid inputs
    assert.deepEqual(parsePairInput(`请点击链接配对：${server}/p/meow4821，有效期10分钟`), { server, code });
    assert.deepEqual(parsePairInput("  meow4821  "), { code });
    assert.deepEqual(parsePairInput("pocket.example.com:8443 meow4821"), { server: "pocket.example.com:8443", code });
    assert.equal(parsePairInput(""), null);
    assert.equal(parsePairInput("not a code"), null);
  });
});

describe("safety: client config schema, boundaries & PBT", () => {
  test("every numeric/integer config key enforces exact [min-1, min, max, max+1] boundaries", () => {
    for (const spec of CLIENT_CONFIG_KEYS) {
      assert.equal(configKeySpec(spec.key), spec);
      assert.equal(configValueError(spec, spec.default), undefined, `default invalid for ${spec.key}`);
      const section = spec.key.split(".")[0]!;
      assert.ok((CLIENT_CONFIG_SECTIONS as readonly string[]).includes(section), `unknown section ${section}`);

      if (spec.type === "integer" && spec.min !== undefined && spec.max !== undefined) {
        assert.ok(configValueError(spec, spec.min - 1), `${spec.key} should reject min-1`);
        assert.equal(configValueError(spec, spec.min), undefined, `${spec.key} should accept min`);
        assert.equal(configValueError(spec, spec.max), undefined, `${spec.key} should accept max`);
        assert.ok(configValueError(spec, spec.max + 1), `${spec.key} should reject max+1`);
        assert.ok(configValueError(spec, spec.min + 0.5), `${spec.key} should reject decimal`);
        assert.ok(configValueError(spec, Number.NaN), `${spec.key} should reject NaN`);
        assert.ok(configValueError(spec, Number.POSITIVE_INFINITY), `${spec.key} should reject Infinity`);
      } else if (spec.type === "number" && spec.min !== undefined && spec.max !== undefined) {
        assert.ok(configValueError(spec, spec.min - 0.01), `${spec.key} should reject < min`);
        assert.equal(configValueError(spec, spec.min), undefined, `${spec.key} should accept min`);
        assert.equal(configValueError(spec, spec.max), undefined, `${spec.key} should accept max`);
        assert.ok(configValueError(spec, spec.max + 0.01), `${spec.key} should reject > max`);
        assert.ok(configValueError(spec, Number.NaN), `${spec.key} should reject NaN`);
        assert.ok(configValueError(spec, Number.POSITIVE_INFINITY), `${spec.key} should reject Infinity`);
      }
    }

    // String length 500 vs 501, list length 20 vs 21
    const fontSpec = configKeySpec("general.fontFamily")!;
    assert.equal(configValueError(fontSpec, "a".repeat(500)), undefined);
    assert.ok(configValueError(fontSpec, "a".repeat(501)));

    const mirrorSpec = configKeySpec("update.mirrors")!;
    const twenty = Array.from({ length: 20 }, (_, i) => `https://m${i}.example.com/`);
    assert.equal(configValueError(mirrorSpec, twenty), undefined);
    assert.ok(configValueError(mirrorSpec, [...twenty, "https://m20.example.com/"]));
  });

  test("parseClientConfig, parseConfigText, normalizeHotkey, getConfigValue & withConfigValue invariants", () => {
    const def = defaultClientConfig();
    assert.equal(def.version, CLIENT_CONFIG_VERSION);
    assert.equal(getConfigValue(def, "update.region"), "auto");
    assert.equal(getConfigValue(def, "missing.key"), undefined);

    // Hotkey normalization & format validation
    assert.equal(normalizeHotkey("  RightAlt "), "RightOption");
    assert.equal(normalizeHotkey("Ctrl + Shift + F12"), "Ctrl+Shift+F12");
    assert.equal(normalizeConfigValue(configKeySpec("voiceInput.hotkey")!, "rightctrl"), "RightControl");
    assert.deepEqual(parseConfigText("browser.homePage", ""), { value: "" });
    assert.deepEqual(parseConfigText("browser.homePage", "https://pocket.example.com"), {
      value: "https://pocket.example.com",
    });
    assert.ok("error" in parseConfigText("browser.homePage", "ftp://pocket.example.com"));
    assert.ok("error" in parseConfigText("update.mirrors", "[invalid json"));

    // Secret detection across nested keys & $schema ignored
    const res = parseClientConfig({
      $schema: "https://pocket.example.com/schema.json",
      version: 2,
      nested: { api_key: "x", password: "y", credential: "z" },
      general: "not-an-object",
    });
    assert.equal(res.config.version, 2);
    assert.ok(res.problems.some((p) => p.key === "nested.api_key" && p.level === "error"));
    assert.ok(res.problems.some((p) => p.key === "nested.password" && p.level === "error"));
    assert.ok(res.problems.some((p) => p.key === "nested.credential" && p.level === "error"));
    assert.ok(res.problems.some((p) => p.key === "general" && p.level === "error"));
    assert.ok(res.problems.some((p) => p.key === "version" && p.level === "warn"));

    // Non-object root inputs never throw
    for (const bad of [null, undefined, 42, true, "str", [1, 2]]) {
      const parsed = parseClientConfig(bad);
      assert.equal(parsed.config.version, CLIENT_CONFIG_VERSION);
    }

    // withConfigValue roundtrips every spec default and prunes empty section on unset
    for (const spec of CLIENT_CONFIG_KEYS) {
      const written = withConfigValue({}, spec.key, spec.default);
      const reparsed = parseClientConfig(written);
      assert.deepEqual(reparsed.problems, [], `unexpected problems for ${spec.key}`);
      assert.deepEqual(getConfigValue(reparsed.config, spec.key), spec.default);
      const unset = withConfigValue(written, spec.key, undefined);
      assert.deepEqual(unset, { version: CLIENT_CONFIG_VERSION });
    }
  });
});

describe("safety: conversation ordering & model-switch/command parsers", () => {
  test("compareConvEvents orders numeric pos (including BigInt > MAX_SAFE_INTEGER), same-stem sub-indices, and ts fallbacks", () => {
    const mk = (id: string, kind: ConvEvent["kind"], ts: number, pos?: string): ConvEvent => {
      const base = { id, session: "s", ts, ...(pos !== undefined ? { pos } : {}) };
      if (kind === "turn_start") return { ...base, kind };
      if (kind === "turn_end") return { ...base, kind };
      if (kind === "usage") return { ...base, kind };
      if (kind === "tool_call") return { ...base, kind, call_id: "c1", name: "read", input: {} };
      if (kind === "tool_result") return { ...base, kind, call_id: "c1", output: "", is_error: false };
      return { ...base, kind, text: "" } as ConvEvent;
    };

    // Numeric byte offsets (not lexicographic: 9 < 10, and BigInt > 2^53)
    const big = [
      mk("e3", "assistant_message", 1, "9007199254740995"),
      mk("e1", "assistant_message", 3, "9"),
      mk("e2", "assistant_message", 2, "10"),
      mk("e4", "assistant_message", 0, "9007199254740993"),
    ];
    big.sort(compareConvEvents);
    assert.deepEqual(
      big.map((e) => e.id),
      ["e1", "e2", "e4", "e3"],
    );

    // Same pos + same stem: numeric sub-index (#0 < #2 < #10)
    const subs = [
      mk("rec#10", "assistant_message", 1, "500"),
      mk("rec#2", "assistant_message", 1, "500"),
      mk("rec#0", "assistant_message", 1, "500"),
    ];
    subs.sort(compareConvEvents);
    assert.deepEqual(
      subs.map((e) => e.id),
      ["rec#0", "rec#2", "rec#10"],
    );

    // Same pos without sub-index: logical phase rank
    const phases = [
      mk("z", "turn_end", 1, "500"),
      mk("a", "tool_result", 1, "500"),
      mk("b", "tool_call", 1, "500"),
      mk("c", "turn_start", 1, "500"),
      mk("d", "user_message", 1, "500"),
    ];
    phases.sort(compareConvEvents);
    assert.deepEqual(
      phases.map((e) => e.kind),
      ["turn_start", "user_message", "tool_call", "tool_result", "turn_end"],
    );

    // All without pos: numeric ts, then id tie-break; NaN ts treated as 0
    const noPos = [
      mk("b", "assistant_message", 200),
      mk("a", "assistant_message", 200),
      mk("c", "assistant_message", Number.NaN),
      mk("d", "assistant_message", 100),
    ];
    noPos.sort(compareConvEvents);
    assert.deepEqual(
      noPos.map((e) => e.id),
      ["c", "d", "a", "b"],
    );
  });

  test("command output & model-switch parsers cover XML tags, slash commands, subtypes, and summaries", () => {
    assert.equal(isCommandErrorOutput("Error: unknown model foo"), true);
    assert.equal(isCommandErrorOutput("\x1b[31mPermission denied\x1b[0m"), true);
    assert.equal(isCommandErrorOutput("Set model to opus"), false);
    assert.equal(isCommandErrorOutput("   "), false);

    assert.equal(isDismissedCommandOutput("Cancelled"), true);
    assert.equal(isDismissedCommandOutput("Model dialog dismissed."), true);
    assert.equal(isDismissedCommandOutput("no change"), true);
    assert.equal(isDismissedCommandOutput("Set model to opus"), false);

    assert.deepEqual(parseSlashCommandTag("<command-name>model</command-name><command-args>  opus  high </command-args>"), {
      name: "/model",
      args: "opus high",
      full: "/model opus high",
    });
    assert.equal(parseSlashCommandTag("plain text"), null);

    assert.deepEqual(parseLocalCommandOutputTag("<local-command-stderr>\x1b[31mboom\x1b[0m</local-command-stderr>"), {
      body: "boom",
      isError: true,
    });
    assert.deepEqual(parseLocalCommandOutputTag("<local-command-stdout>Set model to sonnet</local-command-stdout>"), {
      body: "Set model to sonnet",
      isError: false,
    });
    assert.equal(parseLocalCommandOutputTag("plain text"), null);

    // parseModelSwitchText across XML, slash commands, and Chinese system events
    assert.deepEqual(
      parseModelSwitchText("<command-name>/model</command-name><command-args>claude-opus-4-6:high</command-args>"),
      { model: "claude-opus-4-6", thinking: "high" },
    );
    assert.deepEqual(
      parseModelSwitchText("<command-name>/effort</command-name><command-args>xhigh</command-args>"),
      { thinking: "xhigh" },
    );
    assert.deepEqual(parseModelSwitchText("/model set gemini-2.5-pro"), { model: "gemini-2.5-pro" });
    assert.deepEqual(parseModelSwitchText("/model fast"), { thinking: "fast" });
    assert.deepEqual(parseModelSwitchText("/model"), { ackOnly: true });
    assert.deepEqual(parseModelSwitchText("/reasoning-effort max"), { thinking: "max" });
    assert.deepEqual(parseModelSwitchText("已切换模型为 gpt-5.4 · 思考 xhigh", "model_switch"), {
      model: "gpt-5.4",
      thinking: "xhigh",
    });
    assert.equal(parseModelSwitchText("Please switch to a better model later."), null);

    // parseModelSwitchEvent
    assert.deepEqual(parseModelSwitchEvent({ kind: "user_message", text: "/effort high" }), { thinking: "high" });
    assert.deepEqual(
      parseModelSwitchEvent({ kind: "user_message", text: "", injected: "<command-name>/switch</command-name><command-args>gpt-5</command-args>" }),
      { model: "gpt-5" },
    );
    assert.equal(parseModelSwitchEvent({ kind: "assistant_message" }), null);

    // matchesOptimisticCommand
    assert.equal(matchesOptimisticCommand("not a slash", { kind: "model_switch" }), false);
    assert.equal(matchesOptimisticCommand("/effort high", { kind: "model_switch", summary: "已切换思考等级为 高" }), true);
    assert.equal(matchesOptimisticCommand("/help", { kind: "model_switch" }), false);

    // formatModelSwitchSummary
    assert.equal(formatModelSwitchSummary({ model: "gpt-5.4", thinking: "xhigh" }), "已切换模型为 gpt-5.4 · 思考 超高");
    assert.equal(formatModelSwitchSummary({ model: "opus" }), "已切换模型为 opus");
    assert.equal(formatModelSwitchSummary({ thinking: "low" }), "已切换思考等级为 低");
    assert.equal(formatModelSwitchSummary({}), "已切换模型配置");
  });

  test("PBT (200 seeded adversarial strings): protocol parsers never throw on malformed, ANSI, control, or huge inputs", () => {
    const rng = createRng(0xbadc0de);
    const atoms = [
      "",
      " ",
      "\t",
      "\n",
      "\r\n",
      "\0",
      "\x1b[31m",
      "\x1b]0;title\x07",
      "\u200B",
      "\uFEFF",
      "\u00AD",
      "/",
      "\\",
      "..",
      ":",
      "@",
      "#",
      "?",
      "[",
      "]",
      "{",
      "}",
      '"',
      "'",
      "<",
      ">",
      "(",
      ")",
      "pasted_content",
      "command-name",
      "local-command-stdout",
      "https://pocket.example.com",
      "herdrpocket://",
      "gpt-5",
      "claude-opus-4-6",
      "high",
      "auto",
      "1.0.0",
      "-rc.1",
      "中文",
      "❯",
      "●",
      "▸",
      "x".repeat(250),
    ];

    for (let i = 0; i < 200; i++) {
      const pieces = 1 + Math.floor(rng() * 8);
      let s = "";
      for (let j = 0; j < pieces; j++) s += atoms[Math.floor(rng() * atoms.length)]!;

      assert.doesNotThrow(() => parseAgentKey(s));
      assert.doesNotThrow(() => isAttachedPathLine(s));
      assert.doesNotThrow(() => splitFiles(s));
      assert.doesNotThrow(() => unwrapPastedContent(s));
      assert.doesNotThrow(() => sameMessage(s, s));
      assert.doesNotThrow(() => extractTerminalQueuedMessages(s));
      assert.doesNotThrow(() => parsePairLink(s));
      assert.doesNotThrow(() => parseJoinLink(s));
      assert.doesNotThrow(() => parsePairInput(s));
      assert.doesNotThrow(() => parseSlashCommandTag(s));
      assert.doesNotThrow(() => parseLocalCommandOutputTag(s));
      assert.doesNotThrow(() => parseModelSwitchText(s));
      assert.doesNotThrow(() => parseClientConfig(s));
      assert.doesNotThrow(() => parseConfigText("update.preferredSource", s));
    }
  });
});
