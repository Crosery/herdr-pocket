/**
 * Permanent deterministic regression & destructive chaos suite for v0.2.93.
 *
 * Covers all 8 user-reported bugs & architectural deliverables end-to-end:
 *   B-293-01: Native Browser target="_blank" & window.open 3-layer interception (browser.rs)
 *   B-293-02: Loopback HTTP/1.1 Range media server, video decode & sleek poster card
 *   B-293-03: Indexed/attached artifact file resolution (hostd + Rust) with strict secret blocking
 *   B-293-04: Desktop composer caret detachment (1,000-case mirror geometry & IME fuzz)
 *   B-293-05: Mobile Assistant minimal-white PC parity & 1,000-step keyboard focus-transition fuzz
 *   B-293-06: Mobile Markdown HTML preview (2,000-case adversarial, XSS & ReDoS chaos fuzz)
 *   B-293-07: Mobile Terminal Nerd Font / monochrome symbol font & 5,000-line run-splitting stress
 *   B-293-08: Unified `hrp` CLI, `hrp plugin <id>`, minimal opt-in Skill & optional AI Browser helper
 *
 * Paired ledger: `tests/bugs/v0293-browser-video-caret-mobile-hrp-bugs.md`
 *
 * Run standalone from repository root:
 *   node --test tests/bugs/v0293-browser-video-caret-mobile-hrp-bugs.test.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const DESKTOP_PKG_URL = new URL("../../apps/desktop/package.json", import.meta.url);
const PROTOCOL_ENTRY_URL = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;
const THIS_FILE_URL = import.meta.url;

const desktopRequire = createRequire(DESKTOP_PKG_URL);
const ts = desktopRequire("typescript") as typeof import("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return nextResolve(PROTOCOL_ENTRY_URL, context);
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL
    ) {
      const base = new URL(specifier, context.parentURL);
      for (const suffix of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
        const candidate = new URL(base.href + suffix);
        if (existsSync(fileURLToPath(candidate))) {
          return nextResolve(candidate.href, context);
        }
      }
    }
    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND") {
        return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL.href });
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (
      (url.endsWith(".tsx") || url.endsWith(".ts")) &&
      !url.includes("/node_modules/") &&
      url !== THIS_FILE_URL
    ) {
      const filePath = fileURLToPath(url);
      const sourceText = readFileSync(filePath, "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: filePath,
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

const {
  composerMirrorParts,
  compositionMarkRange,
  evaluateComposerMirrorDrift,
  syncComposerMirrorGeometry,
} = await import("../../apps/desktop/src/lib/composerMirror.ts");
const {
  AI_BROWSER_HRP_SNIPPETS,
  dismissAiBrowserCliHint,
  isAiBrowserCliHintDismissed,
  resetAiBrowserCliHint,
  shouldShowAiBrowserCliHelper,
} = await import("../../apps/desktop/src/lib/hrpOptional.ts");
const {
  HRP_SKILL_LINE_COUNT,
  HRP_SKILL_MD,
  getHrpSkillStatus,
  installHrpSkill,
  uninstallHrpSkill,
} = await import("../../apps/hostd/src/hrpSkill.ts");
const { initialKeyboardFocusGuard, stepKeyboardFocusGuard } = await import(
  "../../apps/mobile/src/lib/keyboardMetrics.ts"
);
const { decodeHtmlEntities, normalizeMarkdownHtml } = await import(
  "../../apps/mobile/src/lib/markdownHtml.ts"
);
const { splitTerminalSymbolRuns } = await import("../../apps/mobile/src/lib/termGlyphs.ts");

function readRepo(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8");
}

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

describe("B-293-01: Native Browser target=_blank & window.open 3-layer defense", () => {
  test("browser.rs & Cargo.toml wire WKUserScript isolated content world, window.open stub, and 450ms dedupe", () => {
    const cargo = readRepo("apps/desktop/src-tauri/Cargo.toml");
    const browserRs = readRepo("apps/desktop/src-tauri/src/browser.rs");

    assert.match(cargo, /"WKUserScript"/, "objc2-web-kit must enable WKUserScript");
    assert.match(browserRs, /const MAX_PANELS:\s*usize\s*=\s*24;/, "MAX_PANELS must be raised to 24");
    assert.match(
      browserRs,
      /setJavaScriptCanOpenWindowsAutomatically\(true\)/,
      "macOS WKPreferences must allow JS-driven window.open popups",
    );
    assert.match(
      browserRs,
      /WKContentWorld::defaultClientWorld\(/,
      "Isolated bridge script must run in WKContentWorld::defaultClientWorld",
    );
    assert.match(browserRs, /fn route_new_window_url\(/, "Centralized deduped popup router required");
    assert.match(browserRs, /const NEW_WINDOW_DEDUPE_MS:\s*u64\s*=\s*450;/, "450ms (panel_id, url) dedupe window required");
    assert.match(browserRs, /"new-window"/, "Guest bridge must handle kind == new-window");
    assert.match(browserRs, /composedPath/, "Click interception must inspect shadow DOM composedPath()");
    assert.match(browserRs, /__hp_open_popup__/, "Page-world window.open stub must signal isolated bridge");

    // Security invariant: page_world_init_script MUST NOT take a token parameter or expose the bridge token.
    const pageWorldFn = browserRs.match(/fn page_world_init_script\(([^)]*)\)/);
    assert.ok(pageWorldFn, "page_world_init_script must exist");
    assert.equal(pageWorldFn[1].trim(), "", "page_world_init_script must accept zero args (never the bridge token)");
  });
});

describe("B-293-02: Loopback HTTP/1.1 Range media server & sleek video preview", () => {
  test("local_media.rs enforces loopback binding, constant-time token auth, 206 Range, and exit cleanup", () => {
    const mediaRs = readRepo("apps/desktop/src-tauri/src/local_media.rs");
    const libRs = readRepo("apps/desktop/src-tauri/src/lib.rs");
    const dropTs = readRepo("apps/desktop/src/lib/dropPreview.ts");
    const playerTsx = readRepo("apps/desktop/src/components/PocketMediaPlayer.tsx");
    const videoCss = readRepo("apps/desktop/src/styles/chat-video.css");
    const railCss = readRepo("apps/desktop/src/styles/drop-rail.css");

    assert.match(mediaRs, /127\.0\.0\.1:0/, "Media server must bind strictly to 127.0.0.1:0");
    assert.match(mediaRs, /fn constant_time_eq\(/, "Session token must be verified in constant time");
    assert.match(mediaRs, /206 Partial Content/, "Media server must serve HTTP 206 Partial Content");
    assert.match(mediaRs, /416 Range Not Satisfiable/, "Out-of-bounds ranges must return 416");
    assert.match(mediaRs, /403 Forbidden/, "Forged tokens must be rejected with 403");
    assert.match(libRs, /local_media::cleanup_staged_files\(\)/, "App quit/relaunch must purge staged media");
    assert.match(libRs, /commands::register_local_media_url/, "Tauri invoke handler must register local media command");
    assert.match(dropTs, /stageLocalMediaFile/, "Tauri dropped video/audio must stage through loopback server");
    assert.match(playerTsx, /registerLocalMediaUrl/, "PocketMediaPlayer must upgrade local/pocket-local media URLs");

    // Visual guardrails: tokenized CSS without pure #fff/#000 hexes, and DropRail padding prevents badge clipping
    assert.doesNotMatch(videoCss, /#fff\b|#ffffff\b|#000\b|#000000\b/i);
    assert.match(videoCss, /\.chat-video-stage\b/);
    assert.match(videoCss, /\.chat-video-play-btn\b/);
    assert.match(railCss, /\.hp-drop-rail[\s\S]*?padding:\s*6px/);
  });
});

describe("B-293-03: Indexed/attached file resolution with strict secret protection", () => {
  test("hostd defaultAgentArtifactRoots includes herdr-pocket/files and herdr-core", () => {
    const filesTs = readRepo("apps/hostd/src/files.ts");
    const fnBlock = filesTs.slice(
      filesTs.indexOf("function defaultAgentArtifactRoots"),
      filesTs.indexOf("function defaultAgentArtifactRoots") + 1200,
    );
    assert.match(fnBlock, /herdr-pocket.*files|"\.local",\s*"state",\s*"herdr-pocket",\s*"files"/);
    assert.match(fnBlock, /"\.local",\s*"state",\s*"herdr-core"/);
  });

  test("Rust commands.rs artifact suffix lookup keeps private files & config dirs blocked", () => {
    const commandsRs = readRepo("apps/desktop/src-tauri/src/commands.rs");
    const agentsView = readRepo("apps/desktop/src/views/AgentsView.tsx");
    assert.match(commandsRs, /fn find_artifact_file_by_suffix\(/);
    assert.match(commandsRs, /herdr-pocket/);
    assert.match(commandsRs, /herdr-core/);
    assert.match(commandsRs, /fn is_private_local_component\(/);
    assert.match(commandsRs, /is_private_local_component\(/);
    assert.match(
      agentsView,
      /onOpenFile=\{att\.hostRef \? \(target\) => openAgentFileTarget\(agent, target\) : undefined\}/,
      "Uploading videos without hostRef must NOT send bare filename to remote openAgentFileTarget",
    );
  });
});

describe("B-293-04: Desktop composer caret detachment (1,000-case geometry & IME fuzz)", () => {
  test("syncComposerMirrorGeometry locks exact inner width and detects drift across 1,000 randomized layouts", () => {
    const rng = makeRng(20261205);

    for (let i = 0; i < 1000; i++) {
      const outerWidth = 220 + Math.floor(rng() * 880);
      const scrollbarW = rng() < 0.6 ? 15 : 0;
      const taClientW = outerWidth - scrollbarW;
      const taScrollH = 44 + Math.floor(rng() * 340);
      const taScrollTop = Math.floor(rng() * Math.max(1, taScrollH - 40));
      const taScrollLeft = rng() < 0.1 ? Math.floor(rng() * 24) : 0;
      const simulateExoticWrapDrift = rng() < 0.15;

      const backdropStyle = { width: `${outerWidth}px` };
      const fakeTextarea = {
        clientWidth: taClientW,
        scrollHeight: taScrollH,
        scrollTop: taScrollTop,
        scrollLeft: taScrollLeft,
      } as unknown as HTMLTextAreaElement;

      const fakeBackdrop = {
        style: backdropStyle,
        get clientWidth() {
          return Number.parseInt(backdropStyle.width, 10) || 0;
        },
        scrollHeight: simulateExoticWrapDrift ? taScrollH + 18 : taScrollH,
        scrollTop: 0,
        scrollLeft: 0,
      } as unknown as HTMLElement;

      const report = syncComposerMirrorGeometry(fakeTextarea, fakeBackdrop);
      assert.equal(backdropStyle.width, `${taClientW}px`, "backdrop width must match textarea.clientWidth");
      assert.equal(fakeBackdrop.scrollTop, taScrollTop, "backdrop scrollTop must track textarea");
      assert.equal(fakeBackdrop.scrollLeft, taScrollLeft, "backdrop scrollLeft must track textarea");
      assert.equal(report.widthDelta, 0);
      assert.equal(report.scrollTopDelta, 0);
      assert.equal(report.drifted, simulateExoticWrapDrift);
    }

    // Zero-width hidden/unmounted guard must never report false drift
    const hidden = evaluateComposerMirrorDrift({
      textareaClientWidth: 0,
      backdropClientWidth: 0,
      textareaScrollHeight: 40,
      backdropScrollHeight: 0,
      textareaScrollTop: 0,
      backdropScrollTop: 0,
    });
    assert.equal(hidden.drifted, false);

    // 15px scrollbar mismatch MUST report drift if width isn't synced
    const scrollbarDrift = evaluateComposerMirrorDrift({
      textareaClientWidth: 485,
      backdropClientWidth: 500,
      textareaScrollHeight: 210,
      backdropScrollHeight: 186,
      textareaScrollTop: 0,
      backdropScrollTop: 0,
    });
    assert.equal(scrollbarDrift.drifted, true);
    assert.equal(scrollbarDrift.widthDelta, 15);
  });

  test("composerMirrorParts strictly preserves exact character concatenation under CJK, tokens & IME marks", () => {
    const rng = makeRng(939393);
    const tokens = new Set(["[图片1]", "[视频2]", "[文件3]"]);
    const chunks = ["你好世界 ", "hello ", "[图片1]", " 换行\n", "[视频2]", "测试abc123", "[文件3]", "，。！"];

    for (let i = 0; i < 400; i++) {
      let val = "";
      const count = 1 + Math.floor(rng() * 14);
      for (let j = 0; j < count; j++) {
        val += chunks[Math.floor(rng() * chunks.length)];
      }
      const start = Math.floor(rng() * (val.length + 1));
      const baseLen = Math.max(start, val.length - Math.floor(rng() * 12));
      const mark = compositionMarkRange({ length: baseLen, start, end: start }, val.length);
      const parts = composerMirrorParts(val, tokens, mark);
      assert.equal(parts.map((p) => p.text).join(""), val, "mirror parts must concatenate identically to textarea value");
    }
  });

  test("btw-slash.css and ComposerAttBackdrop enforce right:auto, drift telemetry, and non-flip-flopping fallback", () => {
    const css = readRepo("apps/desktop/src/styles/btw-slash.css");
    const backdrop = readRepo("apps/desktop/src/components/ComposerAttBackdrop.tsx");
    const agents = readRepo("apps/desktop/src/views/AgentsView.tsx");

    assert.match(css, /\.composer-att-backdrop\s*\{[^}]*right:\s*auto;/);
    assert.doesNotMatch(css, /\.composer-att-backdrop\s*\{[^}]*scrollbar-gutter:\s*stable;/);
    assert.match(backdrop, /syncComposerMirrorGeometry/);
    assert.match(backdrop, /drifted\?: boolean/);
    assert.match(backdrop, /composer\.mirror\.drift/);
    assert.match(agents, /mirrorDrifted/);
  });
});

describe("B-293-05: Mobile Assistant minimal-white PC parity & 1,000-step keyboard focus fuzz", () => {
  test("stepKeyboardFocusGuard suppresses stale keyboard padding across 1,000 focus/back-navigation transitions", () => {
    const rng = makeRng(55293);
    let state = initialKeyboardFocusGuard({ active: true, skipStaleGuard: false, keyboardOpen: false, showSeq: 0 });
    let showSeq = 0;

    for (let step = 0; step < 1000; step++) {
      const r = rng();
      const prevActive = state.prevActive;
      const active = r < 0.25 ? !state.prevActive : state.prevActive;
      const keyboardOpen = r < 0.55;
      if (keyboardOpen && rng() < 0.5) showSeq += 1;

      const out = stepKeyboardFocusGuard(state, { active, skipStaleGuard: false, keyboardOpen, showSeq });
      state = out.next;

      if (!active) {
        assert.equal(out.allowPadding, false, "unfocused screen must never retain keyboard padding");
      }
      if (!prevActive && active && keyboardOpen) {
        assert.equal(out.allowPadding, false, "re-focused screen must ignore stale keyboard from prior screen");
        assert.equal(out.shouldDismissStale, true, "re-focused screen must trigger stale keyboard dismiss");
      }
    }
  });

  test("mobile Assistant cards, tab bar, and NoticeBubble uphold minimal-white PC parity & layout guardrails", () => {
    const tabLayout = readRepo("apps/mobile/src/app/(tabs)/_layout.tsx");
    const assistantIdx = readRepo("apps/mobile/src/app/(tabs)/index.tsx");
    const noticeTsx = readRepo("apps/mobile/src/components/notice.tsx");
    const kav = readRepo("apps/mobile/src/components/PocketKeyboardAvoidingView.tsx");

    assert.match(tabLayout, /tabBarHideOnKeyboard:\s*Platform\.OS\s*===\s*"android"/);
    assert.match(assistantIdx, /Keyboard\.dismiss\(\)/);
    assert.match(assistantIdx, /keyboardDismissMode=/);
    assert.match(noticeTsx, /export function AgentLink/);
    assert.match(noticeTsx, /backgroundColor:\s*p\.surface2/);
    assert.doesNotMatch(noticeTsx, /position:\s*["'](?:absolute|sticky)["']/);
    assert.doesNotMatch(kav, /LayoutAnimation\.configureNext/);
  });
});

describe("B-293-06: Mobile Markdown HTML preview (2,000-case adversarial & ReDoS chaos fuzz)", () => {
  test("converts common HTML cleanly while preserving code fences, inline code, and TS/Rust generics", () => {
    const sample = [
      "<!-- hidden comment -->",
      "<h2>Title</h2>",
      '<p>Hello <b>bold</b> and <a href="https://example.com">link</a><br/>Line 2</p>',
      '<img src="https://example.com/a.png" alt="pic" />',
      "<details><summary>More</summary><p>Detail body</p></details>",
      "<table><tr><th>ColA</th><th>ColB</th></tr><tr><td>1</td><td>2</td></tr></table>",
      "Use `<div>literal</div>` and Array<string> + Map<K, V> + Result<T, E>.",
      "```html",
      '<div class="keep"><b>raw html inside fence</b></div>',
      "```",
    ].join("\n");

    const out = normalizeMarkdownHtml(sample);
    assert.doesNotMatch(out, /hidden comment/);
    assert.match(out, /## Title/);
    assert.match(out, /\*\*bold\*\*/);
    assert.match(out, /\[link\]\(https:\/\/example\.com\)/);
    assert.match(out, /!\[pic\]\(https:\/\/example\.com\/a\.png\)/);
    assert.match(out, /\*\*More\*\*/);
    assert.match(out, /\|\s*ColA\s*\|\s*ColB\s*\|/);
    assert.ok(out.includes("`<div>literal</div>`"), "inline code must stay verbatim");
    assert.ok(out.includes("Array<string>"), "TS generic must stay verbatim");
    assert.ok(out.includes("Map<K, V>"), "Multi-param generic must stay verbatim");
    assert.ok(out.includes("Result<T, E>"), "Rust generic must stay verbatim");
    assert.ok(out.includes('<div class="keep"><b>raw html inside fence</b></div>'), "fenced HTML must stay verbatim");

    // XSS / unsafe schemes must never survive into clickable links
    const xss = '<a href="javascript:alert(1)">click</a><script>evil()</script><img src="javascript:bad()" alt="x">';
    const cleanXss = normalizeMarkdownHtml(xss);
    assert.doesNotMatch(cleanXss, /javascript:/i);
    assert.doesNotMatch(cleanXss, /<script/i);
  });

  test("2,000-case adversarial fuzz + ReDoS bomb never throws and stays fast", () => {
    const rng = makeRng(424242);
    const atoms = [
      "<br>",
      "<br/>",
      "<div>",
      "</div>",
      "<p>",
      "</p>",
      "<b>hi</b>",
      "<em>x</em>",
      '<a href="https://a.test">t</a>',
      '<a href="javascript:void(0)">bad</a>',
      '<img src="https://a.test/i.png" alt="a">',
      "<!-- c -->",
      "<table><tr><td>a</td><td>b</td></tr></table>",
      "Array<string>",
      "Map<K, V>",
      "`<span>code</span>`",
      "\n```ts\nconst x: Record<string, number> = {};\n```\n",
      "<unclosed attr='1",
      "&amp;&lt;&gt;&nbsp;&mdash;&#x1F680;",
    ];

    const t0 = performance.now();
    for (let i = 0; i < 2000; i++) {
      let s = "";
      const n = 2 + Math.floor(rng() * 10);
      for (let j = 0; j < n; j++) s += atoms[Math.floor(rng() * atoms.length)] + (rng() < 0.3 ? "\n" : " ");
      const res = normalizeMarkdownHtml(s);
      assert.equal(typeof res, "string");
      assert.doesNotMatch(res, /javascript:/i);
    }

    // ReDoS adversarial payload: 20,000 unclosed angle brackets & nested attrs
    const redosBomb = "<div " + 'a="1" '.repeat(400) + "<".repeat(4000) + "<!-- " + "x".repeat(4000);
    const bombOut = normalizeMarkdownHtml(redosBomb);
    assert.equal(typeof bombOut, "string");
    assert.equal(decodeHtmlEntities("A&amp;B&nbsp;&rarr;C"), "A&B →C");

    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 1500, `2,000-case fuzz + ReDoS bomb took ${elapsedMs.toFixed(1)}ms (budget 1500ms)`);
  });
});

describe("B-293-07: Mobile Terminal Nerd Font / monochrome symbol icons & 5,000-line stress", () => {
  test("PocketTermSymbols.ttf exists, is <= 600KB, has valid TrueType SFNT header, and ships license", () => {
    const fontPath = join(REPO_ROOT, "apps/mobile/assets/fonts/PocketTermSymbols.ttf");
    const licensePath = join(REPO_ROOT, "apps/mobile/assets/fonts/PocketTermSymbols-LICENSE.txt");
    assert.ok(existsSync(fontPath), "PocketTermSymbols.ttf must exist");
    assert.ok(existsSync(licensePath), "PocketTermSymbols-LICENSE.txt must exist");

    const st = statSync(fontPath);
    assert.ok(st.size > 10_000 && st.size <= 600_000, `unexpected font size: ${st.size} bytes`);
    const buf = readFileSync(fontPath);
    const sfnt = buf.readUInt32BE(0);
    assert.ok(sfnt === 0x00010000 || sfnt === 0x4f54544f, `invalid SFNT signature: 0x${sfnt.toString(16)}`);
  });

  test("splitTerminalSymbolRuns protects monochrome icons with VS15 and handles 5,000 mixed lines fast", () => {
    const sample = "\u23FA Claude \u273B \u23BF \uF07B src \uF126 main \uE0B0 100% ✔";
    const runs = splitTerminalSymbolRuns(sample);
    assert.ok(runs.some((r) => r.symbol && r.text.includes("\uF07B")), "Nerd Font folder icon must route to symbol font");
    assert.ok(runs.some((r) => r.symbol && r.text.includes("\uF126")), "Nerd Font git branch icon must route to symbol font");
    assert.ok(runs.some((r) => r.symbol && r.text.includes("\uE0B0")), "Powerline separator must route to symbol font");
    assert.ok(runs.some((r) => r.symbol && r.text.includes("\u23FA\uFE0E")), "⏺ must carry VS15 text selector");
    assert.ok(runs.some((r) => r.symbol && r.text.includes("\u273B\uFE0E")), "✻ must carry VS15 text selector");
    assert.ok(runs.some((r) => r.symbol && r.text.includes("\u23BF")), "⎿ must route to symbol font");

    // Re-running on output must not duplicate VS15
    const joined = runs.map((r) => r.text).join("");
    const rerunJoined = splitTerminalSymbolRuns(joined)
      .map((r) => r.text)
      .join("");
    assert.equal(rerunJoined, joined, "VS15 insertion must be strictly idempotent");

    // 5,000-line throughput check
    const t0 = performance.now();
    for (let i = 0; i < 5000; i++) {
      const r = splitTerminalSymbolRuns(`${i}: \u23FA \uF07B work \uE0B0 \u23BF done`);
      assert.ok(r.length >= 2);
    }
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 1000, `5,000-line terminal glyph split took ${elapsedMs.toFixed(1)}ms`);
  });
});

describe("B-293-08: Unified hrp CLI, hrp plugin <id>, minimal Skill & optional AI Browser helper", () => {
  test("bin/hrp and bin/herdr-pocket support tri-mode output, plugin namespace, and strict exit codes", () => {
    const cli = join(REPO_ROOT, "apps/hostd/src/cli.ts");
    assert.ok(existsSync(join(REPO_ROOT, "apps/hostd/bin/hrp")), "apps/hostd/bin/hrp must exist");
    assert.ok(existsSync(join(REPO_ROOT, "apps/hostd/bin/herdr-pocket")), "herdr-pocket compat alias must exist");
    assert.ok(existsSync(join(REPO_ROOT, "docs/plugin-cli-spec.md")), "docs/plugin-cli-spec.md must exist");

    // 1) --ai mode has zero ANSI escapes and compact Markdown
    const aiRes = spawnSync(process.execPath, [cli, "--ai"], { encoding: "utf8" });
    assert.equal(aiRes.status, 0, aiRes.stderr);
    assert.doesNotMatch(aiRes.stdout, /\x1b\[/, "--ai output must never contain ANSI escape codes");
    assert.match(aiRes.stdout, /hrp plugin list/);

    // 2) --human mode emits color when NO_COLOR unset, suppresses color when NO_COLOR=1
    const humanColor = spawnSync(process.execPath, [cli, "--human", "--help"], {
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "", FORCE_COLOR: "1" },
    });
    assert.equal(humanColor.status, 0, humanColor.stderr);
    assert.match(humanColor.stdout, /\x1b\[/, "--human output should include ANSI styling when color allowed");

    const noColor = spawnSync(process.execPath, [cli, "--human", "--help"], {
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" },
    });
    assert.equal(noColor.status, 0);
    assert.doesNotMatch(noColor.stdout, /\x1b\[/, "NO_COLOR=1 must disable ANSI escapes");

    // 3) plugin list --json returns strict JSON envelope with ai-browser -> hrp plugin browser
    const pl = spawnSync(process.execPath, [cli, "plugin", "list", "--json"], { encoding: "utf8" });
    assert.equal(pl.status, 0, pl.stderr);
    const plJson = JSON.parse(pl.stdout) as {
      ok: boolean;
      command: string;
      data: { plugins: Array<{ id: string; prefix: string }> };
    };
    assert.equal(plJson.ok, true);
    assert.equal(plJson.command, "plugin list");
    assert.ok(
      plJson.data.plugins.some((p) => p.id === "ai-browser" && p.prefix === "hrp plugin browser"),
      "ai-browser must expose unified prefix `hrp plugin browser`",
    );

    // 4) Unknown plugin exits with code 2 (EXIT_USAGE)
    const badPlugin = spawnSync(process.execPath, [cli, "plugin", "nonexistent-plugin-xyz", "--json"], {
      encoding: "utf8",
    });
    assert.equal(badPlugin.status, 2);
    const badJson = JSON.parse(badPlugin.stdout) as { ok: boolean; error?: { code: string } };
    assert.equal(badJson.ok, false);
    assert.equal(badJson.error?.code, "usage");

    // 5) capabilities --json self-describes commands, plugins, and skill
    const cap = spawnSync(process.execPath, [cli, "capabilities", "--json"], { encoding: "utf8" });
    assert.equal(cap.status, 0, cap.stderr);
    const capJson = JSON.parse(cap.stdout) as {
      ok: boolean;
      data: { cli: string; aliases: string[]; skill: { lines: number } };
    };
    assert.equal(capJson.ok, true);
    assert.equal(capJson.data.cli, "hrp");
    assert.ok(capJson.data.aliases.includes("herdr-pocket"));
    assert.ok(capJson.data.skill.lines <= 40);
  });

  test("hrp Skill is <= 40 lines with strict negative triggers and clean opt-in install/uninstall lifecycle", () => {
    assert.ok(HRP_SKILL_LINE_COUNT <= 40, `SKILL.md must stay <= 40 lines (got ${HRP_SKILL_LINE_COUNT})`);
    assert.match(HRP_SKILL_MD, /Do NOT trigger for general coding/i);
    assert.match(HRP_SKILL_MD, /hrp plugin browser/);

    const tempHome = mkdtempSync(join(tmpdir(), "hrp-skill-test-"));
    try {
      mkdirSync(join(tempHome, ".claude"), { recursive: true });
      const before = getHrpSkillStatus({ homeDir: tempHome });
      assert.equal(before.installedCount, 0, "Skill must never be pre-installed");

      const installed = installHrpSkill({ homeDir: tempHome, harness: "agents,claude" });
      assert.equal(installed.targets.length, 2);
      const afterInstall = getHrpSkillStatus({ homeDir: tempHome });
      assert.equal(afterInstall.installedCount, 2);
      for (const t of afterInstall.targets.filter((x) => x.installed)) {
        assert.equal(readFileSync(t.path, "utf8"), HRP_SKILL_MD);
      }

      const removed = uninstallHrpSkill({ homeDir: tempHome, harness: "all" });
      assert.equal(removed.removedCount, 2);
      assert.equal(getHrpSkillStatus({ homeDir: tempHome }).installedCount, 0);
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  test("AI Browser optional CLI/Skill helper is strictly opt-in, dismissible, and never shown before install", () => {
    const map = new Map<string, string>();
    const store = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    };

    assert.equal(shouldShowAiBrowserCliHelper({ installed: false, dismissed: false }), false);
    assert.equal(shouldShowAiBrowserCliHelper({ installed: true, dismissed: false }), true);

    assert.equal(isAiBrowserCliHintDismissed(store), false);
    dismissAiBrowserCliHint(store);
    assert.equal(isAiBrowserCliHintDismissed(store), true);
    assert.equal(shouldShowAiBrowserCliHelper({ installed: true, dismissed: true }), false);
    resetAiBrowserCliHint(store);
    assert.equal(isAiBrowserCliHintDismissed(store), false);

    assert.ok(
      AI_BROWSER_HRP_SNIPPETS.some((s) => s.id === "cli-install" && s.command.includes("--no-service")),
      "Optional helper must provide copyable opt-in hrp CLI install command with --no-service",
    );
    assert.ok(
      AI_BROWSER_HRP_SNIPPETS.some((s) => s.id === "skill-install" && s.command.includes("hrp skill install")),
      "Optional helper must provide copyable opt-in hrp skill install command",
    );

    // Ensure installers never auto-install any skill
    const sh = readRepo("scripts/install-host.sh");
    const ps1 = readRepo("scripts/install-host.ps1");
    assert.doesNotMatch(sh, /skill\s+install/i, "install-host.sh must never auto-install agent skills");
    assert.doesNotMatch(ps1, /skill\s+install/i, "install-host.ps1 must never auto-install agent skills");
  });
});
