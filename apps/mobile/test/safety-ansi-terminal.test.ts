import assert from "node:assert/strict";
import test from "node:test";
import {
  ANSI16,
  TERM_BG,
  TERM_FG,
  color256,
  contrast,
  ensureReadable,
  isWide,
  parseAnsi,
  parseAnsiLine,
  runColors,
  sgrKey,
} from "../src/lib/ansi.ts";
import {
  matchShellPromptLine,
  normalizeShellCommand,
  parseTerminalChatTranscript,
  shellTurnMatchesCommand,
  stripTermAnsi,
} from "../src/lib/terminalChat.ts";
import {
  TERM_KEYS,
  defaultTermKeyLayout,
  normalizeTermKeyLayout,
  visibleTermKeys,
} from "../src/lib/termkeys.ts";
import {
  PAD_PAGES,
  PAD_ROW,
  PAD_SEQ,
  PAD_SNIPPETS,
  clampPadRow,
  padChar,
  padSpecial,
  type PadSpecial,
} from "../src/lib/termpad.ts";
import { chunks, typingDiff } from "../src/lib/typing.ts";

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

// ---------------------------------------------------------------------------
// ansi.ts
// ---------------------------------------------------------------------------

test("color256 covers all 256 valid xterm palette indices with valid 6-digit hex colors", () => {
  for (let i = 0; i < 16; i++) {
    assert.equal(color256(i), ANSI16[i], `ANSI16 index ${i}`);
  }
  // 6x6x6 color cube corners & edges
  assert.equal(color256(16), "#000000");
  assert.equal(color256(21), "#0000ff");
  assert.equal(color256(46), "#00ff00");
  assert.equal(color256(196), "#ff0000");
  assert.equal(color256(231), "#ffffff");
  // 24-step grayscale ramp (232..255 => 8..238 step 10)
  assert.equal(color256(232), "#080808");
  assert.equal(color256(255), "#eeeeee");

  for (let i = 0; i <= 255; i++) {
    const hex = color256(i);
    assert.ok(/^#[0-9a-fA-F]{6}$/.test(hex), `color256(${i}) produced invalid hex: ${hex}`);
  }
});

test("ANSI16 palette and TERM_FG satisfy WCAG AA >= 4.5:1 contrast on TERM_BG", () => {
  assert.equal(ANSI16.length, 16);
  assert.ok(contrast(TERM_FG, TERM_BG) >= 4.5);
  for (let i = 0; i < ANSI16.length; i++) {
    const c = ANSI16[i]!;
    const ratio = contrast(c, TERM_BG);
    assert.ok(ratio >= 4.5, `ANSI16[${i}] (${c}) contrast ${ratio.toFixed(2)} < 4.5`);
    // Contrast is symmetric and bounded within [1, 21]
    assert.equal(contrast(c, TERM_BG), contrast(TERM_BG, c));
    assert.ok(ratio >= 1 && ratio <= 21);
  }
  assert.equal(Math.round(contrast("#000000", "#ffffff")), 21);
  assert.equal(contrast("#123456", "#123456"), 1);
});

test("isWide obeys boundary triples across CJK, Hangul, Fullwidth, and Emoji ranges", () => {
  const ranges: ReadonlyArray<readonly [number, number]> = [
    [0x1100, 0x115f],
    [0x2e80, 0x303e],
    [0x3041, 0x33ff],
    [0x3400, 0x4dbf],
    [0x4e00, 0x9fff],
    [0xa000, 0xa4cf],
    [0xac00, 0xd7a3],
    [0xf900, 0xfaff],
    [0xfe30, 0xfe4f],
    [0xff00, 0xff60],
    [0xffe0, 0xffe6],
    [0x1f300, 0x1f64f],
    [0x1f900, 0x1f9ff],
    [0x20000, 0x3fffd],
  ];
  const inAny = (cp: number) => ranges.some(([a, b]) => cp >= a && cp <= b);
  for (const [lo, hi] of ranges) {
    assert.equal(isWide(lo), true, `lo 0x${lo.toString(16)} should be wide`);
    assert.equal(isWide(hi), true, `hi 0x${hi.toString(16)} should be wide`);
    assert.equal(isWide(lo - 1), inAny(lo - 1), `lo-1 0x${(lo - 1).toString(16)}`);
    assert.equal(isWide(hi + 1), inAny(hi + 1), `hi+1 0x${(hi + 1).toString(16)}`);
  }
  assert.equal(isWide(0x0041), false); // 'A'
  assert.equal(isWide(0x0020), false); // ' '
});

test("parseAnsi handles SGR 16/256/truecolor, colon params, reset, flags, and non-SGR escapes", () => {
  // Empty input
  assert.deepEqual(parseAnsi(""), [{ runs: [], cells: 0 }]);

  // Standard 16, bright, reset, bold/dim/italic/underline/inverse & off codes (22/23/24/27/39/49)
  const styled = parseAnsi(
    "\x1b[1;3;4;31;42mHi\x1b[22;23;24;39;49mPlain\x1b[91;102;7mRev\x1b[27;0mEnd",
  );
  assert.equal(styled.length, 1);
  assert.equal(styled[0]!.cells, 13);
  assert.equal(styled[0]!.runs.length, 4);
  assert.equal(styled[0]!.runs[0]!.text, "Hi");
  assert.equal(styled[0]!.runs[0]!.bold, true);
  assert.equal(styled[0]!.runs[0]!.italic, true);
  assert.equal(styled[0]!.runs[0]!.underline, true);
  assert.equal(styled[0]!.runs[0]!.fg, ANSI16[1]);
  assert.equal(styled[0]!.runs[0]!.bg, ANSI16[2]);

  assert.equal(styled[0]!.runs[1]!.text, "Plain");
  assert.equal(styled[0]!.runs[1]!.bold, false);
  assert.equal(styled[0]!.runs[1]!.italic, false);
  assert.equal(styled[0]!.runs[1]!.underline, false);
  assert.equal(styled[0]!.runs[1]!.fg, undefined);
  assert.equal(styled[0]!.runs[1]!.bg, undefined);

  assert.equal(styled[0]!.runs[2]!.text, "Rev");
  assert.equal(styled[0]!.runs[2]!.fg, ANSI16[9]);
  assert.equal(styled[0]!.runs[2]!.bg, ANSI16[10]);
  assert.equal(styled[0]!.runs[2]!.inverse, true);

  assert.equal(styled[0]!.runs[3]!.text, "End");
  assert.equal(sgrKey(styled[0]!.runs[3]!), "");

  // Semicolon 256-color and truecolor
  const semi = parseAnsi("\x1b[38;5;196;48;2;16;32;48mRGB\x1b[m!");
  assert.equal(semi[0]!.runs[0]!.fg, "#ff0000");
  assert.equal(semi[0]!.runs[0]!.bg, "#102030");
  assert.equal(semi[0]!.runs[1]!.fg, undefined);
  assert.equal(semi[0]!.runs[1]!.bg, undefined);

  // Colon sub-params (ISO-8613-3: 38:5:n and 38:2::r:g:b)
  const colon = parseAnsi("\x1b[38:2::10:20:30;48:5:21mC");
  assert.equal(colon[0]!.runs[0]!.fg, "#0a141e");
  assert.equal(colon[0]!.runs[0]!.bg, "#0000ff");

  // Drops OSC (BEL and ST), DCS, APC, PM, charset designators, cursor moves, and truncated EOF escapes
  const noise =
    "\x1b]0;Window Title\x07" +
    "\x1b]8;;https://pocket.example.com\x1b\\Link\x1b]8;;\x1b\\" +
    "\x1bP1$r\x1b\\" +
    "\x1b_app-cmd\x1b\\" +
    "\x1b^privacy\x1b\\" +
    "\x1b(B\x1b)0\x1b[2J\x1b[1;1HOK\x1b[38;2;10";
  const cleaned = parseAnsi(noise);
  assert.equal(cleaned.length, 1);
  assert.equal(cleaned[0]!.runs.map((r) => r.text).join(""), "LinkOK");
  assert.equal(cleaned[0]!.cells, 6);

  // Unterminated OSC at EOF terminates cleanly without throwing
  const eofOsc = parseAnsi("before\x1b]0;unterminated");
  assert.equal(eofOsc[0]!.runs.map((r) => r.text).join(""), "before");
});

test("parseAnsi splits wide CJK/emoji runs, attaches combining marks, expands tabs, and trims trailing blanks", () => {
  // Wide CJK characters get wide:true and 2 cells each
  const cjk = parseAnsi("a中文b");
  assert.equal(cjk[0]!.cells, 6);
  assert.deepEqual(
    cjk[0]!.runs.map((r) => ({ text: r.text, wide: r.wide })),
    [
      { text: "a", wide: undefined },
      { text: "中文", wide: true },
      { text: "b", wide: undefined },
    ],
  );

  // Combining mark + variation selector attach with 0 extra cells
  const comb = parseAnsi("e\u0301\ufe0f");
  assert.equal(comb[0]!.cells, 1);
  assert.equal(comb[0]!.runs[0]!.text, "e\u0301\ufe0f");

  // Tab expansion to next multiple of 8
  const tabbed = parseAnsi("ab\tc\t!");
  assert.equal(tabbed[0]!.cells, 17);
  assert.equal(tabbed[0]!.runs[0]!.text, "ab      c       !");

  // Trailing plain blank lines trimmed, bg-coloured spaces preserved
  const trimmed = parseAnsi("top\n   \n\n");
  assert.equal(trimmed.length, 1);
  assert.equal(trimmed[0]!.runs[0]!.text, "top");

  const withBg = parseAnsi("top\n\x1b[41m   \x1b[0m\n");
  assert.equal(withBg.length, 2);
  assert.equal(withBg[1]!.cells, 3);
  assert.equal(withBg[1]!.runs[0]!.text, "   ");
  assert.equal(withBg[1]!.runs[0]!.bg, ANSI16[1]);
});

test("parseAnsiLine chained across lines matches parseAnsi cross-line SGR continuity", () => {
  const rawLines = ["\x1b[1;32mheader", "still green\x1b[3m italic", "\x1b[0mreset"];
  const whole = parseAnsi(rawLines.join("\n"));
  let st = {};
  const chained = rawLines.map((ln) => {
    const r = parseAnsiLine(ln, st);
    st = r.end;
    return r.line;
  });
  assert.deepEqual(chained, whole);
});

test("runColors and ensureReadable enforce contrast >= 4.5 on dark & light backgrounds and sanitize invalid hex", () => {
  // Low-contrast dark-on-dark nudged toward white
  const darkOnDark = runColors({ fg: "#1b1724", bg: TERM_BG });
  assert.ok(contrast(darkOnDark.fg, TERM_BG) >= 4.5);

  // Low-contrast light-on-light nudged toward black
  const lightOnLight = runColors({ fg: "#f0f0f0", bg: "#ffffff" });
  assert.ok(contrast(lightOnLight.fg, "#ffffff") >= 4.5);

  // Inverse swaps fg and bg
  const inv = runColors({ fg: "#FF7A8A", bg: "#17131F", inverse: true });
  assert.equal(inv.bg, "#FF7A8A");
  assert.ok(contrast(inv.fg, "#FF7A8A") >= 4.5);

  // Dim never drops below 4.5:1
  const dim = runColors({ fg: ANSI16[0], dim: true });
  assert.ok(contrast(dim.fg, TERM_BG) >= 4.5);

  // Invalid hex falls back to TERM_FG / undefined bg
  const bad = runColors({ fg: "not-a-hex", bg: "#123" });
  assert.equal(bad.bg, undefined);
  assert.ok(/^#[0-9a-fA-F]{6}$/.test(bad.fg));
  assert.ok(contrast(bad.fg, TERM_BG) >= 4.5);

  // ensureReadable cache consistency
  const r1 = ensureReadable("#222222", "#111111");
  const r2 = ensureReadable("#222222", "#111111");
  assert.equal(r1, r2);
  assert.ok(contrast(r1, "#111111") >= 4.5);
});

test("parseAnsi seeded fuzz: never throws, always yields finite non-negative cells and valid styles", () => {
  const rng = createRng(0x5a17c0de);
  const atoms = [
    "abc",
    "中文",
    "🔥",
    "\t",
    "\n",
    "\r",
    "\x00",
    "\x07",
    "\x1b[0m",
    "\x1b[1;31;44m",
    "\x1b[38;5;200m",
    "\x1b[48;2;12;34;56m",
    "\x1b[38:2::40:80:120m",
    "\x1b[2K",
    "\x1b]0;title\x07",
    "\x1b]8;;https://pocket.example.com\x1b\\",
    "\x1bPignored\x1b\\",
    "\x1b(B",
    "\x1b[",
    "\u0301",
    "\u200d",
    "\ufe0f",
    "   ",
  ];
  for (let trial = 0; trial < 200; trial++) {
    const len = 1 + Math.floor(rng() * 35);
    let s = "";
    for (let i = 0; i < len; i++) {
      s += atoms[Math.floor(rng() * atoms.length)]!;
    }
    const lines = parseAnsi(s);
    assert.ok(lines.length >= 1, `trial ${trial}: at least one line`);
    for (const ln of lines) {
      assert.ok(Number.isInteger(ln.cells) && ln.cells >= 0, `trial ${trial}: invalid cells ${ln.cells}`);
      for (const run of ln.runs) {
        const c = runColors(run);
        assert.ok(/^#[0-9a-fA-F]{6}$/.test(c.fg), `trial ${trial}: invalid fg ${c.fg}`);
        if (c.bg !== undefined) {
          assert.ok(/^#[0-9a-fA-F]{6}$/.test(c.bg), `trial ${trial}: invalid bg ${c.bg}`);
        }
      }
    }
  }
});

// ---------------------------------------------------------------------------
// terminalChat.ts
// ---------------------------------------------------------------------------

test("stripTermAnsi removes CSI, OSC, APC, ESC sequences and normalizes CRLF", () => {
  assert.equal(stripTermAnsi(""), "");
  assert.equal(
    stripTermAnsi("\x1b]0;zsh\x07\x1b_apc-body\x1b\\\x1b[32mhello\x1b[0m\r\nworld"),
    "hello\nworld",
  );
  assert.equal(stripTermAnsi("\x1bMplain\x1bE"), "plain");
});

test("matchShellPromptLine recognizes Unix, PowerShell, and modern glyph prompts while rejecting numeric currency", () => {
  assert.equal(matchShellPromptLine(""), null);
  assert.equal(matchShellPromptLine("   "), null);

  assert.deepEqual(matchShellPromptLine("dev@host ~/repo $ git status"), {
    prompt: "dev@host ~/repo $",
    command: "git status",
  });
  assert.deepEqual(matchShellPromptLine("PS C:\\work\\app> pnpm test"), {
    prompt: "PS C:\\work\\app>",
    command: "pnpm test",
  });
  assert.deepEqual(matchShellPromptLine("➜  project git:(main) ls -la"), {
    prompt: "➜  project git:(main)",
    command: "ls -la",
  });
  assert.deepEqual(matchShellPromptLine("❯ echo hi"), {
    prompt: "❯",
    command: "echo hi",
  });
  assert.deepEqual(matchShellPromptLine("~/src $ pwd"), {
    prompt: "~/src $",
    command: "pwd",
  });

  // Currency/percentage/numbered lines starting with $, %, # followed by digits are NOT prompts
  assert.equal(matchShellPromptLine("$ 100"), null);
  assert.equal(matchShellPromptLine("% 42"), null);
  assert.equal(matchShellPromptLine("# 123"), null);
});

test("parseTerminalChatTranscript separates preamble, completed/empty/open turns, and CR overwrites", () => {
  const transcript = [
    "Last login: Mon Jan 01",
    "\x1b[32mdev@box ~ $\x1b[0m echo first",
    "",
    "loading...\rfirst output",
    "",
    "dev@box ~ $ true",
    "dev@box ~ $ running-cmd",
    "partial output",
  ].join("\n");

  const parsed = parseTerminalChatTranscript(transcript);
  assert.deepEqual(parsed.preambleLines, ["Last login: Mon Jan 01"]);
  assert.equal(parsed.turns.length, 3);
  assert.equal(parsed.currentPrompt, "dev@box ~ $");

  assert.equal(parsed.turns[0]!.command, "echo first");
  assert.deepEqual(parsed.turns[0]!.outputLines, ["first output"]);
  assert.equal(parsed.turns[0]!.hasNextPrompt, true);
  assert.equal(parsed.turns[0]!.completedEmpty, false);

  assert.equal(parsed.turns[1]!.command, "true");
  assert.deepEqual(parsed.turns[1]!.outputLines, []);
  assert.equal(parsed.turns[1]!.hasNextPrompt, true);
  assert.equal(parsed.turns[1]!.completedEmpty, true);

  assert.equal(parsed.turns[2]!.command, "running-cmd");
  assert.deepEqual(parsed.turns[2]!.outputLines, ["partial output"]);
  assert.equal(parsed.turns[2]!.hasNextPrompt, false);
  assert.equal(parsed.turns[2]!.completedEmpty, false);

  // Command normalization and matching
  assert.equal(normalizeShellCommand("  git   status\t-s  "), "git status -s");
  assert.equal(
    normalizeShellCommand(normalizeShellCommand("  a\tb  c ")),
    normalizeShellCommand("  a\tb  c "),
  );
  assert.equal(shellTurnMatchesCommand(parsed.turns[0]!, "echo   first"), true);
  assert.equal(shellTurnMatchesCommand(parsed.turns[0]!, "first"), true);
  assert.equal(shellTurnMatchesCommand(parsed.turns[0]!, "   "), false);
  assert.equal(shellTurnMatchesCommand(parsed.turns[0]!, "other"), false);
});

// ---------------------------------------------------------------------------
// typing.ts (Differential Oracle & Conservation PBT)
// ---------------------------------------------------------------------------

function applyTypingDiffOracle(before: string, diff: string): string {
  const buf = Array.from(before);
  for (const ch of Array.from(diff)) {
    if (ch === "\x7f") {
      buf.pop();
    } else {
      buf.push(ch);
    }
  }
  return buf.join("");
}

test("typingDiff satisfies exact roundtrip oracle across 300 seeded ASCII, CJK, and emoji mutations", () => {
  assert.equal(typingDiff("", ""), "");
  assert.equal(typingDiff("abc", "abc"), "");
  assert.equal(typingDiff("abc", "abcdef"), "def");
  assert.equal(typingDiff("nihao", "你好"), "\x7f\x7f\x7f\x7f\x7f你好");
  assert.equal(typingDiff("hi😀a", "hi🚀b"), "\x7f\x7f🚀b");

  const rng = createRng(0x7191a6);
  const alphabet = ["a", "b", " ", "中", "文", "😀", "🚀", "\u200b", "1", "/"];
  const randStr = () => {
    const n = Math.floor(rng() * 20);
    let out = "";
    for (let i = 0; i < n; i++) out += alphabet[Math.floor(rng() * alphabet.length)]!;
    return out;
  };
  for (let i = 0; i < 300; i++) {
    const before = randStr();
    const after = randStr();
    const diff = typingDiff(before, after);
    assert.equal(
      applyTypingDiffOracle(before, after === before ? "" : diff),
      after,
      `seed trial ${i}: before=${JSON.stringify(before)} after=${JSON.stringify(after)}`,
    );
    // Diff is minimal: all backspaces precede all inserted chars
    const firstNonBs = diff.search(/[^\x7f]/);
    if (firstNonBs >= 0) {
      assert.equal(diff.slice(firstNonBs).includes("\x7f"), false, `trial ${i}: BS after insert`);
    }
  }
});

test("chunks preserves content, respects max code points, and never splits surrogate pairs", () => {
  assert.deepEqual(chunks(""), []);
  assert.deepEqual(chunks("ab", 2), ["ab"]);
  assert.deepEqual(chunks("abc", 2), ["ab", "c"]);
  assert.deepEqual(chunks("abcd", 2), ["ab", "cd"]);

  // Boundary triples around max=4 with 4-byte emoji (2 UTF-16 code units each)
  for (const count of [3, 4, 5, 8, 9]) {
    const s = "😀".repeat(count);
    const parts = chunks(s, 4);
    assert.equal(parts.join(""), s);
    assert.equal(parts.length, Math.ceil(count / 4));
    for (const part of parts) {
      const cps = Array.from(part);
      assert.ok(cps.length >= 1 && cps.length <= 4);
      // No lone surrogates
      for (const ch of cps) {
        const cp = ch.codePointAt(0)!;
        assert.ok(cp < 0xd800 || cp > 0xdfff, `lone surrogate in chunk: ${part}`);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// termkeys.ts (Idempotence & Neighbor-Insertion PBT)
// ---------------------------------------------------------------------------

test("termkeys layout normalization is idempotent, drops unknowns/duplicates, and inserts missing keys by neighbor", () => {
  const def = defaultTermKeyLayout();
  assert.equal(def.order.length, TERM_KEYS.length);
  assert.equal(def.visible.includes("space"), false);
  assert.equal(def.visible.includes("ctrlD"), false);
  assert.equal(def.visible.includes("ctrlL"), false);
  assert.equal(def.visible.includes("enter"), true);

  // Invalid inputs fall back to default
  for (const bad of [null, undefined, 42, "enter", {}, { order: "bad", visible: [] }, { order: [], visible: null }]) {
    assert.deepEqual(normalizeTermKeyLayout(bad), def);
  }

  // Missing built-in key ("up") inserts right after its nearest earlier neighbor ("esc") and becomes visible;
  // missing default-hidden key ("ctrlL") inserts after "ctrlD" and stays hidden.
  const partial = normalizeTermKeyLayout({
    order: ["esc", "enter", "unknownKey", "esc", "ctrlD"],
    visible: ["enter", "unknownKey"],
  });
  assert.equal(partial.order.indexOf("up"), partial.order.indexOf("esc") + 1);
  assert.equal(partial.visible.includes("up"), true);
  assert.equal(partial.order.indexOf("ctrlL"), partial.order.indexOf("ctrlD") + 1);
  assert.equal(partial.visible.includes("ctrlL"), false);
  assert.equal(partial.order.length, TERM_KEYS.length);

  // Visible order ALWAYS follows `order` order
  const vis = visibleTermKeys(partial);
  assert.deepEqual(
    vis.map((k) => k.id),
    partial.visible,
  );

  // Seeded permutation idempotence across 100 random corrupted layouts
  const rng = createRng(0x7e4a123);
  const allIds = [...TERM_KEYS.map((k) => k.id), "bogus", "__proto__", "constructor", ""];
  for (let trial = 0; trial < 100; trial++) {
    const order: unknown[] = [];
    const visible: unknown[] = [];
    const nOrder = Math.floor(rng() * 18);
    const nVis = Math.floor(rng() * 18);
    for (let i = 0; i < nOrder; i++) order.push(allIds[Math.floor(rng() * allIds.length)]);
    for (let i = 0; i < nVis; i++) visible.push(allIds[Math.floor(rng() * allIds.length)]);
    const once = normalizeTermKeyLayout({ order, visible });
    const twice = normalizeTermKeyLayout(once);
    assert.deepEqual(twice, once, `idempotence failed at trial ${trial}`);
    assert.equal(once.order.length, TERM_KEYS.length);
    assert.equal(new Set(once.order).size, TERM_KEYS.length);
    assert.equal(new Set(once.visible).size, once.visible.length);
    // visible must be a subsequence of order
    let cursor = -1;
    for (const id of once.visible) {
      const idx = once.order.indexOf(id);
      assert.ok(idx > cursor, `visible not ordered by order at trial ${trial}`);
      cursor = idx;
    }
  }
});

// ---------------------------------------------------------------------------
// termpad.ts
// ---------------------------------------------------------------------------

test("clampPadRow enforces [28, 46] bounds and falls back to initial 34 on non-finite/non-number inputs", () => {
  assert.equal(clampPadRow(PAD_ROW.min - 1), PAD_ROW.min);
  assert.equal(clampPadRow(PAD_ROW.min), PAD_ROW.min);
  assert.equal(clampPadRow(PAD_ROW.min + 1), PAD_ROW.min + 1);
  assert.equal(clampPadRow(PAD_ROW.max - 1), PAD_ROW.max - 1);
  assert.equal(clampPadRow(PAD_ROW.max), PAD_ROW.max);
  assert.equal(clampPadRow(PAD_ROW.max + 1), PAD_ROW.max);
  assert.equal(clampPadRow(34.6), 35);
  assert.equal(clampPadRow(-100), PAD_ROW.min);
  assert.equal(clampPadRow(999), PAD_ROW.max);
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, null, undefined, "36", {}]) {
    assert.equal(clampPadRow(bad), PAD_ROW.initial);
  }
});

test("padSpecial and padChar generate exact xterm byte sequences", () => {
  const specials = Object.keys(PAD_SEQ) as PadSpecial[];
  for (const k of specials) {
    assert.equal(padSpecial(k, {}), PAD_SEQ[k]);
  }
  assert.equal(padSpecial("tab", { shift: true }), "\x1b[Z");
  assert.equal(padSpecial("enter", { shift: true }), "\x1b[27;2;13~");
  assert.equal(padSpecial("up", { shift: true }), "\x1b[1;2A");
  assert.equal(padSpecial("down", { ctrl: true }), "\x1b[1;5B");
  assert.equal(padSpecial("right", { ctrl: true }), "\x1b[1;5C");
  assert.equal(padSpecial("left", { shift: true }), "\x1b[1;2D");

  // Ctrl+A..Z map to 0x01..0x1a regardless of input case
  for (let i = 0; i < 26; i++) {
    const lower = String.fromCharCode(97 + i);
    const upper = String.fromCharCode(65 + i);
    const expected = String.fromCharCode(i + 1);
    assert.equal(padChar(lower, { ctrl: true }), expected);
    assert.equal(padChar(upper, { ctrl: true }), expected);
  }
  assert.equal(padChar("c", { ctrl: true }), "\x03");
  assert.equal(padChar(" ", { ctrl: true }), "\x00");
  assert.equal(padChar("@", { ctrl: true }), "\x00");
  assert.equal(padChar("?", { ctrl: true }), "\x7f");
  assert.equal(padChar("[", { ctrl: true }), "\x1b");
  assert.equal(padChar("]", { ctrl: true }), "\x1d");
  assert.equal(padChar("a", { shift: true }), "A");
  assert.equal(padChar("a", {}), "a");
  assert.equal(padChar("", { ctrl: true }), "");
  assert.equal(padChar("1", { ctrl: true }), "1");
  assert.equal(padChar("中", { ctrl: true }), "中");

  // Structural integrity of PAD_PAGES and PAD_SNIPPETS
  assert.equal(PAD_PAGES.letters.length, 5);
  assert.equal(PAD_PAGES.symbols.length, 5);
  for (const page of [PAD_PAGES.letters, PAD_PAGES.symbols]) {
    for (const row of page) {
      assert.ok(row.length > 0);
      for (const key of row) {
        if (key.w !== undefined) assert.ok(key.w > 0 && Number.isFinite(key.w));
        if (key.kind === "special") assert.ok(key.key in PAD_SEQ);
      }
    }
  }
  assert.ok(PAD_SNIPPETS.length > 0);
  for (const snip of PAD_SNIPPETS) assert.ok(snip.trim().length > 0);
});
