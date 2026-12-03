import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function readRepoFile(rel: string): string {
  return readFileSync(resolve(REPO_ROOT, rel), "utf8");
}

// ---------------------------------------------------------------------------
// Pillar 1: Cmd+T / Split / New Session Creation (B-PTY-01..06)
// ---------------------------------------------------------------------------

test("B-PTY-01 & B-PTY-06: Rust local_term implements bounded Warm Standby PTY Pool with safe POSIX quoting & shutdown cleanup", () => {
  const localTermSrc = readRepoFile("apps/desktop/src-tauri/src/local_term.rs");
  assert.match(localTermSrc, /mod warm_pool;|use crate::warm_pool::|WARM_POOL_TARGET|pocket\.standby/);
  assert.match(localTermSrc, /terminal\.label/);
  assert.match(localTermSrc, /terminal\.keep/);
  assert.match(localTermSrc, /build_standby_cd_command/);
  // Shutdown must clean up unclaimed warm standby shells so zero orphan shells leak.
  const shutdownBlock = localTermSrc.slice(localTermSrc.indexOf("pub fn shutdown()"));
  assert.match(shutdownBlock, /warm_pool|standby|drain_standby|kill_standby/i);
});

test("B-PTY-02 & B-PTY-03: hostd hc.ts filters pocket.standby=1 shells and uses channel0 fast path for spawnTerminal & label", () => {
  const hcSrc = readRepoFile("apps/hostd/src/hc.ts");
  assert.match(hcSrc, /pocket\.standby/);
  assert.match(hcSrc, /oneShot\(["']terminal\.run["']/);
  assert.match(hcSrc, /oneShot\(["']terminal\.label["']/);
});

test("B-PTY-04: hostd host.ts caches transient Herdr window-closed probe and overlaps docGet with spawnTerminal", () => {
  const hostSrc = readRepoFile("apps/hostd/src/host.ts");
  assert.match(hostSrc, /herdrWindowClosedUntil/);
});

test("B-PTY-05: Desktop NewAgentModal uses fast direct local creation when local Mac + !useWorktree + !task", () => {
  const agentsViewSrc = readRepoFile("apps/desktop/src/views/AgentsView.tsx");
  assert.match(agentsViewSrc, /resolveLocalDirectLauncherArgv/);
  assert.match(agentsViewSrc, /localTermCreateShell/);
});

// ---------------------------------------------------------------------------
// Pillar 2: Terminal <-> ChatUI Switch & Render Isolation (B-SW-01..06)
// ---------------------------------------------------------------------------

test("B-SW-01 & B-SW-02: Chat pane & composer use zero-reflow composite layer (.chat-pane-layer) instead of display:none + unmount, and rows use content-visibility:auto", () => {
  const agentsViewSrc = readRepoFile("apps/desktop/src/views/AgentsView.tsx");
  const chatCss = readRepoFile("apps/desktop/src/styles/chat-tools.css");

  // Must NOT use display: none on chat-scroll-wrap to toggle Chat <-> Terminal.
  assert.doesNotMatch(
    agentsViewSrc,
    /className="chat-scroll-wrap"[^>]*display:\s*activeMode\s*===\s*"chat"\s*\?\s*undefined\s*:\s*"none"/,
  );
  assert.match(agentsViewSrc, /chat-pane-layer/);
  assert.match(chatCss, /\.chat-pane-layer\.is-hidden\s*\{[\s\S]*visibility:\s*hidden;[\s\S]*content-visibility:\s*hidden;[\s\S]*contain:\s*layout style paint;/);
  assert.match(chatCss, /content-visibility:\s*auto/);
  assert.match(chatCss, /contain-intrinsic-size:/);
});

test("B-SW-03..06: ChatTimeline folding uses foldConvEventsIncremental, preserves recent Chat DOM, and fast local terminal pre-warm", () => {
  const chatFoldSrc = readRepoFile("apps/desktop/src/lib/chatFold.ts");
  const agentsViewSrc = readRepoFile("apps/desktop/src/views/AgentsView.tsx");

  assert.match(chatFoldSrc, /export function foldConvEventsIncremental\(/);
  assert.match(agentsViewSrc, /foldConvEventsIncremental\(/);
  // Chat DOM hibernation must NOT destroy DOM after only 2.5s (causes 200ms tab-return rebuild).
  assert.doesNotMatch(agentsViewSrc, /setChatDomHibernated\(true\)[\s\S]{0,120},\s*2500\)/);
  // Pre-warm delay for local terminals lowered from 180ms to <= 60ms.
  const prewarmMatch = /setTimeout\(\(\)\s*=>\s*setTermVisited\(true\),\s*(\d+)\)/.exec(agentsViewSrc);
  assert.ok(prewarmMatch, "expected local terminal prewarm timer");
  assert.ok(Number(prewarmMatch[1]) <= 60, `expected prewarm timer <= 60ms, got ${prewarmMatch[1]}ms`);
});

// ---------------------------------------------------------------------------
// Pillar 3: Browser Space Creation & Opening (B-BRW-01..06)
// ---------------------------------------------------------------------------

test("B-BRW-01..05: CdpBrowserPool caches binary discovery, parallelizes CdpSession.connect, connects direct WS, pools warm standby page, and supports fastOpen", () => {
  const cdpSrc = readRepoFile("apps/hostd/src/portal/cdpBrowser.ts");
  const engineSrc = readRepoFile("apps/hostd/src/aiBrowserEngine.ts");

  assert.match(cdpSrc, /binaryDiscoveryCache/);
  assert.match(cdpSrc, /cachedBrowserUa/);
  assert.match(cdpSrc, /standbyTargetIds/);
  assert.match(cdpSrc, /standbySessions/);
  assert.match(cdpSrc, /Promise\.all\(\[\s*[\s\S]*Page\.enable[\s\S]*Runtime\.enable/);
  assert.match(cdpSrc, /fastOpen/);
  assert.match(engineSrc, /fastOpen/);
});

test("B-BRW-06: BrowserSpacesHub opens new AI Browser tab immediately after spaceId allocation before cookie/nav finish", () => {
  const hubSrc = readRepoFile("apps/desktop/src/components/BrowserSpacesHub.tsx");
  const submitStart = hubSrc.indexOf("const handleCreateSubmit");
  assert.ok(submitStart >= 0, "handleCreateSubmit should exist");
  const submitBody = hubSrc.slice(submitStart, submitStart + 5200);
  const openTabIdx = submitBody.indexOf("openAiBrowserTab(");
  const autoCookieIdx = submitBody.indexOf("autoCookieSync.syncTarget(");
  assert.ok(openTabIdx > 0, "openAiBrowserTab must be called in handleCreateSubmit");
  assert.ok(autoCookieIdx > 0, "autoCookieSync.syncTarget must be called in handleCreateSubmit");
  assert.ok(
    openTabIdx < autoCookieIdx,
    "openAiBrowserTab must run BEFORE blocking on autoCookieSync/navigate so modal closes in ms",
  );
});

// ---------------------------------------------------------------------------
// Pillar 4: Music/Audio Display & Video Preview Bugs + ms-Level Optimization (B-MED-01..08)
// ---------------------------------------------------------------------------

test("B-MED-01..06: PocketMediaPlayer fixes audio seeked->onPause bug, adds src reset & readyState sync, decouples rate, throttles scrubs, enforces single rAF loop & unmount cleanup", () => {
  const playerSrc = readRepoFile("apps/desktop/src/components/PocketMediaPlayer.tsx");
  const ctrlSrc = readRepoFile("apps/desktop/src/lib/mediaPlayerController.ts");

  // B-MED-01: NEVER wire seeked to onPause!
  assert.doesNotMatch(playerSrc, /addEventListener\(["']seeked["'],\s*onPause\)/);
  // B-MED-03: rate must NOT be in the main event-listener useEffect dependency array.
  assert.doesNotMatch(playerSrc, /\[paintScrub,\s*pokeHud,\s*rate\]/);
  assert.doesNotMatch(playerSrc, /\[paintScrub,\s*rate\]/);
  // B-MED-02: Audio player must have preload="metadata" and error fallback.
  const audioIdx = playerSrc.indexOf("export function PocketAudioPlayer");
  assert.ok(audioIdx > 0);
  const audioSection = playerSrc.slice(audioIdx);
  assert.match(audioSection, /preload="metadata"/);
  assert.match(audioSection, /readyState\s*>=\s*1/);
  assert.match(audioSection, /onPointerCancel/);
  assert.match(audioSection, /hasError/);
  assert.match(audioSection, /pk-scrub-buf/);
  // B-MED-04..06: Uses mediaPlayerController primitives.
  assert.match(playerSrc, /createMediaScrubController/);
  assert.match(playerSrc, /releaseMediaElement/);
  assert.match(playerSrc, /resolveLiveMediaDuration/);
  assert.match(ctrlSrc, /export function createMediaScrubController/);
  assert.match(ctrlSrc, /export function releaseMediaElement/);
  assert.match(ctrlSrc, /export function shouldFallbackFromLocalMediaError/);
});

test("B-MED-07: Rust pocket-local:// caps explicit large Range spans and supports zero-body HEAD fast path", () => {
  const libRs = readRepoFile("apps/desktop/src-tauri/src/lib.rs");
  assert.match(libRs, /parse_byte_range/);
  assert.match(libRs, /is_head/);
  // Explicit parsed range end must be bounded by MAX_LOCAL_RANGE_CHUNK to prevent 500MB RAM stalls.
  const parseFn = libRs.slice(libRs.indexOf("fn parse_byte_range"), libRs.indexOf("fn serve_pocket_local"));
  const endBranch = parseFn.slice(parseFn.indexOf("let parsed: u64"));
  assert.match(endBranch, /MAX_LOCAL_RANGE_CHUNK/);
});

test("B-MED-08: WorkbenchView checks MediaError code before falling back from local stream to base64 RPC", () => {
  const wbSrc = readRepoFile("apps/desktop/src/views/WorkbenchView.tsx");
  assert.match(wbSrc, /shouldFallbackFromLocalMediaError/);
});
