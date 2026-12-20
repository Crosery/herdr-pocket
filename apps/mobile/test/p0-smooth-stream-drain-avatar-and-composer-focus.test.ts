/**
 * Permanent Track 12 regression suite (Mobile):
 * 1. [P0] `useSmoothStreamText` with `allowDrainAfterStop: true` MUST drain 100% of text after
 *    `streaming: true -> false` with unchanged `targetText` (never truncating mid-drain).
 * 2. [P1] Mobile animated avatar parity on iOS (`PocketAnimatedImage.swift` 48 MiB cache +
 *    `layoutSubviews` playback kick, `PocketAnimatedSticker` iOS native wiring in `VoiceOrb`,
 *    `LiveMascot`, `Mascot`, and `AssistantHeaderCompanion` not freezing motion on static draft
 *    while keeping `shouldPlayCompanionMotion()` pure contract intact).
 * 3. [P1] Mobile composer focus & keyboard stability across subagent (`agent/[key].tsx`),
 *    terminal (`detail.tsx` `submitBehavior="submit"`), V3 agent composer (`detail.tsx`),
 *    and assistant composer (`(tabs)/index.tsx`).
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface LoadHookResult {
  format: string;
  source: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
    load: (
      url: string,
      context: Record<string, unknown>,
      nextLoad: (u: string, ctx: Record<string, unknown>) => LoadHookResult,
    ) => LoadHookResult;
  }) => void;
}
interface NodeFsApi {
  readFileSync: (p: string | URL, enc: "utf8") => string;
}
interface NodePathApi {
  dirname: (p: string) => string;
  join: (...parts: string[]) => string;
  resolve: (...parts: string[]) => string;
}

const fsSpec = "node:fs";
const modSpec = "node:module";
const pathSpec = "node:path";
const urlSpec = "node:url";
const fs = (await import(fsSpec)) as NodeFsApi;
const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
const path = (await import(pathSpec)) as NodePathApi;
const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: string | URL) => string };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(__dirname, "..");

function readMobileFile(relPath: string): string {
  return fs.readFileSync(path.join(mobileRoot, relPath), "utf8");
}

// ---------------------------------------------------------------------------
// Deterministic React-semantics hook harness (exact dep-diff cleanup + rAF)
// ---------------------------------------------------------------------------

interface EffectSlot {
  deps: readonly unknown[] | undefined;
  effect: () => void | (() => void);
  cleanup: (() => void) | undefined;
}

class ReactHookHarness {
  private states: unknown[] = [];
  private refs: Array<{ current: unknown }> = [];
  private effects: Array<EffectSlot | undefined> = [];
  private stateIdx = 0;
  private refIdx = 0;
  private effectIdx = 0;
  private pendingEffects: Array<{ idx: number; effect: () => void | (() => void); deps: readonly unknown[] | undefined }> = [];
  private currentRender: (() => unknown) | null = null;
  public lastResult: unknown = null;
  public renderCount = 0;

  useRef = <T,>(initial: T): { current: T } => {
    const idx = this.refIdx++;
    if (!(idx in this.refs)) {
      this.refs[idx] = { current: initial };
    }
    return this.refs[idx] as { current: T };
  };

  useState = <T,>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] => {
    const idx = this.stateIdx++;
    if (!(idx in this.states)) {
      this.states[idx] = typeof initial === "function" ? (initial as () => T)() : initial;
    }
    const setter = (next: T | ((prev: T) => T)) => {
      const prev = this.states[idx] as T;
      const resolved = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
      if (!Object.is(prev, resolved)) {
        this.states[idx] = resolved;
        if (this.currentRender) {
          this.render(this.currentRender);
        }
      }
    };
    return [this.states[idx] as T, setter];
  };

  useEffect = (effect: () => void | (() => void), deps?: readonly unknown[]) => {
    const idx = this.effectIdx++;
    const prev = this.effects[idx];
    const changed =
      !prev ||
      deps === undefined ||
      prev.deps === undefined ||
      deps.length !== prev.deps.length ||
      deps.some((d, i) => !Object.is(d, prev.deps![i]));
    if (changed) {
      this.pendingEffects.push({ idx, effect, deps });
    }
  };

  render<T>(fn: () => T): T {
    this.currentRender = fn;
    this.stateIdx = 0;
    this.refIdx = 0;
    this.effectIdx = 0;
    this.pendingEffects = [];
    this.renderCount += 1;
    const out = fn();
    this.lastResult = out;

    // Exact React commit phase: run cleanups of changed effects BEFORE invoking new effects.
    const batch = this.pendingEffects.slice();
    this.pendingEffects = [];
    for (const item of batch) {
      const prev = this.effects[item.idx];
      if (prev?.cleanup) {
        const clean = prev.cleanup;
        prev.cleanup = undefined;
        clean();
      }
    }
    for (const item of batch) {
      const cleanup = item.effect();
      this.effects[item.idx] = {
        deps: item.deps,
        effect: item.effect,
        cleanup: typeof cleanup === "function" ? cleanup : undefined,
      };
    }
    return this.lastResult as T;
  }

  simulateStrictModeCycle<T>(fn: () => T): T {
    this.render(fn);
    // StrictMode runs all effect cleanups then re-runs all effect bodies while keeping refs/state.
    for (const slot of this.effects) {
      if (slot?.cleanup) {
        const clean = slot.cleanup;
        slot.cleanup = undefined;
        clean();
      }
    }
    for (const slot of this.effects) {
      if (slot) {
        const cleanup = slot.effect();
        slot.cleanup = typeof cleanup === "function" ? cleanup : undefined;
      }
    }
    return this.lastResult as T;
  }

  unmount(): void {
    for (const slot of this.effects) {
      if (slot?.cleanup) {
        const clean = slot.cleanup;
        slot.cleanup = undefined;
        clean();
      }
    }
    this.effects = [];
    this.currentRender = null;
  }
}

let activeHarness: ReactHookHarness | null = null;

(globalThis as Record<string, unknown>).__POCKET_TEST_REACT_HARNESS__ = {
  useRef: <T,>(v: T) => activeHarness!.useRef(v),
  useState: <T,>(v: T | (() => T)) => activeHarness!.useState(v),
  useEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => activeHarness!.useEffect(fn, deps),
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "react") {
      return { url: "pocket-test://react-hook-harness", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "pocket-test://react-hook-harness") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const h = globalThis.__POCKET_TEST_REACT_HARNESS__;
          export const useRef = (...a) => h.useRef(...a);
          export const useState = (...a) => h.useState(...a);
          export const useEffect = (...a) => h.useEffect(...a);
          export default { useRef, useState, useEffect };
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const smoothMod = await import("../src/lib/smoothStream.ts");

function installFakeRaf() {
  const origRaf = globalThis.requestAnimationFrame;
  const origCaf = globalThis.cancelAnimationFrame;
  let nextId = 1;
  const queue = new Map<number, (nowMs: number) => void>();

  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback): number => {
    const id = nextId++;
    queue.set(id, cb);
    return id;
  }) as typeof requestAnimationFrame;

  globalThis.cancelAnimationFrame = ((id: number): void => {
    queue.delete(id);
  }) as typeof cancelAnimationFrame;

  return {
    pendingCount: () => queue.size,
    flushFrame(nowMs: number) {
      const entries = Array.from(queue.entries());
      queue.clear();
      for (const [, cb] of entries) {
        cb(nowMs);
      }
    },
    restore() {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCaf;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. [P0] Streaming finish truncation regression (`allowDrainAfterStop: true`)
// ---------------------------------------------------------------------------

describe("Track 12 P0: Mobile useSmoothStreamText drain-after-stop completeness", () => {
  test("drains 100% of text after streaming flips true -> false with unchanged targetText", () => {
    smoothMod.resetConsumedStreamKeysForTest();
    const raf = installFakeRaf();
    const harness = new ReactHookHarness();
    activeHarness = harness;
    try {
      // Exact scenario reported on mobile: a 224-char final reply arrives while streaming=true,
      // reveals partially on frame 1, then the turn completes (`streaming: true -> false`) with
      // the exact same `targetText` and `allowDrainAfterStop: true`.
      const fullReply =
        "已经帮你核对完刚才的所有改动和实测结果：首先是移动端流式输出在收到结束帧之后需要完整排空剩余文字，不能因为副作用清理把动画帧提前取消掉；其次是动态头像和输入框焦点状态都要保持稳定，保证连续对话的时候键盘不会突然收起，也不漏字。".slice(
          0,
          224,
        );
      assert.ok(fullReply.length >= 100);

      let streaming = true;
      const renderHook = () =>
        smoothMod.useSmoothStreamText(fullReply, streaming, {
          animateFromStart: true,
          allowDrainAfterStop: true,
          streamKey: "mobile-p0-drain-1",
        });

      const initial = harness.render(renderHook);
      assert.equal(initial.displayedText.length, 0);
      assert.equal(initial.isAnimating, true);
      assert.equal(raf.pendingCount(), 1, "initial frame must be scheduled");

      // Advance 2 frames (~32ms) so text is mid-drain (strictly partial)
      raf.flushFrame(1000);
      raf.flushFrame(1016);
      const mid = harness.lastResult as { displayedText: string; isAnimating: boolean };
      assert.ok(
        mid.displayedText.length > 0 && mid.displayedText.length < fullReply.length,
        `expected partial reveal mid-stream, got ${mid.displayedText.length}/${fullReply.length}`,
      );
      assert.equal(raf.pendingCount(), 1, "rAF must remain active mid-stream");

      // Server finishes turn: streaming flips true -> false while targetText is UNCHANGED!
      streaming = false;
      harness.render(renderHook);
      assert.equal(
        raf.pendingCount(),
        1,
        "streaming: true -> false with allowDrainAfterStop: true MUST NOT cancel the active draining rAF",
      );

      // Drive remaining animation frames until drained
      let nowMs = 1032;
      for (let step = 0; step < 300 && raf.pendingCount() > 0; step += 1) {
        raf.flushFrame(nowMs);
        nowMs += 16;
      }

      const final = harness.lastResult as { displayedText: string; isAnimating: boolean };
      assert.equal(
        final.displayedText,
        fullReply,
        `reply truncated at ${final.displayedText.length}/${fullReply.length} chars after streaming stopped`,
      );
      assert.equal(final.isAnimating, false);
      assert.equal(raf.pendingCount(), 0, "0 idle rAFs after draining completes");
    } finally {
      harness.unmount();
      raf.restore();
      activeHarness = null;
    }
  });

  test("snaps immediately when allowDrainAfterStop is false, cancels rAF on unmount, and survives StrictMode double-invoke", () => {
    smoothMod.resetConsumedStreamKeysForTest();
    const raf = installFakeRaf();
    const harness = new ReactHookHarness();
    activeHarness = harness;
    try {
      const text = "这是一段用于校验严格模式双挂载、无排空立即收敛以及卸载释放动画帧的长文本回复内容。".repeat(3);

      // A. allowDrainAfterStop: false snaps immediately on streaming: true -> false
      let streaming = true;
      const renderNoDrain = () =>
        smoothMod.useSmoothStreamText(text, streaming, {
          animateFromStart: true,
          allowDrainAfterStop: false,
          streamKey: "mobile-no-drain",
        });

      harness.render(renderNoDrain);
      raf.flushFrame(100);
      raf.flushFrame(116);
      assert.ok((harness.lastResult as { displayedText: string }).displayedText.length < text.length);

      streaming = false;
      const snapped = harness.render(renderNoDrain);
      assert.equal(snapped.displayedText, text);
      assert.equal(snapped.isAnimating, false);
      assert.equal(raf.pendingCount(), 0, "rAF must be cancelled when allowDrainAfterStop=false");
      harness.unmount();

      // B. StrictMode double-invoke + unmount mid-drain cleans up rAF with 0 leaks
      const strictHarness = new ReactHookHarness();
      activeHarness = strictHarness;
      streaming = true;
      const renderStrict = () =>
        smoothMod.useSmoothStreamText(text, streaming, {
          animateFromStart: true,
          allowDrainAfterStop: true,
          streamKey: "mobile-strict-drain",
        });

      strictHarness.simulateStrictModeCycle(renderStrict);
      assert.equal(raf.pendingCount(), 1, "StrictMode remount must leave exactly 1 active rAF");
      raf.flushFrame(200);
      raf.flushFrame(216);
      streaming = false;
      strictHarness.render(renderStrict);
      assert.equal(raf.pendingCount(), 1);
      strictHarness.unmount();
      assert.equal(raf.pendingCount(), 0, "unmounting mid-drain must cancel pending rAF");
    } finally {
      harness.unmount();
      raf.restore();
      activeHarness = null;
    }
  });
});

// ---------------------------------------------------------------------------
// 2. [P1] Mobile iOS Animated WebP & Header Companion Motion Contract
// ---------------------------------------------------------------------------

describe("Track 12 P1: Mobile animated avatar parity on iOS", () => {
  test("PocketAnimatedImage.swift raises NSCache cap to 48 MiB and kicks updatePlayback() on valid layoutSubviews bounds", () => {
    const swift = readMobileFile("modules/pocket-native/ios/PocketAnimatedImage.swift");
    assert.match(swift, /cacheByteLimit:\s*Int\s*=\s*48\s*\*\s*1024\s*\*\s*1024/);
    assert.match(
      swift,
      /override func layoutSubviews\(\)[\s\S]*?if bounds\.width > 0 && bounds\.height > 0\s*\{\s*updatePlayback\(\)\s*\}/,
    );
  });

  test("VoiceOrb (CallFace), LiveMascot, and Mascot (BusyMascot) reuse PocketAnimatedSticker backed by iOS PocketAnimatedImageView", () => {
    const sticker = readMobileFile("src/components/PocketAnimatedSticker.tsx");
    assert.match(sticker, /import\s*\{\s*PocketAnimatedImageView\s*\}\s*from\s*"\.\.\/\.\.\/modules\/pocket-native"/);
    assert.match(sticker, /Platform\.OS === "ios"/);
    assert.match(sticker, /Image\.resolveAssetSource/);
    assert.match(sticker, /<NativeAnimatedView[\s\S]*uri=\{nativeUri\}/);
    assert.match(sticker, /<Image\b/);

    const voiceOrb = readMobileFile("src/components/VoiceOrb.tsx");
    assert.match(voiceOrb, /<PocketAnimatedSticker[\s\S]*source=\{FACES\[face\]\}/);

    const liveMascot = readMobileFile("src/components/LiveMascot.tsx");
    assert.match(liveMascot, /<PocketAnimatedSticker[\s\S]*source=\{MASCOT_ANIM\.tap\}/);

    const mascot = readMobileFile("src/components/Mascot.tsx");
    assert.match(mascot, /<PocketAnimatedSticker[\s\S]*source=\{MASCOT_ANIM\.working\}/);
  });

  test("AssistantHeaderCompanion keeps draft-reactive mood without freezing header motion via static draft isTyping", () => {
    const indexSrc = readMobileFile("src/app/(tabs)/index.tsx");
    const start = indexSrc.indexOf("const AssistantHeaderCompanion = memo(");
    const end = indexSrc.indexOf("const AssistantChatBody = memo(");
    assert.ok(start > 0 && end > start);
    const headerBody = indexSrc.slice(start, end);

    assert.match(headerBody, /userTyping:\s*true,\s*\n\s*draftText:\s*draft/);
    assert.match(headerBody, /<MobileLivingCompanion[\s\S]*isTyping=\{false\}[\s\S]*pauseWhenIdle=\{false\}[\s\S]*size=\{46\}/);
  });
});

// ---------------------------------------------------------------------------
// 3. [P1] Mobile Composer Focus & Keyboard Stability (4 exact sites)
// ---------------------------------------------------------------------------

describe("Track 12 P1: Mobile composer focus and keyboard stability", () => {
  test("Subagent composer in agent/[key].tsx never sets editable={!sending} and preserves focus via ref + blurOnSubmit={false}", () => {
    const agentSrc = readMobileFile("src/app/agent/[key].tsx");
    assert.equal(
      agentSrc.includes("editable={!sending}"),
      false,
      "Subagent RNTextInput must NOT toggle editable={!sending} (which forcibly blurs and collapses the keyboard)",
    );
    assert.match(agentSrc, /if\s*\(!clean \|\| sending\)\s*return;/, "handleSubSend must still guard concurrent sends");
    assert.match(agentSrc, /ref=\{subInputRef\}/);
    assert.match(agentSrc, /blurOnSubmit=\{false\}/);
  });

  test("Terminal composer sets submitBehavior='submit' and V3 composer uses a stable right-hand action View + v3InputRef + blurOnSubmit={false}", () => {
    const detailSrc = readMobileFile("src/components/detail.tsx");
    assert.match(detailSrc, /submitBehavior=\{mode === "terminal" \? "submit" : undefined\}/);

    const v3Start = detailSrc.indexOf("ref={v3InputRef}");
    assert.ok(v3Start > 0, "V3 composer RNTextInput must wire ref={v3InputRef}");
    const v3Slice = detailSrc.slice(v3Start, v3Start + 5000);
    assert.match(v3Slice, /blurOnSubmit=\{false\}/);
    assert.match(
      v3Slice,
      /<View style=\{\{\s*flexDirection:\s*"row",\s*alignItems:\s*"center",\s*gap:\s*8,\s*flexShrink:\s*0\s*\}\}>[\s\S]*showV3Stop/,
      "V3 composer right-hand controls must live inside one stable sibling <View> beside RNTextInput",
    );
    assert.match(v3Slice, /v3InputRef\.current\?\.focus\?\.\(\)/);
  });

  test("Assistant composer in (tabs)/index.tsx wraps right-hand actions in one stable sibling View and preserves focus without Keyboard.dismiss on send", () => {
    const indexSrc = readMobileFile("src/app/(tabs)/index.tsx");
    const compStart = indexSrc.indexOf("function Composer(");
    assert.ok(compStart > 0);
    const compBody = indexSrc.slice(compStart);

    assert.match(compBody, /const inputRef = useRef<ComponentRef<typeof TextInput>>\(null\)/);
    assert.match(compBody, /ref=\{inputRef\}/);
    assert.match(compBody, /blurOnSubmit=\{false\}/);
    assert.match(
      compBody,
      /<View style=\{\{\s*flexDirection:\s*"row",\s*alignItems:\s*"center",\s*gap:\s*space\.xs,\s*flexShrink:\s*0\s*\}\}>/,
      "Assistant Composer right-hand action controls must be wrapped in one stable sibling <View>",
    );
    assert.equal(compBody.includes("Keyboard.dismiss"), false, "Assistant Composer must never dismiss keyboard on send");
  });
});
