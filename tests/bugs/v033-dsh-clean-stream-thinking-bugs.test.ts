/**
 * Executable regression & adversarial chaos suite for Workstream A:
 * DeepSeek Harness–inspired clean ChatUI streaming & thinking display (`B-DSH-01`..`B-DSH-05`).
 *
 * Paired bug ledger:
 *   `tests/bugs/v033-dsh-clean-stream-thinking-bugs.md`
 *
 * Run:
 *   node --test tests/bugs/v033-dsh-clean-stream-thinking-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ConvEvent } from "@herdr-pocket/protocol";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TEST_DIR, "../..");
const PROTO_URL = pathToFileURL(path.resolve(ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(ROOT, "packages/update/src/index.ts")).href;

function resolveDesktopPackageJson(): string {
  const localPkg = path.resolve(ROOT, "apps/desktop/package.json");
  if (existsSync(path.resolve(ROOT, "apps/desktop/node_modules"))) {
    return localPkg;
  }
  try {
    const dotGitPath = path.resolve(ROOT, ".git");
    if (existsSync(dotGitPath) && statSync(dotGitPath).isFile()) {
      const text = readFileSync(dotGitPath, "utf8");
      const m = /^gitdir:\s*(.+)$/m.exec(text);
      if (m?.[1]) {
        const gitDir = path.resolve(ROOT, m[1].trim());
        const commonDirFile = path.join(gitDir, "commondir");
        const mainRepoRoot = existsSync(commonDirFile)
          ? path.resolve(gitDir, readFileSync(commonDirFile, "utf8").trim(), "..")
          : path.resolve(gitDir, "..", "..", "..");
        const mainPkg = path.resolve(mainRepoRoot, "apps/desktop/package.json");
        if (existsSync(path.resolve(mainRepoRoot, "apps/desktop/node_modules"))) {
          return mainPkg;
        }
      }
    }
  } catch {
    // Fall back to local package.json.
  }
  return localPkg;
}

const DESKTOP_PKG_PATH = resolveDesktopPackageJson();
const DESKTOP_PKG_URL = pathToFileURL(DESKTOP_PKG_PATH).href;
const desktopRequire = createRequire(DESKTOP_PKG_PATH);
const ts = desktopRequire("typescript") as typeof import("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTO_URL, shortCircuit: true };
    }
    if (specifier === "@herdr-pocket/update") {
      return { url: UPDATE_URL, shortCircuit: true };
    }
    if (specifier.startsWith("@xterm/")) {
      return { url: "herdr-dsh-stub:xterm", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/core") {
      return { url: "herdr-dsh-stub:tauri-core", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/event") {
      return { url: "herdr-dsh-stub:tauri-event", shortCircuit: true };
    }
    if (specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-dsh-stub:tauri-noop", shortCircuit: true };
    }
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)$/i.test(specifier)) {
      return { url: "herdr-dsh-stub:asset", shortCircuit: true };
    }

    const parentIsRepo =
      typeof context.parentURL === "string" &&
      context.parentURL.startsWith("file://") &&
      !context.parentURL.includes("/node_modules/");

    if (
      parentIsRepo &&
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+(?:\?.*)?$/i.test(specifier)
    ) {
      const [baseSpec, queryPart] = specifier.split("?");
      const suffix = queryPart ? `?${queryPart}` : "";
      const baseUrl = new URL(baseSpec!, context.parentURL);
      const baseFs = fileURLToPath(baseUrl);
      for (const candidate of [
        `${baseFs}.ts`,
        `${baseFs}.tsx`,
        path.join(baseFs, "index.ts"),
        path.join(baseFs, "index.tsx"),
      ]) {
        if (existsSync(candidate)) {
          return { url: `${pathToFileURL(candidate).href}${suffix}`, shortCircuit: true };
        }
      }
    }

    if (
      parentIsRepo &&
      !specifier.startsWith("node:") &&
      !specifier.startsWith("./") &&
      !specifier.startsWith("../") &&
      !specifier.startsWith("/") &&
      !specifier.startsWith("file:") &&
      !specifier.startsWith("herdr-dsh-stub:")
    ) {
      try {
        return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL });
      } catch {
        // Fall through.
      }
    }

    return nextResolve(specifier, context);
  },

  load(url, context, nextLoad) {
    if (url === "herdr-dsh-stub:asset") {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (url === "herdr-dsh-stub:xterm") {
      return { format: "module", shortCircuit: true, source: "export class Terminal {} export default {};" };
    }
    if (url === "herdr-dsh-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function invoke() { return null; } export function convertFileSrc(p) { return p; }",
      };
    }
    if (url === "herdr-dsh-stub:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function listen() { return () => {}; } export async function emit() {}",
      };
    }
    if (url === "herdr-dsh-stub:tauri-noop") {
      return { format: "module", shortCircuit: true, source: "export default {};" };
    }
    if (url.endsWith(".tsx")) {
      const fsPath = fileURLToPath(url);
      const sourceText = readFileSync(fsPath, "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fsPath,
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

const React = desktopRequire("react") as typeof import("react");
const ReactDOMServer = desktopRequire("react-dom/server") as typeof import("react-dom/server");

const desktopStream = (await import("../../apps/desktop/src/lib/smoothStream.ts")) as typeof import("../../apps/desktop/src/lib/smoothStream.ts") & {
  normalizeReasoningText?: (text: string) => string;
};
const mobileStream = (await import("../../apps/mobile/src/lib/smoothStream.ts")) as typeof import("../../apps/mobile/src/lib/smoothStream.ts") & {
  normalizeReasoningText?: (text: string) => string;
};
const desktopFold = await import("../../apps/desktop/src/lib/chatFold.ts");
const mobileFold = await import("../../apps/mobile/src/lib/chatFold.ts");
const desktopTimeline = await import("../../apps/desktop/src/components/ChatTimeline.tsx");

function readRepo(relPath: string): string {
  return readFileSync(path.resolve(ROOT, relPath), "utf8");
}

describe("Workstream A: DeepSeek Harness–Inspired Clean Streaming & Thinking (B-DSH-01..B-DSH-05)", () => {
  test("B-DSH-01: normalizeReasoningText & extractThinkingPreview split Codex **** headers, strip <signature>, preserve code/prose, and keep plain multiline parity on Desktop & Mobile", () => {
    for (const [label, mod] of [
      ["desktop", desktopStream],
      ["mobile", mobileStream],
    ] as const) {
      assert.equal(typeof mod.normalizeReasoningText, "function", `${label}: normalizeReasoningText must be exported`);
      const normalize = mod.normalizeReasoningText!;
      const preview = mod.extractThinkingPreview;

      // 1. Concatenated Codex summary headers split into clean paragraphs
      const codex = "**Refining poster composition****Planning poster artwork****Checking palette contrast**";
      assert.equal(
        normalize(codex),
        "**Refining poster composition**\n\n**Planning poster artwork**\n\n**Checking palette contrast**",
        `${label}: concatenated Codex **** headers must split cleanly`,
      );

      // Single-char & CJK adjacent headings
      assert.equal(normalize("**A****B****C**"), "**A**\n\n**B**\n\n**C**", `${label}: 1-char adjacent headings`);
      assert.equal(
        normalize("**分析架构****重构流式组件**"),
        "**分析架构**\n\n**重构流式组件**",
        `${label}: CJK adjacent headings`,
      );

      // 2. Leading <signature>...</signature> blocks stripped cleanly
      assert.equal(
        normalize("<signature>abc123\nxyz</signature>\n\n**Comparing machine card layouts****Planning capped group previews**"),
        "**Comparing machine card layouts**\n\n**Planning capped group previews**",
        `${label}: leaked leading <signature> must be stripped`,
      );
      assert.equal(
        normalize("  <SIGNATURE>s1</SIGNATURE>\n<signature>s2</signature>\nPlain thought"),
        "Plain thought",
        `${label}: multiple case-insensitive <signature> blocks must be stripped`,
      );
      assert.equal(normalize("<signature>only-sig</signature>"), "", `${label}: signature-only becomes empty`);

      // 3. Code fences, inline code, horizontal rules, spaced stars, and malformed asterisks stay intact
      const safeDoc = [
        "Normal **bold A** and **bold B** prose with *italic* and ***both***.",
        "",
        "****",
        "",
        "Spaced a **** b and five ***** stars and **unclosed",
        "",
        "Inline code `foo****bar` stays untouched while **Split1****Split2** splits.",
        "",
        "```ts",
        'const pattern = "**KeepA****KeepB**";',
        "```",
        "",
        "~~~md",
        "**InsideTilde****Unchanged**",
        "~~~",
      ].join("\n");
      const outDoc = normalize(safeDoc);
      assert.ok(outDoc.includes("Normal **bold A** and **bold B** prose with *italic* and ***both***."), `${label}: normal prose intact`);
      assert.ok(outDoc.includes("\n****\n"), `${label}: horizontal rule intact`);
      assert.ok(outDoc.includes("Spaced a **** b and five ***** stars and **unclosed"), `${label}: spaced/odd asterisks intact`);
      assert.ok(outDoc.includes("Inline code `foo****bar` stays untouched while **Split1**\n\n**Split2** splits."), `${label}: inline code preserved while sibling prose splits`);
      assert.ok(outDoc.includes('const pattern = "**KeepA****KeepB**";'), `${label}: backtick code fence preserved`);
      assert.ok(outDoc.includes("**InsideTilde****Unchanged**"), `${label}: tilde code fence preserved`);

      // 4. extractThinkingPreview cleans ****, **, #+, and <signature> while keeping plain multiline identical
      assert.equal(preview(codex, false), "Refining poster composition", `${label}: settled Codex preview = first clean heading`);
      assert.equal(preview(codex, true), "Checking palette contrast", `${label}: streaming Codex preview = latest clean heading`);
      assert.equal(
        preview("<signature>secret</signature>\n### **Investigating layout**\n**Final check**", false),
        "Investigating layout",
        `${label}: strips signature, ###, and ** when settled`,
      );
      assert.equal(
        preview("<signature>secret</signature>\n### **Investigating layout**\n**## Final check**", true),
        "Final check",
        `${label}: strips ** and ## when streaming`,
      );
      assert.equal(preview("   \n****\n**Real step**\n   \n****", true), "Real step", `${label}: skips empty/asterisk-only lines`);
      assert.equal(preview("历史第一行\n历史第二行", false), "历史第一行", `${label}: plain multiline settled parity`);
      assert.equal(preview("历史第一行\n历史第二行", true), "历史第二行", `${label}: plain multiline streaming parity`);
    }
  });

  test("B-DSH-02: Desktop & Mobile chatFold clean latestThought & detailLine before clipping, preserving incremental fold parity", () => {
    const codexReasoning =
      "<signature>sig-99</signature>\n**Comparing machine card layouts****Planning capped group previews**";

    const liveEvents: ConvEvent[] = [
      { id: "u1", session: "s", ts: 1000, pos: "1", kind: "user_message", text: "优化思考渲染" },
      { id: "tc1", session: "s", ts: 1010, pos: "2", kind: "tool_call", call_id: "c1", name: "Read", input: { file_path: "a.ts" } },
      { id: "tr1", session: "s", ts: 1020, pos: "3", kind: "tool_result", call_id: "c1", name: "Read", output: "ok", is_error: false },
      { id: "r1", session: "s", ts: 1030, pos: "4", kind: "reasoning", text: codexReasoning, partial: true },
    ];

    const deskCompactLive = desktopFold.foldConvEvents(liveEvents, "compact");
    const grpLive = deskCompactLive.find((r) => r.kind === "activity_group");
    assert.ok(grpLive && grpLive.kind === "activity_group");
    assert.equal(grpLive.detailLine, "Planning capped group previews");
    assert.equal(grpLive.detailLine.includes("**"), false, "Desktop streaming detailLine must never leak raw **");
    assert.equal(grpLive.latestThought?.includes("**"), false, "Desktop latestThought must not leak raw **");
    assert.equal(grpLive.latestThought?.includes("<signature>"), false, "Desktop latestThought must not leak <signature>");

    // Settled group (only thoughts, no tools, so detailLine derives from latestThought)
    const settledEvents: ConvEvent[] = [
      { id: "u1", session: "s", ts: 1000, pos: "1", kind: "user_message", text: "分析" },
      { id: "r1", session: "s", ts: 1010, pos: "2", kind: "reasoning", text: codexReasoning, partial: false },
      { id: "r2", session: "s", ts: 1020, pos: "3", kind: "reasoning", text: "**First heading****Second heading**", partial: false },
    ];
    const deskCompactSettled = desktopFold.foldConvEvents(settledEvents, "compact");
    const grpSettled = deskCompactSettled.find((r) => r.kind === "activity_group");
    assert.ok(grpSettled && grpSettled.kind === "activity_group");
    assert.equal(grpSettled.detailLine, "First heading");
    assert.equal(grpSettled.detailLine.includes("**"), false, "Desktop settled detailLine must never leak raw **");

    // Desktop incremental equivalence remains exact
    const inc1 = desktopFold.foldConvEventsIncremental(null, liveEvents.slice(0, 3), "compact");
    const inc2 = desktopFold.foldConvEventsIncremental(inc1.cache, liveEvents, "compact");
    assert.deepEqual(inc2.rows, deskCompactLive, "foldConvEventsIncremental must stay bit-for-bit identical");

    // Mobile compact group cleans latestThought cleanly
    const mobCompactLive = mobileFold.foldEvents(liveEvents, "compact");
    const mobGrp = mobCompactLive.find((r) => r.type === "tools");
    assert.ok(mobGrp && mobGrp.type === "tools");
    assert.ok(mobGrp.latestThought, "Mobile tools group must expose cleaned latestThought");
    assert.equal(mobGrp.latestThought!.includes("**"), false, "Mobile latestThought must never leak raw **");
    assert.equal(mobGrp.latestThought!.includes("****"), false, "Mobile latestThought must never leak ****");
    assert.equal(mobGrp.latestThought!.includes("<signature>"), false, "Mobile latestThought must never leak <signature>");
    assert.equal(mobileStream.extractThinkingPreview(mobGrp.latestThought!, true), "Planning capped group previews");
    assert.equal(mobileStream.extractThinkingPreview(mobGrp.latestThought!, false), "Comparing machine card layouts");
  });

  test("B-DSH-03: Desktop SSR renders normalized compact Markdown (<strong>, file chips, zero raw **) inside expanded thinking rows while preserving protected SSR hooks", () => {
    const codexDetail =
      "<signature>hidden-sig</signature>\n**Refining poster composition****Planning poster artwork**\n\nInspect `apps/desktop/src/lib/smoothStream.ts` next.";
    const rows: desktopFold.ChatRow[] = [
      {
        kind: "thinking",
        id: "th-codex",
        text: codexDetail,
        ts: 1000,
        streaming: true,
        defaultOpen: true,
      },
    ];
    const html = ReactDOMServer.renderToStaticMarkup(
      React.createElement(desktopTimeline.ChatTimelineRows, {
        rows,
        subs: [],
        isWorking: true,
        onOpenFile: () => {},
      }),
    );
    assert.ok(html.includes("<strong>Refining poster composition</strong>"), "expanded thinking must render bold Markdown heading 1");
    assert.ok(html.includes("<strong>Planning poster artwork</strong>"), "expanded thinking must render bold Markdown heading 2");
    assert.equal(html.includes("****"), false, "expanded thinking SSR must never leak raw ****");
    assert.equal(html.includes("**Refining"), false, "expanded thinking SSR must never leak raw **");
    assert.equal(html.includes("hidden-sig"), false, "expanded thinking SSR must strip <signature>");
    assert.ok(html.includes("md-file-chip"), "expanded thinking must forward onOpenFile for clickable file chips");
    // Protected SSR compatibility markers intact
    assert.ok(html.includes("t3-thought-detail is-streaming"));
    assert.ok(html.includes("chat-stream-dot"));
    assert.ok(html.includes("chat-stream-caret"));
    assert.ok(html.includes('data-thinking-streaming="true"'));

    // Collapsed Codex thinking preview has zero raw asterisks and shows latest clean heading while streaming
    const collapsedHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(desktopTimeline.ChatTimelineRows, {
        rows: [
          {
            kind: "thinking",
            id: "th-codex-collapsed",
            text: "<signature>hidden-sig</signature>\n**Refining poster composition****Planning poster artwork**",
            ts: 1001,
            streaming: true,
            defaultOpen: false,
          },
        ],
        subs: [],
        isWorking: true,
      }),
    );
    assert.ok(collapsedHtml.includes("Planning poster artwork"));
    assert.equal(collapsedHtml.includes("**"), false, "collapsed thinking preview SSR must not leak raw **");
    assert.equal(collapsedHtml.includes("hidden-sig"), false, "collapsed thinking preview SSR must strip <signature>");

    // InlineThinkingEntry inside expanded ActivityGroup also renders bold Markdown + clickable file chips
    const inlineGroupHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(desktopTimeline.ChatTimelineRows, {
        rows: [
          {
            kind: "activity_group",
            id: "grp-codex",
            ts: 1000,
            endTs: 1020,
            tools: [],
            thoughts: [codexDetail],
            notes: [],
            entries: [{ kind: "thinking", id: "th-inline", text: codexDetail, ts: 1010, streaming: true }],
            latestThought: "Refining poster composition\nPlanning poster artwork",
            running: true,
            streamingThinking: true,
            failedCount: 0,
            headline: "思考中…",
            detailLine: "Planning poster artwork",
            series: [],
            defaultOpen: true,
          },
        ],
        subs: [],
        isWorking: true,
        onOpenFile: () => {},
      }),
    );
    assert.ok(inlineGroupHtml.includes("t3-inline-think-block"));
    assert.equal(inlineGroupHtml.includes("****"), false);
    assert.equal(inlineGroupHtml.includes("**Refining"), false);
  });

  test("B-DSH-04: Zero trailing dot/orb, zero blue glow/pulse-ring, monochrome sheen, borderless thinking flow, mobile parity, zero #fff/#000 & zero emojis", () => {
    const streamCss = readRepo("apps/desktop/src/styles/chat-stream.css");
    const toolsCss = readRepo("apps/desktop/src/styles/chat-tools.css");
    const mobileChat = readRepo("apps/mobile/src/components/chat.tsx");

    // 1. ZERO trailing orb pseudo-elements on streaming paragraphs/lists
    assert.equal(
      streamCss.includes(".md-p:last-child::after"),
      false,
      "chat-stream.css must delete .md-p:last-child::after trailing orb rule",
    );
    assert.equal(
      streamCss.includes(".md-li:last-child > span:last-child::after"),
      false,
      "chat-stream.css must delete .md-li:last-child trailing orb rule",
    );
    assert.match(
      streamCss,
      /\.chat-stream-caret,\s*\.chat-stream-caret-block\s*\{[^}]*display:\s*none;/,
      "chat-stream.css must hide .chat-stream-caret & .chat-stream-caret-block visually via display: none",
    );

    // 2. ZERO tacky blue glow, pulse-ring halo, or pulsing blue dot
    assert.equal(streamCss.includes("chatStreamPulseRing"), false, "chat-stream.css must delete chatStreamPulseRing completely");
    assert.equal(streamCss.includes(".t3-work-ic.thinking.is-streaming::after"), false, "chat-stream.css must delete brain halo ::after");
    assert.match(
      streamCss,
      /\.t3-thinking-block\.is-streaming\s*>\s*\.t3-work-row[\s\S]*?background:\s*transparent;/,
      "streaming thinking row background must be transparent (no blue wash)",
    );
    assert.match(
      streamCss,
      /\.chat-stream-dot\s*\{[^}]*width:\s*2px;[^}]*height:\s*2px;[^}]*box-shadow:\s*none;[^}]*animation:\s*none;/,
      ".chat-stream-dot must be a calm static 2px×2px neutral separator",
    );

    // 3. Borderless indented thinking detail body (no heavy 4-sided card)
    assert.match(
      streamCss,
      /\.t3-thinking-block\s*>\s*\.t3-thought-detail,\s*\.t3-inline-think-block\s*>\s*\.t3-thought-detail\s*\{[^}]*border:\s*0;[^}]*border-left:\s*1\.5px\s+solid\s+var\(--divider\);[^}]*border-radius:\s*0;[^}]*background:\s*transparent;/,
      "thinking detail must use borderless indented flow with 1.5px neutral left guide",
    );

    // 4. Monochrome sheen (no loud --accent-text gradient sweep) + zero #fff/#000 + zero emojis
    const sheenBlock = streamCss.slice(streamCss.indexOf("@media (prefers-reduced-motion: no-preference)"));
    assert.equal(
      /background-image:\s*linear-gradient\([^)]*--accent-text/.test(sheenBlock),
      false,
      "chatStreamSheen sweep must be calm monochrome, not loud --accent-text blue",
    );
    assert.equal(/#(?:fff|ffffff|000|000000)\b/i.test(streamCss), false, "chat-stream.css must have zero #fff/#000");
    assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(streamCss), false, "chat-stream.css must have zero emojis");

    // 5. chat-tools.css: borderless bare thinking icon + no distracting t3LivePulse opacity blink
    assert.match(
      toolsCss,
      /\.t3-work-ic\.thinking\s*\{[^}]*background:\s*transparent;/,
      "chat-tools.css .t3-work-ic.thinking must be borderless transparent",
    );
    assert.equal(toolsCss.includes("t3LivePulse"), false, "chat-tools.css must replace jarring t3LivePulse opacity blink");

    // 6. Mobile parity: zero <StreamingCaret />, no loud p.accentContainer streaming row fill, markdown thinking body
    assert.equal(mobileChat.includes("<StreamingCaret"), false, "mobile chat.tsx must stop rendering <StreamingCaret />");
    assert.equal(
      mobileChat.includes("isStreaming ? p.accentContainer"),
      false,
      "mobile ThinkingPill must not paint loud p.accentContainer streaming row background",
    );
    assert.ok(mobileChat.includes("normalizeReasoningText("), "mobile StreamingMobileThinkingBody must normalize reasoning text");
    assert.match(mobileChat, /borderLeftWidth:\s*1\.5/, "mobile thinking detail must use subtle 1.5px borderless left guide");
    assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(mobileChat), false, "mobile chat.tsx must have zero emojis");
  });

  test("B-DSH-05: Destructive 50KB thinking burst, 10k-asterisk/backtick/signature ReDoS gauntlet, idempotence fuzz, and 120Hz perf budget", () => {
    const sections: string[] = [];
    for (let i = 0; i < 320; i += 1) {
      sections.push(
        `**Step ${i} Analyzing module ${i}****Verifying edge case ${i} 中文🚀👨‍👩‍👧‍👦**\n\n` +
          `Inspect \`src/mod_${i}.ts\` with \`raw****literal\` and normal **emphasis**.\n` +
          (i % 16 === 0 ? "```ts\nconst raw = \"**NoSplit****InsideFence**\";\n```\n" : ""),
      );
    }
    const payload50kb = "<signature>sig-payload-header</signature>\n" + sections.join("");
    assert.ok(Buffer.byteLength(payload50kb, "utf8") >= 50_000, "chaos fixture must be >= 50KB");

    for (const [label, mod] of [
      ["desktop", desktopStream],
      ["mobile", mobileStream],
    ] as const) {
      const normalize = mod.normalizeReasoningText!;

      // 1. Idempotence across 500 adversarial fuzz strings
      for (let i = 0; i < 500; i += 1) {
        const stars = "*".repeat((i % 9) + 1);
        const sample =
          (i % 5 === 0 ? `<signature>s${i}</signature>\n` : "") +
          `**Head${i}${stars}Tail${i}** \`code${stars}x\`\n` +
          (i % 7 === 0 ? `\`\`\`\n${stars}fence${stars}\n\`\`\`\n` : "") +
          `中文**段落${i}****下一段${i}**`;
        const once = normalize(sample);
        const twice = normalize(once);
        assert.equal(twice, once, `${label}: normalizeReasoningText must be strictly idempotent on fuzz #${i}`);
      }

      // 2. ReDoS gauntlet: 10,000 unclosed <signature>, 10,000 '*', 10,000 '`' finish in < 15ms
      const redosStart = performance.now();
      const unclosedSigs = "<signature>".repeat(2500);
      const tenKStars = "*".repeat(10_000);
      const tenKTicks = "`".repeat(10_000) + "**A****B**";
      assert.equal(normalize(unclosedSigs), unclosedSigs);
      assert.equal(normalize(tenKStars), tenKStars);
      assert.equal(typeof normalize(tenKTicks), "string");
      assert.equal(typeof mod.extractThinkingPreview(tenKStars, true), "string");
      assert.equal(typeof mod.extractThinkingPreview(unclosedSigs, false), "string");
      const redosMs = performance.now() - redosStart;
      assert.ok(redosMs < 15, `${label}: ReDoS gauntlet exceeded 15ms (${redosMs.toFixed(2)}ms)`);

      // 3. 50KB burst normalize + 120 frames of smoothStream + incremental split + preview < 25ms total JS
      const t0 = performance.now();
      const normalized50k = normalize(payload50kb);
      assert.equal(normalized50k.includes("hidden"), false);
      assert.equal(normalized50k.includes("<signature>"), false);
      assert.ok(normalized50k.includes('const raw = "**NoSplit****InsideFence**";'), `${label}: fence preserved in 50KB burst`);
      assert.ok(normalized50k.includes("`raw****literal`"), `${label}: inline code preserved in 50KB burst`);
      assert.equal(normalized50k.includes("module 0****Verifying"), false, `${label}: **** split in 50KB burst`);

      let state = mod.createSmoothStreamState(0);
      let splitIdx = 0;
      let stable = "";
      for (let frame = 0; frame < 120; frame += 1) {
        const tgtLen = Math.min(normalized50k.length, Math.floor(((frame + 1) / 120) * normalized50k.length) + 256);
        const tgt = normalized50k.slice(0, tgtLen);
        const step = mod.stepSmoothStream(state, tgt, frame * 8.333);
        state = step.state;
        const shown = step.displayedText;
        if (splitIdx > 0 && shown.length > splitIdx && shown.charCodeAt(splitIdx) === 10 && shown.startsWith(stable)) {
          const sub = mod.splitStableMarkdownPrefix(shown, splitIdx + 1);
          if (sub.splitIndex > splitIdx) {
            splitIdx = sub.splitIndex;
            stable = sub.stable;
          }
        } else {
          const full = mod.splitStableMarkdownPrefix(shown, 0);
          splitIdx = full.splitIndex;
          stable = full.stable;
        }
        mod.extractThinkingPreview(shown, true);
      }
      const totalMs = performance.now() - t0;
      assert.ok(totalMs < 25, `${label}: 50KB thinking burst + 120 frames exceeded 25ms budget (${totalMs.toFixed(2)}ms)`);
    }
  });
});
