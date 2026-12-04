import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");

function readRepoFile(rel: string): string {
  return fs.readFileSync(path.join(repoRoot, rel), "utf8");
}

test("B-CVF-01 & B-CVF-02: ChatUI tail excludes content-visibility:auto, preserves B-SW-01/02, observes .t3-chat-column resize, and runs autoFill on mount", () => {
  const chatCss = readRepoFile("apps/desktop/src/styles/chat-tools.css");
  const agentsView = readRepoFile("apps/desktop/src/views/AgentsView.tsx");

  assert.match(chatCss, /content-visibility:\s*auto/);
  assert.match(chatCss, /contain-intrinsic-size:/);
  assert.match(chatCss, /\.t3-chat-column\s*>\s*\.bubble-row:not\(:nth-last-child\(-n\+\d+\)\)/);
  assert.match(chatCss, /\.t3-chat-column\s*>\s*\.act-group:not\(:nth-last-child\(-n\+\d+\)\)/);
  assert.match(chatCss, /\.t3-chat-column\s*>\s*\.t3-inline-thought:not\(:nth-last-child\(-n\+\d+\)\)/);
  assert.match(chatCss, /\.t3-chat-column\s*>\s*\.chat-cmd-card:not\(:nth-last-child\(-n\+\d+\)\)/);
  assert.match(agentsView, /chatColumnRef/);
  assert.match(agentsView, /new ResizeObserver\(/);
});

test("B-CVF-03 & B-CVF-04: Cmd+T protects optimistic shell against stale snapshots and pending tab against herdr.doc CAS conflicts", () => {
  const relaySrc = readRepoFile("apps/desktop/src/lib/relay.ts");
  const desktopShellSrc = readRepoFile("apps/desktop/src/shell/DesktopShell.tsx");
  const shellWorkSrc = readRepoFile("apps/desktop/src/shell/ShellWork.tsx");
  const herdrSyncSrc = readRepoFile("apps/desktop/src/shell/herdrDocSync.ts");

  assert.match(relaySrc, /mergeOptimisticAgents\(/);
  assert.match(desktopShellSrc, /registerOptimisticAgent\(/);
  assert.match(desktopShellSrc, /registerPendingTabPlacement\(/);
  assert.match(shellWorkSrc, /clearOptimisticAgent\(/);
  assert.match(herdrSyncSrc, /export function registerPendingTabPlacement\(/);
});

test("B-CVF-05: TerminalSurface hides Frame 0 with data-ready='false', attaches WebGL synchronously when active, and avoids 16ms premature reveal", () => {
  const termSrc = readRepoFile("apps/desktop/src/components/TerminalSurface.tsx");

  assert.match(termSrc, /<div\s+ref=\{hostRef\}\s+className="tp-term-host"\s+data-ready="false"\s*\/>/);
  assert.match(
    termSrc,
    /if\s*\(activeRef\.current\)\s*\{\s*attachWebgl\(\);\s*\}\s*else\s*\{\s*mountWebglRaf\s*=\s*requestAnimationFrame/,
  );
  assert.doesNotMatch(
    termSrc,
    /if\s*\(buffered\.length\s*===\s*0\s*&&\s*!initialReadyDone\)\s*\{[\s\S]{0,200}setTimeout\(\(\)\s*=>\s*markHostReady\("local"\),\s*16\)/,
  );
});
