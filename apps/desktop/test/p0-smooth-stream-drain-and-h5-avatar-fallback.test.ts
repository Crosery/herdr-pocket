/**
 * Permanent Track 12 regression suite (Desktop / H5):
 * 1. [P0] `useSmoothStreamText` with `allowDrainAfterStop: true` MUST drain 100% of text after
 *    `streaming: true -> false` with unchanged `targetText`, without effect cleanup cancelling rAF.
 * 2. [P0] `visibilitychange` (tab hidden) snaps cleanly to 100% and cancels rAF; switching
 *    `streaming: true -> false` while tab is visible keeps rAF alive until fully drained.
 * 3. [P1] H5 `AssistantAvatarChooser.tsx` handles `NotAllowedError` from `video.play()` by
 *    falling back cleanly to animated WebP (`setVideoFailed(true)`), preventing frozen frame 0
 *    under iOS Safari Low Power Mode / autoplay restrictions.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");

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
    const out = fn();
    this.lastResult = out;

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

(globalThis as Record<string, unknown>).__POCKET_DESKTOP_REACT_HARNESS__ = {
  useRef: <T,>(v: T) => activeHarness!.useRef(v),
  useState: <T,>(v: T | (() => T)) => activeHarness!.useState(v),
  useEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => activeHarness!.useEffect(fn, deps),
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "react") {
      return { url: "pocket-desktop-test://react-hook-harness", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "pocket-desktop-test://react-hook-harness") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const h = globalThis.__POCKET_DESKTOP_REACT_HARNESS__;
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

function installFakeBrowserEnv() {
  const origRaf = globalThis.requestAnimationFrame;
  const origCaf = globalThis.cancelAnimationFrame;
  const origDoc = (globalThis as Record<string, unknown>).document;
  let nextId = 1;
  const queue = new Map<number, (nowMs: number) => void>();
  const visListeners = new Set<() => void>();
  let hidden = false;

  (globalThis as Record<string, unknown>).document = {
    get hidden() {
      return hidden;
    },
    addEventListener(type: string, fn: () => void) {
      if (type === "visibilitychange") visListeners.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      if (type === "visibilitychange") visListeners.delete(fn);
    },
  };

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
    listenerCount: () => visListeners.size,
    setHidden(next: boolean) {
      hidden = next;
      for (const fn of Array.from(visListeners)) fn();
    },
    flushFrame(nowMs: number) {
      const entries = Array.from(queue.entries());
      queue.clear();
      for (const [, cb] of entries) cb(nowMs);
    },
    restore() {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCaf;
      if (origDoc === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        (globalThis as Record<string, unknown>).document = origDoc;
      }
    },
  };
}

describe("Track 12 P0: Desktop useSmoothStreamText drain-after-stop completeness", () => {
  test("drains 100% of text after streaming flips true -> false with unchanged targetText while keeping visibility listener clean", () => {
    smoothMod.resetConsumedStreamKeysForTest();
    const env = installFakeBrowserEnv();
    const harness = new ReactHookHarness();
    activeHarness = harness;
    try {
      const fullReply =
        "桌面端与移动端同步验证：当 allowDrainAfterStop 为开启状态，且最后一段文字送达后服务端立刻将 streaming 从 true 切换为 false 时，不能在副作用清理阶段取消正在排空的 requestAnimationFrame，必须平稳展示完 100% 的全部文字内容。".repeat(
          2,
        );

      let streaming = true;
      const renderHook = () =>
        smoothMod.useSmoothStreamText(fullReply, streaming, {
          animateFromStart: true,
          allowDrainAfterStop: true,
          streamKey: "desktop-p0-drain-1",
        });

      const initial = harness.render(renderHook);
      assert.equal(initial.displayedText.length, 0);
      assert.equal(initial.isAnimating, true);
      assert.equal(env.pendingCount(), 1);
      assert.equal(env.listenerCount(), 1);

      env.flushFrame(500);
      env.flushFrame(516);
      const mid = harness.lastResult as { displayedText: string; isAnimating: boolean };
      assert.ok(mid.displayedText.length > 0 && mid.displayedText.length < fullReply.length);

      // Turn completes with unchanged targetText
      streaming = false;
      harness.render(renderHook);
      assert.equal(
        env.pendingCount(),
        1,
        "streaming: true -> false with allowDrainAfterStop: true must NOT kill draining rAF",
      );

      let nowMs = 532;
      for (let i = 0; i < 400 && env.pendingCount() > 0; i += 1) {
        env.flushFrame(nowMs);
        nowMs += 16;
      }

      const final = harness.lastResult as { displayedText: string; isAnimating: boolean };
      assert.equal(final.displayedText, fullReply);
      assert.equal(final.isAnimating, false);
      assert.equal(env.pendingCount(), 0);
    } finally {
      harness.unmount();
      assert.equal(env.listenerCount(), 0, "unmount must remove visibilitychange listener");
      assert.equal(env.pendingCount(), 0, "unmount must cancel any pending rAF");
      env.restore();
      activeHarness = null;
    }
  });

  test("snaps cleanly on visibilitychange hidden and cancels rAF on unmount mid-drain", () => {
    smoothMod.resetConsumedStreamKeysForTest();
    const env = installFakeBrowserEnv();
    const harness = new ReactHookHarness();
    activeHarness = harness;
    try {
      const fullReply = "切到后台标签页时应立即收敛为全文并停止动画帧，避免后台空转。".repeat(6);
      let streaming = true;
      const renderHook = () =>
        smoothMod.useSmoothStreamText(fullReply, streaming, {
          animateFromStart: true,
          allowDrainAfterStop: true,
          streamKey: "desktop-p0-vis-hidden",
        });

      harness.render(renderHook);
      env.flushFrame(1000);
      env.flushFrame(1016);
      streaming = false;
      harness.render(renderHook);
      assert.equal(env.pendingCount(), 1);

      env.setHidden(true);
      const snapped = harness.lastResult as { displayedText: string; isAnimating: boolean };
      assert.equal(snapped.displayedText, fullReply);
      assert.equal(snapped.isAnimating, false);
      assert.equal(env.pendingCount(), 0);
    } finally {
      harness.unmount();
      env.restore();
      activeHarness = null;
    }
  });
});

describe("Track 12 P1: H5 AssistantAvatarChooser NotAllowedError fallback to animated WebP", () => {
  test("catches NotAllowedError from video.play() and calls setVideoFailed(true) so animated WebP takes over", () => {
    const src = fs.readFileSync(path.join(desktopRoot, "src/components/AssistantAvatarChooser.tsx"), "utf8");
    assert.match(
      src,
      /v\.play\(\)\.catch\(\(err:\s*unknown\)\s*=>\s*\{[\s\S]*?name\s*===\s*"NotAllowedError"[\s\S]*?setVideoFailed\(true\)/,
    );
    assert.match(
      src,
      /videoFailed && animatedWebpSrc && !motionPaused && !reducedMotion\s*\?\s*animatedWebpSrc/,
    );
  });
});
