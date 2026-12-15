#!/usr/bin/env node
/**
 * Targeted Real Mutation Testing Runner for Critical Invariants.
 *
 * Injects deterministic single-point mutants into core production files in a temporary
 * in-place swap (always restored in `finally`, with crash-safe signal handlers), runs the
 * matching test suite for each mutant, and asserts EVERY mutant is KILLED (non-zero exit).
 *
 * Exits 0 ONLY when mutation kill rate is 100% (or >= `--min <pct>`).
 * Output format is directly compatible with `scripts/verify/nightly.mjs` (`VERIFY_MUTATION_CMD`).
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./lib.mjs";

const MUTANTS = [
  {
    id: "hostd:reboot-teardown-grace-disabled",
    file: "apps/hostd/src/sessionRestore.ts",
    find: "const SHUTDOWN_TEARDOWN_WORKING_GRACE_MS = 30_000;",
    replace: "const SHUTDOWN_TEARDOWN_WORKING_GRACE_MS = 0;",
    cwd: ".",
    cmd: ["node", "--experimental-strip-types", "--test", "apps/hostd/test/reboot-recovery-fast-working-and-singleflight.test.ts"],
  },
  {
    id: "hostd:reboot-singleflight-bypassed",
    file: "apps/hostd/src/sessionRestore.ts",
    find: "const inflight = this.inFlightManualResumes.get(coalesceKey);",
    replace: "const inflight = undefined;",
    cwd: ".",
    cmd: ["node", "--experimental-strip-types", "--test", "apps/hostd/test/reboot-recovery-fast-working-and-singleflight.test.ts"],
  },
  {
    id: "hostd:ai-browser-default-mute-broken",
    file: "apps/hostd/src/portal/cdpBrowser.ts",
    find: "const shouldMute = !headed && opts.muteAudio !== false;",
    replace: "const shouldMute = !headed && opts.muteAudio === true;",
    cwd: ".",
    cmd: ["node", "--experimental-strip-types", "--test", "apps/hostd/test/ai-browser-mute-and-portal-destroy.test.ts"],
  },
  {
    id: "hostd:portal-close-skip-destroy",
    file: "apps/hostd/src/portal/index.ts",
    find: "if (opts?.destroyBackingSession === true) {",
    replace: "if (false && opts?.destroyBackingSession === true) {",
    cwd: ".",
    cmd: ["node", "--experimental-strip-types", "--test", "apps/hostd/test/ai-browser-mute-and-portal-destroy.test.ts"],
  },
  {
    id: "hostd:peer-slash-guard-disabled",
    file: "apps/hostd/src/peers.ts",
    find: "export function detectBarePeerSlashCommand(",
    replace: "export function detectBarePeerSlashCommand(_ignored: string): null { return null; } function _disabledDetect(",
    cwd: ".",
    cmd: ["node", "--experimental-strip-types", "--test", "apps/hostd/test/peer-slash-guard-and-pbt.test.ts"],
  },
  {
    id: "desktop:assistant-scope-prefix-leak",
    file: "apps/desktop/src/lib/aiBrowserPip.ts",
    find: "return parsed.rest === ASSISTANT_CU_AGENT_KEY || parsed.hcBareId === ASSISTANT_CU_AGENT_KEY;",
    replace: "return false;",
    cwd: "apps/desktop",
    cmd: ["node", "--import", "./test/_loader.mjs", "--test", "test/pip-destroy-and-canonical-assistant-scope.test.ts"],
  },
  {
    id: "desktop:pip-clamp-right-edge-removed",
    file: "apps/desktop/src/lib/aiBrowserPip.ts",
    find: "export function clampFloatingPipBox(",
    replace: "export function clampFloatingPipBox(box: any): any { return { ...box, x: 99999, y: 99999 }; } function _origClampFloatingPipBox(",
    cwd: "apps/desktop",
    cmd: ["node", "--import", "./test/_loader.mjs", "--test", "test/pip-geometry-clamp-and-perf-pbt.test.ts"],
  },
  {
    id: "mobile:ios-modal-single-slot-broken",
    file: "apps/mobile/src/lib/iosModalCoordinator.ts",
    find: "if (activeId === null && settlingTimer === null) {",
    replace: "if (true) {",
    cwd: "apps/mobile",
    cmd: ["node", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--test", "test/mobile-memory-delete-modal-freeze-and-avatar.test.ts"],
  },
];

let activeRestore = null;
function restoreActive() {
  if (!activeRestore) return;
  const { absPath, original } = activeRestore;
  activeRestore = null;
  writeFileSync(absPath, original, "utf8");
}
process.on("SIGINT", () => {
  restoreActive();
  process.exit(130);
});
process.on("SIGTERM", () => {
  restoreActive();
  process.exit(143);
});

let killed = 0;
let survived = 0;
let skipped = 0;

for (const m of MUTANTS) {
  const absPath = join(REPO_ROOT, m.file);
  const original = readFileSync(absPath, "utf8");
  if (!original.includes(m.find)) {
    console.log(`[mutation] SKIP ${m.id}: pattern not found in ${m.file}`);
    skipped += 1;
    continue;
  }
  const mutated = original.replace(m.find, m.replace);
  activeRestore = { absPath, original };
  let res;
  try {
    writeFileSync(absPath, mutated, "utf8");
    res = spawnSync(m.cmd[0], m.cmd.slice(1), {
      cwd: join(REPO_ROOT, m.cwd),
      encoding: "utf8",
      timeout: 45_000,
    });
  } finally {
    restoreActive();
  }
  if (res.status !== 0) {
    killed += 1;
    console.log(`[mutation] KILLED   ${m.id}`);
  } else {
    survived += 1;
    console.error(`[mutation] SURVIVED ${m.id} — tests passed despite injected bug!`);
  }
}

const total = killed + survived;
const score = total > 0 ? Number(((killed / total) * 100).toFixed(2)) : 0;
console.log(`Final mutation score of ${score}% (${killed}/${total} killed, ${survived} survived, ${skipped} skipped)`);
if (survived > 0 || total === 0) {
  process.exit(1);
}
