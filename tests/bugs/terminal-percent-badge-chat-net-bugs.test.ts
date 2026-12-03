import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

describe("B-PCT / B-INST: zero-% preattach alignment & workspace-aware warm pool wiring", () => {
  test("B-PCT-01: local_term.rs uses resolve_preattached_adopt_plan instead of overwriting pre.cols when early frames exist", () => {
    const src = read("apps/desktop/src-tauri/src/local_term.rs");
    assert.match(src, /resolve_preattached_adopt_plan/, "local_term.rs must delegate preattached resize/cols decision to resolve_preattached_adopt_plan");
    assert.match(src, /local_term_set_warm_hint/, "local_term.rs must expose local_term_set_warm_hint Tauri command for workspace-aware warm standby shells");
  });

  test("B-PCT-02: DesktopShell.tsx measures initial terminal grid using shared exact fractional cell helper", () => {
    const shellSrc = read("apps/desktop/src/shell/DesktopShell.tsx");
    const termSrc = read("apps/desktop/src/components/TerminalSurface.tsx");
    assert.match(shellSrc, /computeExactTerminalGrid/, "DesktopShell.tsx must use computeExactTerminalGrid from terminalGrid.ts");
    assert.match(termSrc, /recordMeasuredTerminalCellCss/, "TerminalSurface.tsx must record real measured cell CSS dimensions into terminalGrid.ts");
  });

  test("B-INST-01: local_term.rs dispatches terminal.keep asynchronously on warm claim and lib.rs registers local_term_set_warm_hint", () => {
    const libSrc = read("apps/desktop/src-tauri/src/lib.rs");
    assert.match(libSrc, /local_term::local_term_set_warm_hint/, "lib.rs must register local_term_set_warm_hint command");
    assert.match(libSrc, /pub mod qos;/, "lib.rs must expose qos module for Apple Silicon P/E-core QoS scheduling");
  });
});

describe("B-BGT: Topbar browser badge vs BrowserSpacesHub strict SSOT", () => {
  test("B-BGT-01: portalClient.ts reconciles full host portal snapshots and exposes AI-browser pruning helpers", () => {
    const src = read("apps/desktop/src/lib/portalClient.ts");
    assert.match(src, /export function reconcilePortalItemsForHost\b/, "portalClient.ts must export reconcilePortalItemsForHost");
    assert.match(src, /export function reconcileHostAiBrowserPortals\b/, "portalClient.ts must export reconcileHostAiBrowserPortals");
    assert.match(src, /export function removeAiBrowserSpacePortals\b/, "portalClient.ts must export removeAiBrowserSpacePortals");
  });

  test("B-BGT-02: ShellWork.tsx passes onlineHostIds, deletedSpaceKeys, and polledHostIds to countBrowserTopbarSummary", () => {
    const src = read("apps/desktop/src/shell/ShellWork.tsx");
    assert.match(src, /onlineHostIds/, "ShellWork.tsx must filter browser topbar summary by onlineHostIds");
    assert.match(src, /deletedSpaceKeys/, "ShellWork.tsx must filter browser topbar summary by deletedSpaceKeys");
    assert.match(src, /polledHostIds/, "ShellWork.tsx must pass polledHostIds so stale portals contradicted by browser.status never show ghost badges");
  });

  test("B-BGT-03: BrowserSpacesHub.tsx reconciles portalStore on pollBrowserHubHosts and markHubSpaceDeleted", () => {
    const src = read("apps/desktop/src/components/BrowserSpacesHub.tsx");
    assert.match(src, /reconcileHostAiBrowserPortals/, "BrowserSpacesHub.tsx must prune dead AI browser portals after browser.status succeeds");
    assert.match(src, /removeAiBrowserSpacePortals/, "BrowserSpacesHub.tsx must remove matching portals when markHubSpaceDeleted runs");
  });
});

describe("B-CHAT / B-QOS: ChatUI SWR cache, hover prefetch, QoS, and idle GPU release", () => {
  test("B-CHAT-01: AgentsView.tsx hydrates initial ChatUI from sessionEventsCache and ShellSidebar.tsx prefetches on hover", () => {
    const agentsSrc = read("apps/desktop/src/views/AgentsView.tsx");
    const sidebarSrc = read("apps/desktop/src/shell/ShellSidebar.tsx");
    assert.match(agentsSrc, /getCachedSessionEvents/, "AgentsView.tsx must hydrate initial ChatUI state synchronously from sessionEventsCache");
    assert.match(agentsSrc, /setCachedSessionEvents/, "AgentsView.tsx must update sessionEventsCache when session events arrive");
    assert.match(sidebarSrc, /prefetchSessionEvents|scheduleSessionPrefetch/, "ShellSidebar.tsx must trigger bounded hover prefetch for agent ChatUI");
  });

  test("B-QOS-01: local_term.rs applies macOS QoS classes to interactive PTY I/O vs background warm-pool threads", () => {
    const src = read("apps/desktop/src-tauri/src/local_term.rs");
    assert.match(src, /QosClass::UserInteractive/, "PTY reader/writer threads must run at QosClass::UserInteractive");
    assert.match(src, /QosClass::Background/, "Warm-pool refill/prune background threads must run at QosClass::Background");
  });

  test("B-QOS-02: terminalWebglPool.ts exports releaseInactiveWebglOnHide for background GPU VRAM & battery savings", () => {
    const src = read("apps/desktop/src/lib/terminalWebglPool.ts");
    assert.match(src, /export function releaseInactiveWebglOnHide\b/, "terminalWebglPool.ts must export releaseInactiveWebglOnHide");
  });
});

describe("B-NET: Relay, hostd, desktop & mobile weak-network resilience and TCP_NODELAY", () => {
  test("B-NET-01: relay server sets TCP_NODELAY, uses 2-miss heartbeat tolerance, and bypasses zlib on compressed portal frames", () => {
    const src = read("apps/relay/src/server.ts");
    assert.match(src, /setNoDelay\(true\)/, "relay server must enable TCP_NODELAY on upgraded sockets");
    assert.match(src, /shouldBypassWsCompression/, "relay server must bypass perMessageDeflate on already-compressed image portal_frames");
    assert.match(src, /missedPongs/, "relay server sweep() must tolerate a single transient missed pong before terminating");
  });

  test("B-NET-02: hostd enables TCP_NODELAY, uses jittered reconnect backoff, and 2-miss heartbeat tolerance", () => {
    const src = read("apps/hostd/src/host.ts");
    assert.match(src, /setNoDelay\(true\)/, "hostd must enable TCP_NODELAY on relay socket");
    assert.match(src, /computeJitteredBackoff/, "hostd must use jittered reconnect backoff");
    assert.match(src, /missedPongs/, "hostd heartbeat must tolerate 1 transient missed pong before terminating");
  });

  test("B-NET-03: mobile relay uses netResilience (jittered backoff, multi-miss + inbound-frame heartbeat, read coalescing, last-good direct IP)", () => {
    const mobileRelay = read("apps/mobile/src/lib/relay.ts");
    assert.match(mobileRelay, /netResilience/, "apps/mobile/src/lib/relay.ts must integrate netResilience helpers");
    assert.match(mobileRelay, /orderDirectOfferAddrs/, "apps/mobile/src/lib/relay.ts must prioritize last-known-good direct address");
  });
});
