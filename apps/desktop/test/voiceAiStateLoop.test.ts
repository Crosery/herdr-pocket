/**
 * Regression for the v0.2.66 crash: `Minified React error #185` 264 ms after
 * `voice.ai "voice models ready"` while the voiceprint modal was open.
 *
 * No DOM renderer is available to node --test, so this models React's commit semantics:
 * effects see the values captured at render time, child effects run before parent effects,
 * and an inline `onStateChange` gets a new identity on every render. React aborts with #185
 * after ~50 nested updates; we use the same budget.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { VoiceAiProgressEvent, VoiceAiState } from "../src/lib/native.ts";
import {
  createVoiceAiDownloadController,
  pickVoiceAiState,
  sameVoiceAiState,
} from "../src/lib/voiceAiDownload.ts";

const here = dirname(fileURLToPath(import.meta.url));
const REACT_NESTED_UPDATE_LIMIT = 50;

function state(o: Partial<VoiceAiState> = {}): VoiceAiState {
  return {
    supported: true, activeEngine: "rust-dsp", denoise: true, enhanceVocal: true, filter: false,
    tier: "auto", recommendedTier: "sv", recommendReason: null, threshold: 0.38, firstSpeaker: false,
    dpdfReady: true, vadReady: true, svReady: false, tseReady: false, svSizeMb: 68, tseSizeMb: 142,
    downloading: false, progress: 0, dlLabel: null, dlError: null, enrolled: true, enrollSeconds: 15.1,
    ortReady: true, ...o,
  };
}

/** Native runtime: every voiceAiState() read returns a fresh object (as Tauri IPC does). */
function fakeNative() {
  let cur = state({ downloading: true, progress: 0.31, dlLabel: "灵巧声纹模型" });
  const listeners = new Set<(e: VoiceAiProgressEvent) => void>();
  return {
    finish() {
      cur = state({ svReady: true });
      for (const l of listeners) l({ downloading: false, progress: 1, received: 1, total: 1, done: true } as VoiceAiProgressEvent);
    },
    driver: {
      voiceAiState: async () => ({ ...cur }),
      voiceAiDownload: async () => ({ ...cur }),
      voiceAiCancelDownload: async () => true,
      onVoiceAiProgress: (cb: (e: VoiceAiProgressEvent) => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    },
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

test("sameVoiceAiState compares content, not identity", () => {
  const a = state();
  assert.equal(sameVoiceAiState(a, { ...a }), true);
  assert.equal(sameVoiceAiState(a, { ...a, svReady: true }), false);
  assert.equal(sameVoiceAiState(null, a), false);
  assert.equal(pickVoiceAiState(a, { ...a }), a, "equal content keeps the current reference");
  const b = { ...a, progress: 0.5 };
  assert.equal(pickVoiceAiState(a, b), b);
});

test("syncFromState with equal content does not publish a new store object", () => {
  const n = fakeNative();
  const c = createVoiceAiDownloadController(n.driver);
  const s0 = state();
  c.syncFromState(s0);
  const before = c.store.get();
  let notified = 0;
  c.store.subscribe(() => notified++);
  c.syncFromState({ ...s0 });
  assert.equal(c.store.get(), before);
  assert.equal(notified, 0);
});

/**
 * Simulates VoiceInput (parent, owns aiState) + VoiceprintModal (child, open=true, inline onStateChange).
 * Returns how many commits it took to settle, or Infinity if it hit React's limit.
 */
async function runModelsReady(wiring: "legacy" | "fixed"): Promise<number> {
  const n = fakeNative();
  const c = createVoiceAiDownloadController(n.driver);
  c.ensureWatcher();
  await flush();

  let aiState: VoiceAiState | null = await n.driver.voiceAiState();
  // Legacy store sync published `lastState: st` unconditionally (fresh object every time).
  const legacySync = (st: VoiceAiState) => c.store.set((cur) => ({ ...cur, lastState: st }));
  const setAiState = (next: VoiceAiState) => {
    aiState = wiring === "fixed" ? pickVoiceAiState(aiState, next) : next;
  };

  // VoiceInput's own progress listener: on done it re-reads native state (a second, distinct object).
  n.driver.onVoiceAiProgress((ev) => {
    if (!ev.downloading && ev.done) void n.driver.voiceAiState().then(setAiState);
  });

  let prev = { ai: undefined as unknown, last: undefined as unknown, cb: undefined as unknown };
  n.finish();
  await flush();
  await flush();

  for (let commit = 1; commit <= REACT_NESTED_UPDATE_LIMIT; commit++) {
    const snap = { ai: aiState, last: c.store.get().lastState, cb: () => {} /* inline callback */ };
    const aiChanged = snap.ai !== prev.ai;
    const lastChanged = snap.last !== prev.last;
    if (commit > 1 && !aiChanged && !lastChanged) return commit - 1;
    if (wiring === "legacy") {
      // Child (VoiceprintModal) effects first.
      if (aiChanged && snap.ai) legacySync(snap.ai);
      if ((lastChanged || snap.cb !== prev.cb) && snap.last) setAiState(snap.last);
    }
    // Parent (VoiceInput) mirror: store -> view.
    if (lastChanged && snap.last) setAiState(snap.last);
    prev = snap;
  }
  return Infinity;
}

test("legacy two-way mirror never settles after 'voice models ready' (root cause of #185)", async () => {
  assert.equal(await runModelsReady("legacy"), Infinity);
});

test("fixed wiring settles cleanly with open modal + inline onStateChange after 'voice models ready'", async () => {
  const commits = await runModelsReady("fixed");
  assert.ok(Number.isFinite(commits) && commits <= 3, `settled after ${commits} commits`);
});

test("VoiceprintModal no longer mirrors props <-> store from effects; VoiceInput has one labeled firstSpeaker row", () => {
  const modal = readFileSync(join(here, "../src/components/VoiceprintModal.tsx"), "utf8");
  assert.doesNotMatch(modal, /useEffect\(\(\) => \{\s*syncVoiceAiDownloadFromState\(aiState\)/);
  assert.doesNotMatch(modal, /onStateChange\(dl\.lastState\)/);
  assert.match(modal, /onStateChangeRef\.current = onStateChange/);

  const input = readFileSync(join(here, "../src/components/VoiceInput.tsx"), "utf8");
  assert.match(input, /pickVoiceAiState\(cur, next\)/);
  assert.equal((input.match(/updateAiConfig\(\{ firstSpeaker: v \}\)/g) ?? []).length, 1);
  assert.match(input, /<div className="set-title">未录声纹只认第一个说话人<\/div>/);
  assert.doesNotMatch(input, /label="首说话人锁定"/);
});
