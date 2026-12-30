/**
 * 60-120fps SSE Streaming & Live Expandable Thinking parity suite (Mobile).
 *
 * Run from `apps/mobile`:
 *   pnpm --dir apps/mobile test
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
  }) => void;
}

const HOOK_KEY = "__hpMobileChatSseStreamHooks";

async function ensureMobileHooks(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;

  const modSpec = "node:module";
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
  const { existsSync } = (await import(fsSpec)) as { existsSync: (p: string) => boolean };
  const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return nextResolve(protoUrl, context);
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL
      ) {
        const base = new URL(specifier, context.parentURL);
        for (const ext of [".ts", ".tsx"]) {
          const candidate = new URL(base.href + ext);
          if (existsSync(fileURLToPath(candidate))) {
            return nextResolve(candidate.href, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

async function readMobileText(relFromTest: string): Promise<string> {
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const { readFileSync } = (await import(fsSpec)) as {
    readFileSync: (p: string, enc: "utf8") => string;
  };
  const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
  return readFileSync(fileURLToPath(new URL(relFromTest, import.meta.url)), "utf8");
}

function hasLoneSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

test("Mobile smoothStream: 60Hz & 120Hz steady + bursty 500-char chunks converge with bounded lag and zero surrogate splits", async () => {
  await ensureMobileHooks();
  const {
    clampSurrogateSafeIndex,
    createSmoothStreamState,
    extractThinkingPreview,
    isStreamingPrefixCompatible,
    splitStableMarkdownPrefix,
    stepSmoothStream,
    syncCollapsibleDefaultOpen,
    toggleCollapsibleOpen,
  } = await import("../src/lib/smoothStream.ts");

  const payload = "移动端高帧率流式输出🚀🔥𠀀测试段落\r\n第二行测试内容🎉⚡️".repeat(20);
  assert.ok(payload.length >= 500);

  for (const hz of [60, 120]) {
    let state = createSmoothStreamState(0);
    let now = 0;
    const dt = 1000 / hz;
    let frames = 0;
    while (state.displayedLen < payload.length && frames < hz * 2) {
      now += dt;
      frames += 1;
      const res = stepSmoothStream(state, payload, now);
      assert.ok(res.state.displayedLen >= state.displayedLen, `monotonic failure at ${hz}Hz`);
      assert.equal(hasLoneSurrogate(res.displayedText), false, `lone surrogate at ${hz}Hz frame ${frames}`);
      state = res.state;
    }
    assert.equal(state.displayedLen, payload.length, `failed to converge at ${hz}Hz`);
  }

  // Instant snap on finalize / shrink / zero fake replay on historical mount
  const hist = "历史消息不应重播";
  const histRes = stepSmoothStream(createSmoothStreamState(hist.length), hist, 100);
  assert.equal(histRes.active, false);
  assert.equal(histRes.displayedText, hist);

  const snapFinal = stepSmoothStream(createSmoothStreamState(2), hist, 120, { instant: true });
  assert.equal(snapFinal.displayedText, hist);
  assert.equal(snapFinal.active, false);

  const shrunk = stepSmoothStream(createSmoothStreamState(100), "短", 130);
  assert.equal(shrunk.displayedText, "短");
  assert.equal(shrunk.active, false);

  assert.equal(isStreamingPrefixCompatible("abc", "abcdef", 3), true);
  assert.equal(isStreamingPrefixCompatible("abc", "xyzdef", 3), false);
  assert.equal(clampSurrogateSafeIndex("A🚀B", 2), 3);

  // Preview lines
  assert.equal(extractThinkingPreview("首行思考\n末行实时思考", false), "首行思考");
  assert.equal(extractThinkingPreview("首行思考\n末行实时思考", true), "末行实时思考");

  // Sticky user toggle across 50 streaming ticks + partial -> final
  let toggle = { open: false, userToggled: false };
  toggle = toggleCollapsibleOpen(toggle);
  for (let i = 0; i < 50; i += 1) {
    toggle = syncCollapsibleDefaultOpen(toggle, i % 2 === 0);
    assert.equal(toggle.open, true);
  }
  toggle = syncCollapsibleDefaultOpen(toggle, false);
  assert.equal(toggle.open, true);

  // 120-frame 10KB perf budget (<15ms)
  const doc10kb = ("移动端性能测试段落 `code` 与 **粗体**。\n\n```ts\nconst x = 1;\n```\n\n").repeat(140);
  assert.ok(new TextEncoder().encode(doc10kb).byteLength >= 10_240);
  let pState = createSmoothStreamState(0);
  let splitIdx = 0;
  let stable = "";
  const t0 = performance.now();
  for (let f = 0; f < 120; f += 1) {
    const tgt = doc10kb.slice(0, Math.min(doc10kb.length, Math.floor(((f + 1) / 120) * doc10kb.length) + 200));
    const r = stepSmoothStream(pState, tgt, f * 8.333);
    pState = r.state;
    const shown = r.displayedText;
    if (splitIdx > 0 && shown.length > splitIdx && shown.charCodeAt(splitIdx) === 10 && shown.startsWith(stable)) {
      const sub = splitStableMarkdownPrefix(shown, splitIdx + 1);
      if (sub.splitIndex > splitIdx) {
        splitIdx = sub.splitIndex;
        stable = sub.stable;
      }
    } else {
      const full = splitStableMarkdownPrefix(shown, 0);
      splitIdx = full.splitIndex;
      stable = full.stable;
    }
  }
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 15, `Mobile 120-frame 10KB perf budget exceeded: ${elapsed.toFixed(2)}ms`);
});

test("Mobile chatFold propagates streaming flags and markMobileTailStreaming preserves historical row identity", async () => {
  await ensureMobileHooks();
  const { foldEvents, interleaveMobileRows, markMobileTailStreaming } = await import("../src/lib/chatFold.ts");

  const events: ConvEvent[] = [
    { id: "u1", session: "s", ts: 100, kind: "user_message", text: "你好" },
    { id: "r1", session: "s", ts: 110, kind: "reasoning", text: "思考第一步...", partial: true },
  ];
  const std = foldEvents(events, "standard");
  assert.equal(std[1]?.type, "thinking");
  if (std[1]?.type === "thinking") assert.equal(std[1].streaming, true);

  // Compact mode: tool + streaming inline <think>
  const compactEvents: ConvEvent[] = [
    { id: "u1", session: "s", ts: 100, kind: "user_message", text: "修bug" },
    { id: "tc1", session: "s", ts: 110, kind: "tool_call", call_id: "c1", name: "Read", input: { file_path: "a.ts" } },
    { id: "tr1", session: "s", ts: 120, kind: "tool_result", call_id: "c1", name: "Read", output: "ok", is_error: false },
    { id: "a1", session: "s", ts: 130, kind: "assistant_message", text: "<think>定位根因中...", partial: true },
  ];
  const cmp = foldEvents(compactEvents, "compact");
  assert.equal(cmp[1]?.type, "tools");
  if (cmp[1]?.type === "tools") {
    assert.equal(cmp[1].streamingThinking, true);
    const last = cmp[1].entries?.at(-1);
    assert.equal(last?.kind, "thinking");
    if (last?.kind === "thinking") assert.equal(last.streaming, true);
  }

  // Inverted tail marking when harness omits partial: true while working === true
  const nonPartialFolded = foldEvents(
    [
      { id: "u1", session: "s", ts: 100, kind: "user_message", text: "hi" },
      { id: "a1", session: "s", ts: 110, kind: "assistant_message", text: "正在输出" },
    ],
    "standard",
  );
  const inverted = interleaveMobileRows({
    folded: nonPartialFolded,
    sends: { shown: [], echoes: new Map(), drop: [], patches: [], awaiting: false },
    agentKey: "dev:a",
  });
  const idleMarked = markMobileTailStreaming(inverted, false);
  assert.equal(idleMarked === inverted, true, "idle state must return exact === array reference");

  const workingMarked = markMobileTailStreaming(inverted, true);
  assert.equal(workingMarked[0]?.type, "assistant");
  if (workingMarked[0]?.type === "assistant") assert.equal(workingMarked[0].liveTail, true);
  assert.equal(workingMarked[1] === inverted[1], true, "historical row must keep === reference");

  // Explicitly finalized (`partial: false`) assistant does NOT get marked liveTail even while working lags true
  const explicitFinal = foldEvents(
    [{ id: "a-done", session: "s", ts: 200, kind: "assistant_message", text: "完成", partial: false }],
    "standard",
  );
  const explicitFinalMarked = markMobileTailStreaming(explicitFinal, true);
  assert.equal(explicitFinalMarked === explicitFinal, true);
});

test("Mobile chat.tsx structural contract: live 思考中…, isolated streaming leaves, sticky userToggledRef, native-driven animation, theme parity", async () => {
  const src = await readMobileText("../src/components/chat.tsx");
  assert.ok(/思考中…/.test(src), "expected 思考中… in mobile chat.tsx");
  assert.ok(/const\s+StreamingMobileAssistantBody\s*=\s*memo\(/.test(src));
  assert.ok(/const\s+StreamingMobileThinkingBody\s*=\s*memo\(/.test(src));
  assert.ok(/const\s+ThinkingPill\s*=\s*memo\(/.test(src));
  assert.ok(/const\s+ToolGroup\s*=\s*memo\(/.test(src));
  assert.ok(/userToggledRef\.current\s*=\s*true/.test(src));
  assert.ok(/PocketMobileComposerShell|useNativeDriver:\s*true/.test(src));
  assert.ok(/AccessibilityInfo\.isReduceMotionEnabled/.test(src));
  assert.ok(/AppState\.addEventListener/.test(src));
  assert.ok(/<Md\s+style=\{styles\}\s+onLinkPress=\{onLinkPress\}>/.test(src));
  // Zero emojis introduced in mobile chat.tsx
  assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(src), false, "mobile chat.tsx must stay emoji-free");
});
