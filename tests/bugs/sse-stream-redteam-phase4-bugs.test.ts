/**
 * Phase-4 Adversarial Red-Team Suite for ChatUI 60-120fps SSE Streaming (`B-RT4-05`..`B-RT4-10`).
 *
 * Paired bug ledger:
 *   `tests/bugs/sse-stream-redteam-phase4-bugs.md`
 *
 * Run standalone:
 *   node --test tests/bugs/sse-stream-redteam-phase4-bugs.test.ts
 * Or against an external checkout:
 *   HERDR_POCKET_ROOT=/path/to/repo node --test tests/bugs/sse-stream-redteam-phase4-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ConvEvent } from "@herdr-pocket/protocol";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = process.env.HERDR_POCKET_ROOT
  ? path.resolve(process.env.HERDR_POCKET_ROOT)
  : path.resolve(TEST_DIR, "../..");
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

function resolveDesktopPackageJson(): string {
  const localPkg = path.resolve(REPO_ROOT, "apps/desktop/package.json");
  if (existsSync(path.resolve(REPO_ROOT, "apps/desktop/node_modules"))) {
    return localPkg;
  }
  try {
    const dotGitPath = path.resolve(REPO_ROOT, ".git");
    if (existsSync(dotGitPath) && statSync(dotGitPath).isFile()) {
      const text = readFileSync(dotGitPath, "utf8");
      const m = /^gitdir:\s*(.+)$/m.exec(text);
      if (m?.[1]) {
        const gitDir = path.resolve(REPO_ROOT, m[1].trim());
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
      return { url: "herdr-rt4-sse-stub:xterm", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/core") {
      return { url: "herdr-rt4-sse-stub:tauri-core", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/event") {
      return { url: "herdr-rt4-sse-stub:tauri-event", shortCircuit: true };
    }
    if (specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-rt4-sse-stub:tauri-noop", shortCircuit: true };
    }
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)$/i.test(specifier)) {
      return { url: "herdr-rt4-sse-stub:asset", shortCircuit: true };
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
      !specifier.startsWith("herdr-rt4-sse-stub:")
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
    if (url === "herdr-rt4-sse-stub:asset") {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (url === "herdr-rt4-sse-stub:xterm") {
      return { format: "module", shortCircuit: true, source: "export class Terminal {} export default {};" };
    }
    if (url === "herdr-rt4-sse-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function invoke() { return null; } export function convertFileSrc(p) { return p; }",
      };
    }
    if (url === "herdr-rt4-sse-stub:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function listen() { return () => {}; } export async function emit() {}",
      };
    }
    if (url === "herdr-rt4-sse-stub:tauri-noop") {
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

const desktopSmooth = (await import(
  pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/lib/smoothStream.ts")).href
)) as typeof import("../../apps/desktop/src/lib/smoothStream.ts");

const mobileSmooth = (await import(
  pathToFileURL(path.resolve(REPO_ROOT, "apps/mobile/src/lib/smoothStream.ts")).href
)) as typeof import("../../apps/mobile/src/lib/smoothStream.ts");

const desktopFold = (await import(
  pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/lib/chatFold.ts")).href
)) as typeof import("../../apps/desktop/src/lib/chatFold.ts");

const mobileFold = (await import(
  pathToFileURL(path.resolve(REPO_ROOT, "apps/mobile/src/lib/chatFold.ts")).href
)) as typeof import("../../apps/mobile/src/lib/chatFold.ts");

const desktopTimeline = (await import(
  pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/components/ChatTimeline.tsx")).href
)) as typeof import("../../apps/desktop/src/components/ChatTimeline.tsx");

const React = desktopRequire("react") as typeof import("react");
const ReactDOMServer = desktopRequire("react-dom/server") as typeof import("react-dom/server");

const engines = [
  { name: "desktop", mod: desktopSmooth },
  { name: "mobile", mod: mobileSmooth },
] as const;

describe("Phase-4 Red-Team Attack: ChatUI 60-120fps SSE Streaming", () => {
  test("B-RT4-05: splitStableMarkdownPrefix MUST obey CommonMark 0-3 space fence rule (no split inside open fence on 4-space indented ``` and no permanent lock on 4-space indented code block)", () => {
    for (const { name, mod } of engines) {
      // Attack A: 4-space indented ``` inside an open fenced code block is literal code, NOT a closing fence!
      const indentedClosingDoc = [
        "Intro paragraph.",
        "",
        "```markdown",
        "Example indented code:",
        "    ```",
        "Still inside the outer fence!",
        "",
        "STILL inside the outer fence after blank line!",
        "```",
      ].join("\n");

      const splitA = mod.splitStableMarkdownPrefix(indentedClosingDoc, 0);
      assert.equal(
        splitA.stable,
        "Intro paragraph.",
        `[${name}] CORRUPTED CODE BLOCK: split inside open fence because 4-space indented \`\`\`\` falsely closed it! stable=${JSON.stringify(splitA.stable)}`,
      );
      assert.ok(
        splitA.tail.includes("```markdown") && splitA.tail.includes("STILL inside"),
        `[${name}] Entire fenced block must stay intact in tail`,
      );

      // Attack B: Tab-indented ``` inside an open fence is ALSO literal code, NOT a closing fence!
      const tabClosingDoc = [
        "Lead.",
        "",
        "```text",
        "\t```",
        "line inside",
        "",
        "still inside",
        "```",
      ].join("\n");
      const splitTab = mod.splitStableMarkdownPrefix(tabClosingDoc, 0);
      assert.equal(
        splitTab.stable,
        "Lead.",
        `[${name}] Tab-indented \`\`\`\` falsely closed open fence! stable=${JSON.stringify(splitTab.stable)}`,
      );

      // Attack C: 4-space indented code block containing ```ts is NOT a fenced block opener and MUST NOT lock splitIndex=0!
      const indentedOpenerDoc = [
        "Here is an indented example:",
        "",
        "    ```ts",
        "    const x = 1;",
        "",
        "Second real paragraph.",
        "",
        "Third streaming paragraph.",
      ].join("\n");

      const splitC = mod.splitStableMarkdownPrefix(indentedOpenerDoc, 0);
      assert.ok(
        splitC.stable.includes("Second real paragraph."),
        `[${name}] PERMANENT SPLIT LOCK: 4-space indented \`\`\`\`ts falsely opened an unclosed fence! splitIndex=${splitC.splitIndex}`,
      );
      assert.equal(splitC.tail.trim(), "Third streaming paragraph.");
    }
  });

  test("B-RT4-06: clampSurrogateSafeIndex MUST preserve multi-codepoint grapheme clusters (ZWJ family, flag pairs, skin-tone modifiers, keycaps, combining marks)", () => {
    const cases: Array<{ label: string; text: string; forbiddenPrefixes: string[] }> = [
      {
        label: "ZWJ family emoji",
        text: "Hi 👨‍👩‍👧‍👦!",
        forbiddenPrefixes: ["Hi 👨", "Hi 👨\u200D", "Hi 👨‍👩", "Hi 👨‍👩\u200D", "Hi 👨‍👩‍👧", "Hi 👨‍👩‍👧\u200D"],
      },
      {
        label: "Regional indicator flag pairs",
        text: "Go 🇨🇳🇺🇸!",
        forbiddenPrefixes: ["Go \uD83C\uDDE8", "Go 🇨🇳\uD83C\uDDFA"],
      },
      {
        label: "Fitzpatrick skin-tone modifier",
        text: "Ok 👍🏽!",
        forbiddenPrefixes: ["Ok 👍"],
      },
      {
        label: "Keycap sequence",
        text: "Step 1\uFE0F\u20E3 done",
        forbiddenPrefixes: ["Step 1", "Step 1\uFE0F"],
      },
      {
        label: "Combining diacritical mark",
        text: "cafe\u0301 latte",
        forbiddenPrefixes: ["cafe"],
      },
    ];

    for (const { name, mod } of engines) {
      for (const tc of cases) {
        const produced = new Set<string>();
        for (let raw = 1; raw < tc.text.length; raw += 1) {
          const idx = mod.clampSurrogateSafeIndex(tc.text, raw);
          assert.ok(idx >= raw, `[${name}] ${tc.label}: idx (${idx}) moved backward below raw (${raw})`);
          assert.ok(idx <= tc.text.length, `[${name}] ${tc.label}: idx (${idx}) exceeded length`);
          produced.add(tc.text.slice(0, idx));
        }
        for (const bad of tc.forbiddenPrefixes) {
          assert.equal(
            produced.has(bad),
            false,
            `[${name}] ${tc.label}: clampSurrogateSafeIndex sliced mid-grapheme producing ${JSON.stringify(bad)}`,
          );
        }
      }
    }
  });

  test("B-RT4-07: stepSmoothStream MUST survive NaN options/state without freezing AND keep lastFrameMs monotonic on negative dt clock jitter", () => {
    const target = "Hello smooth 120fps streaming world — zero freeze, zero jump!";

    for (const { name, mod } of engines) {
      // Attack A: NaN in options MUST NOT poison budget into an infinite 0-progress frozen loop.
      let st = mod.createSmoothStreamState(0);
      const r1 = mod.stepSmoothStream(st, target, 16, {
        targetLagMs: Number.NaN,
        minCharsPerSec: Number.NaN,
        maxCharsPerSec: Number.NaN,
        maxFrameDtMs: Number.NaN,
      });
      assert.equal(Number.isFinite(r1.state.carry), true, `[${name}] carry poisoned to NaN by NaN opts`);
      assert.ok(
        r1.state.displayedLen > 0,
        `[${name}] FROZEN INFINITE LOOP: NaN opts produced 0 progress (displayedLen=${r1.state.displayedLen}, carry=${r1.state.carry})`,
      );

      // Attack B: Corrupted NaN lastFrameMs in state MUST recover instead of freezing.
      const poisonedState = { displayedLen: 5, carry: Number.NaN, lastFrameMs: Number.NaN };
      const r2 = mod.stepSmoothStream(poisonedState, target, 100);
      assert.equal(Number.isFinite(r2.state.carry), true, `[${name}] carry stayed NaN on poisoned state`);
      assert.equal(Number.isFinite(r2.state.lastFrameMs), true, `[${name}] lastFrameMs stayed NaN on poisoned state`);
      assert.ok(
        r2.state.displayedLen > 5,
        `[${name}] FROZEN INFINITE LOOP: NaN lastFrameMs froze reveal at 5`,
      );

      // Attack C: Single non-monotonic timestamp (negative dt: 1000 -> 100 -> 1008) MUST NOT regress lastFrameMs to 100 and cause a 6x maxFrameDtMs burst on 1008!
      const s0 = mod.stepSmoothStream(mod.createSmoothStreamState(0), target, 1000);
      assert.equal(s0.state.lastFrameMs, 1000);

      const sJitter = mod.stepSmoothStream(s0.state, target, 100);
      assert.equal(
        sJitter.state.lastFrameMs,
        1000,
        `[${name}] NON-MONOTONIC REGRESSION: lastFrameMs regressed from 1000 to ${sJitter.state.lastFrameMs} on negative dt`,
      );

      const sNext = mod.stepSmoothStream(sJitter.state, target, 1008);
      const deltaChars = sNext.state.displayedLen - sJitter.state.displayedLen;
      // Normal 8ms step on ~50-char backlog (~357 chars/s) is ~3 chars, whereas regressed 50ms clamp jumps ~18 chars!
      assert.ok(
        deltaChars <= 6,
        `[${name}] CLOCK-JITTER BURST JUMP: 8ms frame after negative-dt jitter jumped ${deltaChars} chars (lastFrameMs regressed)`,
      );
    }
  });

  test("B-RT4-08: completed turns MUST NOT stay stuck on streaming/streamingThinking/running=true when reasoning(partial:true) or assistant_message(partial:true) is followed by tool_call, assistant_message, or turn_end", () => {
    const events: ConvEvent[] = [
      { kind: "user_message", id: "u1", text: "Check file", ts: 1000 },
      // Real SSE streams often stop emitting reasoning chunks with partial:true once the model moves on to tool_call / answer.
      { kind: "reasoning", id: "r1", text: "Analyzing repository layout...", partial: true, ts: 1100 },
      { kind: "tool_call", id: "tc1", call_id: "c1", name: "Read", input: { file_path: "a.ts" }, ts: 1200 },
      { kind: "tool_result", id: "tr1", call_id: "c1", name: "Read", output: "ok", ts: 1300 },
      { kind: "assistant_message", id: "a1", text: "All checked.", partial: false, ts: 1400 },
      { kind: "turn_end", id: "te1", ts: 1500 },
    ];

    // 1. Desktop compact mode: activity_group MUST NOT stay stuck running=true / streamingThinking=true / "思考中…" / hasFollowingAssistant=false!
    const compactRows = desktopFold.foldConvEvents(events, "compact");
    const grp = compactRows.find((r) => r.kind === "activity_group");
    assert.ok(grp && grp.kind === "activity_group", "Expected activity_group in compact mode");
    assert.equal(
      Boolean(grp.streamingThinking),
      false,
      `DESKTOP COMPACT STUCK THINKING: completed turn activity_group still has streamingThinking=true (headline=${grp.headline})`,
    );
    assert.equal(grp.running, false, `Completed turn activity_group stuck at running=true (headline=${grp.headline})`);
    assert.equal(grp.hasFollowingAssistant, true, "Completed activity_group before assistant answer must have hasFollowingAssistant=true");
    assert.equal(
      grp.entries.some((en) => en.kind === "thinking" && en.streaming),
      false,
      "Historical thinking entry inside completed activity_group must not remain streaming=true",
    );

    // 2. Desktop standard mode: standalone thinking row before tool_call / assistant_message MUST NOT stay streaming=true!
    const stdRows = desktopFold.foldConvEvents(events, "standard");
    const stdThink = stdRows.find((r) => r.kind === "thinking");
    assert.ok(stdThink && stdThink.kind === "thinking");
    assert.equal(
      Boolean(stdThink.streaming),
      false,
      "DESKTOP STANDARD STUCK THINKING: historical thinking row before completed answer still has streaming=true",
    );

    // 3. Desktop incremental equivalence when partial reasoning/assistant is followed by turn_end / next turn.
    const inc1 = desktopFold.foldConvEventsIncremental(null, events.slice(0, 2), "compact");
    const inc2 = desktopFold.foldConvEventsIncremental(inc1.cache, events, "compact");
    assert.deepEqual(inc2.rows, compactRows, "foldConvEventsIncremental must match foldConvEvents on partial->finalized transition");

    // 4. Aborted/interrupted partial assistant_message followed by turn_end or next user_message MUST clear streaming!
    const abortedEvents: ConvEvent[] = [
      { kind: "user_message", id: "u1", text: "Go", ts: 1000 },
      { kind: "assistant_message", id: "a1", text: "Halfway answer...", partial: true, ts: 1100 },
      { kind: "turn_end", id: "te1", ts: 1200 },
      { kind: "user_message", id: "u2", text: "Try again", ts: 1300 },
    ];
    const abortedRows = desktopFold.foldConvEvents(abortedEvents, "standard");
    const abortedAsst = abortedRows.find((r) => r.kind === "assistant");
    assert.ok(abortedAsst && abortedAsst.kind === "assistant");
    assert.equal(
      Boolean(abortedAsst.streaming),
      false,
      "Aborted partial assistant_message before turn_end/next user_message must not keep streaming=true forever",
    );
    const abortedHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(desktopTimeline.ChatTimelineRows, {
        rows: abortedRows,
        subs: [],
        isWorking: false,
      }),
    );
    assert.equal(
      abortedHtml.includes('data-streaming="true"') || abortedHtml.includes("chat-stream-caret"),
      false,
      `DESKTOP RENDERED CARET STUCK: aborted partial assistant_message still rendered streaming caret after turn_end/user_message (r.partial=${String(abortedAsst.partial)})`,
    );

    // 5. Mobile foldEvents: BOTH "standard" (standalone thinking) AND "compact" (tools group) MUST clear streamingThinking / streaming!
    const mobileStdRows = mobileFold.foldEvents(events, "standard");
    const mobStdThink = mobileStdRows.find((r) => r.type === "thinking");
    assert.ok(mobStdThink && mobStdThink.type === "thinking");
    assert.equal(
      Boolean(mobStdThink.streaming),
      false,
      "MOBILE STANDARD STUCK THINKING: completed standalone thinking row still has streaming=true",
    );

    const mobileCompactRows = mobileFold.foldEvents(events, "compact");
    const mobTools = mobileCompactRows.find((r) => r.type === "tools");
    assert.ok(mobTools && mobTools.type === "tools");
    assert.equal(
      Boolean(mobTools.streamingThinking),
      false,
      "MOBILE COMPACT STUCK THINKING: completed tools group still has streamingThinking=true (infinite spinner + '思考中…')",
    );
    assert.equal(
      mobTools.entries?.some((en) => en.kind === "thinking" && en.streaming),
      false,
      "Mobile historical thinking entry inside completed tools group must not stay streaming=true",
    );

    const mobileAborted = mobileFold.foldEvents(abortedEvents, "standard");
    const mobAbortedAsst = mobileAborted.find((r) => r.type === "assistant");
    assert.ok(mobAbortedAsst && mobAbortedAsst.type === "assistant");
    assert.equal(
      Boolean(mobAbortedAsst.streaming),
      false,
      "Mobile aborted partial assistant_message before turn_end/next user_message must not stay streaming=true",
    );
  });

  test("B-RT4-09: queued pending/terminal_queued messages MUST preserve live streaming, while committed Turn-2 user prompts MUST NOT resurrect Turn-1 history as live streaming", () => {
    // 1. Mobile: queued outgoing messages (pending / terminal_queued from interleaveMobileRows) MUST keep live streaming active.
    const invertedWithPending: mobileFold.Row[] = [
      { type: "terminal_queued", id: "term-q-0", text: "Queued follow-up in terminal" },
      {
        type: "pending",
        id: "out-queued-1",
        text: "Next question while you finish",
        ts: 2000,
        send: { id: "out-queued-1", text: "Next question while you finish", ts: 2000, state: "sent" } as never,
        agentKey: "dev-a/hc:1",
      },
      { type: "assistant", id: "a-live", text: "Still streaming current answer...", ts: 1900 },
      { type: "user", id: "u-prev", text: "First question", ts: 1000 },
    ];
    const markedPending = mobileFold.markMobileTailStreaming(invertedWithPending, true);
    const liveRow = markedPending.find((r) => r.id === "a-live");
    assert.ok(liveRow && liveRow.type === "assistant");
    assert.equal(
      Boolean(liveRow.liveTail || liveRow.streaming),
      true,
      "MOBILE PENDING-QUEUE SHUTOFF: queueing pending/terminal_queued rows killed liveTail streaming on active assistant row!",
    );

    const invertedThinkWithPending: mobileFold.Row[] = [
      { type: "terminal_queued", id: "term-q-1", text: "Also check tests" },
      { type: "thinking", id: "th-live", text: "Thinking through the plan..." },
    ];
    const markedThink = mobileFold.markMobileTailStreaming(invertedThinkWithPending, true);
    const liveThink = markedThink.find((r) => r.id === "th-live");
    assert.ok(liveThink && liveThink.type === "thinking");
    assert.equal(
      Boolean(liveThink.streaming),
      true,
      "MOBILE PENDING-QUEUE SHUTOFF: queueing terminal_queued row killed live '思考中…' on active thinking row!",
    );

    // 2. Mobile: committed Turn-2 `user` prompt MUST NOT skip across the turn boundary and resurrect Turn-1 historical thinking/assistant as live!
    const invertedTurn2Committed: mobileFold.Row[] = [
      { type: "user", id: "u-turn-2", text: "Second turn prompt", ts: 2000 },
      { type: "thinking", id: "th-turn-1-old", text: "Turn 1 completed thought from earlier" },
      { type: "user", id: "u-turn-1", text: "First turn prompt", ts: 1000 },
    ];
    const markedTurn2 = mobileFold.markMobileTailStreaming(invertedTurn2Committed, true);
    const oldTurn1Think = markedTurn2.find((r) => r.id === "th-turn-1-old");
    assert.ok(oldTurn1Think && oldTurn1Think.type === "thinking");
    assert.equal(
      Boolean(oldTurn1Think.streaming),
      false,
      "MOBILE TURN-1 RESURRECTION: committed Turn-2 user prompt resurrected Turn-1 historical thinking row as '思考中…'!",
    );

    // 3. Desktop ChatTimelineRows: committed Turn-2 `user` row with `isWorking=true` MUST NOT resurrect Turn-1 historical thinking row as '思考中…'!
    const desktopTurn2Rows = desktopFold.foldConvEvents(
      [
        { kind: "user_message", id: "u1", text: "Turn 1", ts: 1000 },
        { kind: "reasoning", id: "r1", text: "Turn 1 completed thought", partial: false, ts: 1100 },
        { kind: "user_message", id: "u2", text: "Turn 2 new prompt", ts: 2000 },
      ],
      "standard",
    );
    const desktopTurn2Html = ReactDOMServer.renderToStaticMarkup(
      React.createElement(desktopTimeline.ChatTimelineRows, {
        rows: desktopTurn2Rows,
        subs: [],
        isWorking: true,
      }),
    );
    assert.equal(
      desktopTurn2Html.includes("思考中…") || desktopTurn2Html.includes('data-thinking-streaming="true"'),
      false,
      "DESKTOP TURN-1 RESURRECTION: committed Turn-2 user prompt with isWorking=true resurrected Turn-1 historical thinking row as '思考中…'!",
    );
  });

  test("B-RT4-10: Desktop incremental fold cache MUST remain bit-for-bit identical to full fold when partial reasoning/assistant flips true -> false across streaming updates", () => {
    // Stress-test every streaming true->false transition across compact, standard, and expanded modes.
    for (const mode of ["compact", "standard", "expanded"] as const) {
      const prefixTurn: ConvEvent[] = [
        { kind: "user_message", id: "u1", text: "Turn 1", ts: 1000 },
        { kind: "reasoning", id: "r1", text: "First thought", partial: false, ts: 1050 },
        { kind: "tool_call", id: "tc1", call_id: "call_0", name: "Bash", input: { command: "ls" }, ts: 1100 },
        { kind: "tool_result", id: "tr1", call_id: "call_0", name: "Bash", output: "ok", ts: 1150 },
        { kind: "assistant_message", id: "a1", text: "Turn 1 done.", partial: false, ts: 1200 },
        { kind: "user_message", id: "u2", text: "Turn 2", ts: 2000 },
      ];

      const frames: ConvEvent[][] = [
        // Frame 1: inline <think> streaming
        [
          ...prefixTurn,
          { kind: "assistant_message", id: "a2", text: "<think>Step 1", partial: true, ts: 2100 },
        ],
        // Frame 2: inline <think> grows
        [
          ...prefixTurn,
          { kind: "assistant_message", id: "a2", text: "<think>Step 1\nStep 2", partial: true, ts: 2120 },
        ],
        // Frame 3: inline <think> closes and answer starts streaming
        [
          ...prefixTurn,
          { kind: "assistant_message", id: "a2", text: "<think>Step 1\nStep 2</think>\nFinal ", partial: true, ts: 2140 },
        ],
        // Frame 4: answer finalizes (partial: true -> false)
        [
          ...prefixTurn,
          { kind: "assistant_message", id: "a2", text: "<think>Step 1\nStep 2</think>\nFinal answer!", partial: false, ts: 2160 },
        ],
        // Frame 5: next turn starts with partial reasoning -> tool_call (same call_0!) -> finalized answer
        [
          ...prefixTurn,
          { kind: "assistant_message", id: "a2", text: "<think>Step 1\nStep 2</think>\nFinal answer!", partial: false, ts: 2160 },
          { kind: "user_message", id: "u3", text: "Turn 3", ts: 3000 },
          { kind: "reasoning", id: "r3", text: "DeepSeek thinking...", partial: true, ts: 3050 },
        ],
        [
          ...prefixTurn,
          { kind: "assistant_message", id: "a2", text: "<think>Step 1\nStep 2</think>\nFinal answer!", partial: false, ts: 2160 },
          { kind: "user_message", id: "u3", text: "Turn 3", ts: 3000 },
          { kind: "reasoning", id: "r3", text: "DeepSeek thinking...", partial: true, ts: 3050 },
          { kind: "tool_call", id: "tc3", call_id: "call_0", name: "Read", input: { file_path: "x.ts" }, ts: 3100 },
        ],
      ];

      let cache: desktopFold.IncrementalFoldCache | null = null;
      for (let f = 0; f < frames.length; f += 1) {
        const inc = desktopFold.foldConvEventsIncremental(cache, frames[f]!, mode);
        cache = inc.cache;
        const oracle = desktopFold.foldConvEvents(frames[f]!, mode);
        assert.deepEqual(
          inc.rows,
          oracle,
          `[${mode}] Frame ${f}: incremental fold diverged from full fold`,
        );
      }

      // Specifically assert on the final frame (r3(partial:true) followed by tool_call tc3):
      // r3 is NO LONGER actively thinking once tc3 has started!
      const finalRows = desktopFold.foldConvEvents(frames[frames.length - 1]!, mode);
      const lastRow = finalRows[finalRows.length - 1]!;
      if (mode === "compact") {
        assert.equal(lastRow.kind, "activity_group");
        if (lastRow.kind === "activity_group") {
          assert.equal(
            Boolean(lastRow.streamingThinking),
            false,
            `[${mode}] Once tool_call starts after reasoning(partial:true), streamingThinking must be false`,
          );
        }
      } else {
        const r3Row = finalRows.find((r) => r.kind === "thinking" && r.id === "r3");
        assert.ok(r3Row && r3Row.kind === "thinking");
        assert.equal(
          Boolean(r3Row.streaming),
          false,
          `[${mode}] Once tool_call starts after reasoning(partial:true), r3 thinking row must not stay streaming=true`,
        );
      }
    }
  });
});
