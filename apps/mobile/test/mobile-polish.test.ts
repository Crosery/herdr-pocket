/**
 * Regression & stress verification suite for the 4 Mobile Polish items:
 *   1. Minimal-White Assistant Cards PC Parity (`(tabs)/index.tsx`, `notice.tsx`, `(tabs)/_layout.tsx`)
 *   2. Mobile Assistant Keyboard Open & Return Polish (`_layout.tsx`, `index.tsx`, `PocketKeyboardAvoidingView.tsx`, `useKeyboardState.ts`, `keyboardMetrics.ts`)
 *   3. Mobile Markdown HTML Tag Preview (`markdownHtml.ts`, `md.tsx`, `MobileFileViewer.tsx`)
 *   4. Mobile Terminal Nerd Font & Symbol Glyphs (`PocketTermSymbols.ttf`, `tokens.ts`, `_layout.tsx`, `termGlyphs.ts`, `detail.tsx`)
 *
 * Run from `apps/mobile`:
 *   pnpm test
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  initialKeyboardFocusGuard,
  stepKeyboardFocusGuard,
} from "../src/lib/keyboardMetrics.ts";
import {
  decodeHtmlEntities,
  normalizeMarkdownHtml,
  stripStrayHtmlTags,
} from "../src/lib/markdownHtml.ts";
import {
  isEmojiProneMonoSymbol,
  splitTerminalSymbolRuns,
  usesTerminalSymbolFont,
} from "../src/lib/termGlyphs.ts";

interface FsApi {
  existsSync: (p: string) => boolean;
  readFileSync: (p: string, enc: string) => string;
  statSync: (p: string) => { size: number };
}

interface UrlApi {
  fileURLToPath: (u: URL) => string;
}

async function getFsUrl(): Promise<{ fs: FsApi; url: UrlApi }> {
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const fs = (await import(fsSpec)) as FsApi;
  const url = (await import(urlSpec)) as UrlApi;
  return { fs, url };
}

async function mobilePath(rel: string): Promise<string> {
  const { url } = await getFsUrl();
  return url.fileURLToPath(new URL(rel, import.meta.url));
}

async function readMobile(rel: string): Promise<string> {
  const { fs, url } = await getFsUrl();
  return fs.readFileSync(url.fileURLToPath(new URL(rel, import.meta.url)), "utf8");
}

function nowMs(): number {
  const perf = (globalThis as { performance?: { now: () => number } }).performance;
  return perf ? perf.now() : Date.now();
}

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
// 1. Minimal-White Assistant Cards PC Parity
// ---------------------------------------------------------------------------

test("Polish-1: assistant cards, bubbles, composer, and tab bar match PC minimal-white surface2/border parity while keeping NoticeBubble/ActionCard invariants", async () => {
  const noticeSrc = await readMobile("../src/components/notice.tsx");
  const indexSrc = await readMobile("../src/app/(tabs)/index.tsx");
  const actionCardSrc = await readMobile("../src/components/MobileAssistantActionCard.tsx");
  const tabsLayoutSrc = await readMobile("../src/app/(tabs)/_layout.tsx");

  // NoticeBubble uses surface2 + divider border and preserves protected overlap-bug invariants
  assert.ok(/backgroundColor:\s*p\.surface2,\s*borderWidth:\s*1,\s*borderColor:\s*p\.divider/.test(noticeSrc));
  assert.ok(/export function AgentLink/.test(noticeSrc));
  assert.ok(/<AgentLink\b/.test(noticeSrc));
  assert.equal(/position:\s*["'](?:absolute|sticky)["']/.test(noticeSrc), false);

  // Assistant borderless Thinking orb, borderless ChatUI prose, neutral user pill, ActionCard, quote box, Composer
  assert.ok(/function Thinking[\s\S]*?<MobileAssistantThinkingOrb\b/.test(indexSrc));
  assert.ok(/backgroundColor:\s*p\.surface2,\s*borderWidth:\s*StyleSheet\.hairlineWidth,\s*borderColor:\s*p\.divider,\s*borderRadius:\s*18/.test(indexSrc));
  assert.ok(/item\.error\s*\?[\s\S]{0,220}backgroundColor:\s*p\.errorContainer/.test(indexSrc));
  assert.ok(
    /<Card\s+style=\{\{\s*padding:\s*space\.md,\s*gap:\s*space\.sm,\s*backgroundColor:\s*p\.surface2,\s*borderWidth:\s*pending\s*\?\s*1\.5\s*:\s*1,\s*borderColor:\s*pending\s*\?\s*p\.accentBorder\s*:\s*p\.divider\s*\}\}>/.test(indexSrc) ||
      /padding:\s*space\.md,\s*gap:\s*space\.sm,[^}]*backgroundColor:\s*p\.surface2,\s*borderWidth:\s*1\.5,\s*borderColor:\s*p\.accentBorder/.test(actionCardSrc),
  );
  assert.ok(
    /backgroundColor:\s*p\.surface,\s*borderWidth:\s*1,\s*borderColor:\s*p\.divider,\s*borderRadius:\s*radius\.sm/.test(indexSrc) ||
      /backgroundColor:\s*p\.surface,\s*borderWidth:\s*1,\s*borderColor:\s*p\.divider,\s*borderRadius:\s*radius\.sm/.test(actionCardSrc),
  );
  assert.ok(/<AgentLink\b/.test(indexSrc));
  assert.ok(/function Composer[\s\S]*?borderWidth:\s*1,[\s\S]*?borderColor:\s*p\.divider,[\s\S]*?shadowOpacity:\s*p\.dark\s*\?\s*0\.2\s*:\s*0\.06/.test(indexSrc));

  // Tab bar hairline divider border
  assert.ok(/borderTopWidth:\s*StyleSheet\.hairlineWidth/.test(tabsLayoutSrc));
  assert.ok(/borderTopColor:\s*p\.divider/.test(tabsLayoutSrc));
});

// ---------------------------------------------------------------------------
// 2. Mobile Assistant Keyboard Open & Return Polish
// ---------------------------------------------------------------------------

test("Polish-2: tabs layout, assistant screen, useKeyboardState, and PocketKeyboardAvoidingView prevent iOS double-jumps and global LayoutAnimation leaks", async () => {
  const tabsLayoutSrc = await readMobile("../src/app/(tabs)/_layout.tsx");
  const indexSrc = await readMobile("../src/app/(tabs)/index.tsx");
  const kbStateSrc = await readMobile("../src/lib/useKeyboardState.ts");
  const kavSrc = await readMobile("../src/components/PocketKeyboardAvoidingView.tsx");

  assert.ok(/tabBarHideOnKeyboard:\s*Platform\.OS\s*===\s*["']android["']/.test(tabsLayoutSrc));
  assert.ok(/keyboardDismissMode=\{Platform\.OS\s*===\s*["']ios["']\s*\?\s*["']interactive["']\s*:\s*["']on-drag["']\}/.test(indexSrc));
  assert.ok(/useFocusEffect\([\s\S]*?Keyboard\.dismiss\(\)/.test(indexSrc));
  assert.ok(/function Welcome[\s\S]*?onPress=\{Keyboard\.dismiss\}/.test(indexSrc));

  // Zero global LayoutAnimation.configureNext calls in useKeyboardState (strip comments first)
  const kbCodeOnly = kbStateSrc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  assert.equal(/LayoutAnimation\.configureNext/.test(kbCodeOnly), false);
  assert.ok(/stepKeyboardFocusGuard/.test(kavSrc));
  assert.ok(/withTiming/.test(kavSrc));
});

test("Polish-2: keyboard focus guard eliminates stale-keyboard bounce when returning from /agent/[key] to (tabs)/index", () => {
  // Start focused on (tabs)/index with keyboard closed
  let guard = initialKeyboardFocusGuard({
    active: true,
    skipStaleGuard: false,
    keyboardOpen: false,
    showSeq: 0,
  });

  // Navigate to /agent/[key]: (tabs)/index blurs
  let res = stepKeyboardFocusGuard(guard, {
    active: false,
    skipStaleGuard: false,
    keyboardOpen: false,
    showSeq: 0,
  });
  guard = res.next;
  assert.equal(res.allowPadding, false);
  assert.equal(res.shouldDismissStale, false);

  // While blurred, /agent/[key] opens keyboard (showSeq = 5)
  res = stepKeyboardFocusGuard(guard, {
    active: false,
    skipStaleGuard: false,
    keyboardOpen: true,
    showSeq: 5,
  });
  guard = res.next;
  assert.equal(res.allowPadding, false);

  // User navigates back to (tabs)/index while /agent/[key]'s keyboard is still open/dismissing
  res = stepKeyboardFocusGuard(guard, {
    active: true,
    skipStaleGuard: false,
    keyboardOpen: true,
    showSeq: 5,
  });
  guard = res.next;
  assert.equal(res.allowPadding, false, "must NOT apply stale keyboard padding on focus return");
  assert.equal(res.shouldDismissStale, true, "must request dismiss of stale keyboard on focus return");

  // Intermediate keyboardWillChangeFrame during dismiss keeps same showSeq=5 -> still suppressed
  res = stepKeyboardFocusGuard(guard, {
    active: true,
    skipStaleGuard: false,
    keyboardOpen: true,
    showSeq: 5,
  });
  guard = res.next;
  assert.equal(res.allowPadding, false);
  assert.equal(res.shouldDismissStale, false);

  // Dismiss completes -> suppression clears
  res = stepKeyboardFocusGuard(guard, {
    active: true,
    skipStaleGuard: false,
    keyboardOpen: false,
    showSeq: 5,
  });
  guard = res.next;
  assert.equal(res.allowPadding, false);
  assert.equal(guard.suppressedShowSeq, null);

  // User taps Composer on (tabs)/index -> fresh showSeq = 6 opens cleanly
  res = stepKeyboardFocusGuard(guard, {
    active: true,
    skipStaleGuard: false,
    keyboardOpen: true,
    showSeq: 6,
  });
  guard = res.next;
  assert.equal(res.allowPadding, true);
  assert.equal(res.shouldDismissStale, false);

  // Fresh mount during another screen's dismissing keyboard suppresses old seq, allows new autoFocus seq
  let mountGuard = initialKeyboardFocusGuard({
    active: true,
    skipStaleGuard: false,
    keyboardOpen: true,
    showSeq: 9,
  });
  res = stepKeyboardFocusGuard(mountGuard, {
    active: true,
    skipStaleGuard: false,
    keyboardOpen: true,
    showSeq: 9,
  });
  mountGuard = res.next;
  assert.equal(res.allowPadding, false);
  assert.equal(res.shouldDismissStale, false, "initial mount must not dismiss own autoFocus");

  res = stepKeyboardFocusGuard(mountGuard, {
    active: true,
    skipStaleGuard: false,
    keyboardOpen: true,
    showSeq: 10,
  });
  assert.equal(res.allowPadding, true);

  // Modal skips stale guard
  const modalGuard = initialKeyboardFocusGuard({
    active: true,
    skipStaleGuard: true,
    keyboardOpen: true,
    showSeq: 10,
  });
  res = stepKeyboardFocusGuard(modalGuard, {
    active: true,
    skipStaleGuard: true,
    keyboardOpen: true,
    showSeq: 10,
  });
  assert.equal(res.allowPadding, true);

  // 500-step fuzz: gaining focus while keyboard is already open NEVER yields allowPadding=true on that frame
  const rng = createRng(0x6e0b11e);
  let fuzzGuard = initialKeyboardFocusGuard({ active: false, skipStaleGuard: false, keyboardOpen: false, showSeq: 0 });
  let kbOpen = false;
  let seq = 0;
  for (let i = 0; i < 500; i++) {
    const prevActive = fuzzGuard.prevActive;
    const nextActive = rng() < 0.65;
    if (rng() < 0.35) {
      kbOpen = !kbOpen;
      if (kbOpen) seq += 1;
    }
    const step = stepKeyboardFocusGuard(fuzzGuard, {
      active: nextActive,
      skipStaleGuard: false,
      keyboardOpen: kbOpen,
      showSeq: seq,
    });
    if (!prevActive && nextActive && kbOpen) {
      assert.equal(step.allowPadding, false, `step ${i}: stale keyboard bounced on focus gain`);
    }
    if (!nextActive || !kbOpen) {
      assert.equal(step.allowPadding, false, `step ${i}: blurred/closed must have zero padding`);
    }
    fuzzGuard = step.next;
  }
});

// ---------------------------------------------------------------------------
// 3. Mobile Markdown HTML Tag Preview
// ---------------------------------------------------------------------------

test("Polish-3: normalizeMarkdownHtml converts common HTML tags & entities into clean Markdown", () => {
  // Comments, headings, hr, br, inline formatting
  assert.equal(
    normalizeMarkdownHtml("<!-- hidden --><h1>Title</h1><p>Hello <b>bold</b>, <em>ital</em>, <del>old</del>, <u>under</u>, <kbd>Ctrl+C</kbd><br/>line2</p><hr/>"),
    "# Title\n\nHello **bold**, *ital*, ~~old~~, under, `Ctrl+C`  \nline2\n\n---",
  );

  // Linked image badge (common in GitHub READMEs) & attributes with commas/pipes
  assert.equal(
    normalizeMarkdownHtml('<p align="center" style="font-family: Inter, sans-serif"><a href="https://example.com"><img src="https://example.com/badge.png" alt="CI | Build" /></a></p>'),
    "[![CI | Build](https://example.com/badge.png)](https://example.com)",
  );

  // Details + summary wrapping a fenced code block
  const detailsDoc = [
    "<details open>",
    "<summary><b>展开配置</b></summary>",
    "",
    "```ts",
    "const xs: Array<string> = ['<div>raw</div>'];",
    "```",
    "",
    "</details>",
  ].join("\n");
  assert.equal(
    normalizeMarkdownHtml(detailsDoc),
    "**展开配置**\n\n```ts\nconst xs: Array<string> = ['<div>raw</div>'];\n```",
  );

  // Nested lists & ordered list with start attr
  const listHtml = '<ul><li>Alpha<ul><li>Sub 1</li><li>Sub 2</li></ul></li><li>Beta</li></ul><ol start="3"><li>Three</li><li>Four</li></ol>';
  const listMd = normalizeMarkdownHtml(listHtml);
  assert.ok(listMd.includes("- Alpha\n  - Sub 1\n  - Sub 2\n- Beta"), `got: ${JSON.stringify(listMd)}`);
  assert.ok(listMd.includes("3. Three\n4. Four"), `got: ${JSON.stringify(listMd)}`);

  // Blockquote
  assert.equal(
    normalizeMarkdownHtml("<blockquote>Line 1\nLine 2</blockquote>"),
    "> Line 1\n> Line 2",
  );

  // <pre><code> with HTML entities and backticks inside
  assert.equal(
    normalizeMarkdownHtml('<pre><code class="language-ts">const m: Map&lt;string, number&gt; = new Map();\nconst s = "```";</code></pre>'),
    '````ts\nconst m: Map<string, number> = new Map();\nconst s = "```";\n````',
  );

  // Table with alignments, inline code, <br>, and pipe escaping
  const tableHtml = [
    "<table>",
    '<thead><tr><th align="left">Name</th><th align="center">Type</th><th align="right">Notes</th></tr></thead>',
    "<tbody>",
    "<tr><td><code>foo</code></td><td>A | B</td><td>line1<br>line2</td></tr>",
    "</tbody>",
    "</table>",
  ].join("");
  assert.equal(
    normalizeMarkdownHtml(tableHtml),
    "| Name | Type | Notes |\n| :--- | :---: | ---: |\n| `foo` | A \\| B | line1 line2 |",
  );

  // Entities (named, decimal, hex, &amp; last, invalid surrogate kept safe)
  assert.equal(
    decodeHtmlEntities("A &amp; B &lt; C &gt; D &quot;E&quot; &#39;F&#39; G&nbsp;H &#65; &#x42; &amp;lt; &#xD800;"),
    'A & B < C > D "E" \'F\' G H A B &lt; &#xD800;',
  );

  // Security: strip script/style and block unsafe schemes
  assert.equal(
    normalizeMarkdownHtml('<script>alert(1)</script><style>body{}</style><a href="javascript:alert(1)">Click</a> <img src="javascript:evil()" alt="safe alt" />'),
    "Click safe alt",
  );
});

test("Polish-3: normalizeMarkdownHtml strictly preserves fenced code, inline code, TS/Rust generics, comparisons, autolinks, and runs O(n) on adversarial inputs", async () => {
  const generics = "Use Array<string>, Map<K, V>, Result<T, E>, Promise<void>, Vec<u8>, Option<P>, HashMap<S, T>, Box<I>, Foo<a, b> and a < b && c > d.";
  assert.equal(normalizeMarkdownHtml(generics), generics);

  // Autolinks and <truncated N bytes> preserved
  assert.equal(normalizeMarkdownHtml("Visit <https://example.com> or <mailto:a@b.com>"), "Visit <https://example.com> or <mailto:a@b.com>");
  assert.equal(normalizeMarkdownHtml("<truncated 4096 bytes>"), "<truncated 4096 bytes>");

  // Inline code spans (single and double backticks) preserved verbatim
  const inline = "Literal `<div><b>&amp;</b></div>` and `` `<span>raw</span>` `` plus <b>real</b>.";
  assert.equal(
    normalizeMarkdownHtml(inline),
    "Literal `<div><b>&amp;</b></div>` and `` `<span>raw</span>` `` plus **real**.",
  );

  // Fenced code blocks (backticks and tildes) preserved verbatim
  const fenced = [
    "```html",
    '<div class="raw"><b>&amp;</b></div>',
    "```",
    "",
    "~~~tsx",
    "type Fn = Record<string, Array<number>>;",
    "~~~",
  ].join("\n");
  assert.equal(normalizeMarkdownHtml(fenced), fenced);

  // Stray HTML tag stripper removes orphan wrapper tags while preserving generics
  assert.equal(stripStrayHtmlTags('<div class="wrap">Array<string> & Result<T, E></div>'), "Array<string> & Result<T, E>");

  // Adversarial ReDoS / giant malformed input stress test (< 120ms)
  const evil = '<div data-x="unclosed '.repeat(2000) + "<div>".repeat(400) + "ok" + "</div>".repeat(400);
  const t0 = nowMs();
  const out = normalizeMarkdownHtml(evil);
  const dt = nowMs() - t0;
  assert.ok(out.includes("ok"));
  assert.ok(dt < 120, `adversarial input took ${dt.toFixed(1)}ms (expected <120ms)`);

  // Wiring check in md.tsx and MobileFileViewer.tsx
  const mdSrc = await readMobile("../src/components/md.tsx");
  const viewerSrc = await readMobile("../src/components/MobileFileViewer.tsx");
  assert.ok(/normalizeMarkdownHtml/.test(mdSrc));
  assert.ok(/html_inline\s*:/.test(mdSrc));
  assert.ok(/html_block\s*:/.test(mdSrc));
  assert.ok(/fixCjkEmphasis\(fullText\)/.test(viewerSrc));
});

// ---------------------------------------------------------------------------
// 4. Mobile Terminal Nerd Font & Symbol Glyphs
// ---------------------------------------------------------------------------

test("Polish-4: PocketTermSymbols.ttf asset, license, font loading, and TermRow wiring meet size & contract invariants", async () => {
  const { fs } = await getFsUrl();
  const fontPath = await mobilePath("../assets/fonts/PocketTermSymbols.ttf");
  const licPath = await mobilePath("../assets/fonts/PocketTermSymbols-LICENSE.txt");
  assert.equal(fs.existsSync(fontPath), true, "PocketTermSymbols.ttf must exist");
  assert.equal(fs.existsSync(licPath), true, "PocketTermSymbols-LICENSE.txt must exist");

  const sizeBytes = fs.statSync(fontPath).size;
  assert.ok(sizeBytes > 20_000, `PocketTermSymbols.ttf looks too small (${sizeBytes} bytes)`);
  assert.ok(sizeBytes <= 300 * 1024, `PocketTermSymbols.ttf (${(sizeBytes / 1024).toFixed(1)} KB) exceeded 300 KB target`);

  const tokensSrc = await readMobile("../src/theme/tokens.ts");
  const rootLayoutSrc = await readMobile("../src/app/_layout.tsx");
  const detailSrc = await readMobile("../src/components/detail.tsx");
  assert.ok(/monoSymbols:\s*["']PocketTermSymbols["']/.test(tokensSrc));
  assert.ok(/\[fonts\.monoSymbols\]:\s*require\(["']\.\.\/\.\.\/assets\/fonts\/PocketTermSymbols\.ttf["']\)/.test(rootLayoutSrc));
  assert.ok(/splitTerminalSymbolRuns/.test(detailSrc));
  assert.ok(/fontFamily:\s*part\.symbol\s*\?\s*fonts\.monoSymbols\s*:\s*baseFamily/.test(detailSrc));
  assert.ok(/fontSize:\s*style\.fontSize/.test(detailSrc));
  assert.ok(/lineHeight:\s*style\.lineHeight/.test(detailSrc));
});

test("Polish-4: splitTerminalSymbolRuns enforces VS15 on emoji-prone symbols, routes Nerd Font & Claude glyphs to monoSymbols, and preserves surrogates", () => {
  // Pure ASCII fast path
  assert.deepEqual(splitTerminalSymbolRuns("plain ascii 123"), [{ text: "plain ascii 123", symbol: false }]);
  assert.deepEqual(splitTerminalSymbolRuns(""), []);

  // Claude Code symbols: ⏺ (U+23FA), ✻ (U+273B), ⎿ (U+23BF)
  const claudeLine = "⏺ Read(src/app.ts) ✻ done ⎿ ok";
  const claudeRuns = splitTerminalSymbolRuns(claudeLine);
  assert.equal(claudeRuns[0]?.symbol, true);
  assert.equal(claudeRuns[0]?.text, "⏺\uFE0E");
  assert.ok(claudeRuns.some((r) => r.symbol && r.text === "✻\uFE0E"));
  assert.ok(claudeRuns.some((r) => r.symbol && r.text === "⎿"));

  // Nerd Font PUA + Powerline + Supplementary PUA-A (Material Design Icons)
  const prompt = "\uF07B src \uF126 main \uE0B0 \u{F024B} dir";
  const promptRuns = splitTerminalSymbolRuns(prompt);
  assert.deepEqual(promptRuns, [
    { text: "\uF07B", symbol: true },
    { text: " src ", symbol: false },
    { text: "\uF126", symbol: true },
    { text: " main ", symbol: false },
    { text: "\uE0B0", symbol: true },
    { text: " ", symbol: false },
    { text: "\u{F024B}", symbol: true },
    { text: " dir", symbol: false },
  ]);

  // All key emoji-prone monochrome symbols receive VS15 without doubling and replace VS16
  for (const sym of ["⏺", "●", "○", "◆", "◇", "▪", "▫", "▶", "◀", "▲", "▼", "✔", "✖", "✳", "✴", "❄", "⚠", "⚡", "ℹ", "✨"]) {
    const cp = sym.codePointAt(0)!;
    assert.equal(isEmojiProneMonoSymbol(cp), true, `expected ${sym} to be emoji-prone`);
    const r1 = splitTerminalSymbolRuns(sym).map((r) => r.text).join("");
    const r2 = splitTerminalSymbolRuns(`${sym}\uFE0E`).map((r) => r.text).join("");
    const r3 = splitTerminalSymbolRuns(`${sym}\uFE0F`).map((r) => r.text).join("");
    assert.equal(r1, `${sym}\uFE0E`, `missing VS15 for ${sym}`);
    assert.equal(r2, `${sym}\uFE0E`, `must not double VS15 for ${sym}`);
    assert.equal(r3, `${sym}\uFE0E`, `must replace VS16 with VS15 for ${sym}`);
  }

  // Full-color supplementary emoji stays untouched (no VS15, not split into symbol font)
  assert.deepEqual(splitTerminalSymbolRuns("ship 🚀 now"), [{ text: "ship 🚀 now", symbol: false }]);

  // Required glyph predicates
  for (const cp of [0xf07b, 0xf126, 0xe0b0, 0x23fa, 0x273b, 0x23bf, 0xf024b]) {
    assert.equal(usesTerminalSymbolFont(cp), true, `U+${cp.toString(16)} must route to monoSymbols`);
  }

  // Seeded stress & lossless property test (5,000 lines < 150ms)
  const rng = createRng(0x7e4f007);
  const chunks = [
    "plain ",
    "中文输出 ",
    "\uF07B",
    "\uF126",
    "\uE0B0",
    "\u{F024B}",
    "⏺",
    "✻",
    "⎿",
    "●",
    "✔",
    "✖",
    "⚠",
    "⚡",
    "✨",
    "🚀",
  ];
  const t0 = nowMs();
  for (let i = 0; i < 5000; i++) {
    let line = "";
    for (let k = 0; k < 6; k++) line += chunks[Math.floor(rng() * chunks.length)]!;
    const runs = splitTerminalSymbolRuns(line);
    const joined = runs.map((r) => r.text).join("");
    assert.equal(joined.replaceAll("\uFE0E", ""), line, `lossless check failed on ${JSON.stringify(line)}`);
    // Idempotence on already-processed output
    const second = splitTerminalSymbolRuns(joined).map((r) => r.text).join("");
    assert.equal(second, joined, `idempotence failed on ${JSON.stringify(line)}`);
  }
  const dt = nowMs() - t0;
  assert.ok(dt < 150, `5,000 lines took ${dt.toFixed(1)}ms (expected <150ms)`);
});
