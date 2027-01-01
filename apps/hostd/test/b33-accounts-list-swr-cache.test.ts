import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { AccountRegistryManager } from "../src/accountRegistry.ts";

const BASE_CLOCK_MS = Date.UTC(2026, 11, 20, 10, 0, 0);
/** Guard timeout (ms) for deterministic background SWR probe completion waits. */
const SWR_CONDITION_TIMEOUT_MS = 2_000;

async function waitCondition(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  const deadline = performance.now() + SWR_CONDITION_TIMEOUT_MS;
  while (!(await check())) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function makeCodexAuth(accountId: string, email: string, tag: string): string {
  return JSON.stringify({
    auth_mode: "chatgpt",
    tokens: {
      access_token: ["sk", "swr", tag].join("-"),
      refresh_token: ["1//0g", tag].join("_"),
      account_id: accountId,
    },
    email,
  });
}

describe("B33 Hostd AccountRegistryManager: listAccounts SWR cache, single-flight & mutation fence", () => {
  test("returns cached snapshot in <50ms on fresh & stale SWR hits, coalesces storms to 1 probe, honors forceRefresh, and never races switchAccount", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "hp-b33-swr-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const codexHome = join(root, ".codex");
    mkdirSync(codexHome, { recursive: true, mode: 0o700 });

    let clock = BASE_CLOCK_MS;
    let probeCalls = 0;
    let probeCompleted = 0;
    let probeDelayMs = 0;
    let probeUsedPct = 30;
    const slowProbeRef: { release: (() => void) | null } = { release: null };

    const mgr = new AccountRegistryManager({
      vaultRoot: join(root, "vault"),
      homeDir: root,
      codexHome,
      platform: "linux",
      now: () => clock,
      sleep: async () => {},
      probeStandby: async () => {
        probeCalls += 1;
        try {
          if (probeDelayMs > 0) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, probeDelayMs);
              timer.unref?.();
              slowProbeRef.release = () => {
                clearTimeout(timer);
                resolve();
              };
            });
          }
          return {
            bars: [
              {
                provider: "openai",
                source: "codex",
                label: "5h",
                usedPct: probeUsedPct,
                windowMinutes: 300,
                resetAt: clock + 3_600_000,
              },
            ],
            expired: false,
          };
        } finally {
          probeCompleted += 1;
        }
      },
    });
    t.after(() => mgr.stop());

    // Capture 2 Codex accounts (A standby, B active)
    writeFileSync(join(codexHome, "auth.json"), makeCodexAuth("acct-a", "a@example.com", "a1"), { mode: 0o600 });
    const idA = (await mgr.captureCurrent("codex", "Alpha")).captured[0]!.id;
    writeFileSync(join(codexHome, "auth.json"), makeCodexAuth("acct-b", "b@example.com", "b1"), { mode: 0o600 });
    const idB = (await mgr.captureCurrent("codex", "Beta")).captured[0]!.id;

    // 1. Cold start warms cache
    const initial = await mgr.listAccounts({ provider: "codex" });
    assert.equal(initial.length, 2);
    assert.equal(probeCalls, 1);
    assert.equal(initial.find((a) => a.id === idA)?.primaryRemainPct, 70);

    // 2. Fresh cache hit (<30s): returns immediately in <50ms with 0 extra probes
    clock += 5_000;
    probeDelayMs = 220;
    const tFresh0 = performance.now();
    const freshHit = await mgr.listAccounts({ provider: "codex" });
    const freshElapsed = performance.now() - tFresh0;
    assert.equal(freshHit.length, 2);
    assert.equal(probeCalls, 1);
    assert.ok(freshElapsed < 50, `fresh cache hit must be <50ms (got ${freshElapsed.toFixed(1)}ms)`);

    // 3. Stale SWR hit (>180s) with slow 220ms probe + 8-call concurrent storm:
    //    must return cached snapshot in <50ms AND fire only 1 single-flight background probe!
    clock += 200_000;
    probeUsedPct = 55; // remaining = 45%
    const tStale0 = performance.now();
    const burst = await Promise.all(
      Array.from({ length: 8 }, () => mgr.listAccounts({ provider: "codex" })),
    );
    const staleElapsed = performance.now() - tStale0;
    assert.ok(staleElapsed < 50, `stale SWR burst must return cached snapshot in <50ms (got ${staleElapsed.toFixed(1)}ms)`);
    assert.equal(probeCalls, 2, "concurrent 8-call burst must coalesce into exactly 1 background probe");
    for (const rows of burst) {
      assert.equal(rows.length, 2);
      assert.equal(rows.find((a) => a.id === idA)?.primaryRemainPct, 70);
    }

    // Wait for background refresh to complete -> next fresh hit reflects updated 45% remaining!
    slowProbeRef.release?.();
    await waitCondition(async () => {
      if (probeCompleted < 2) return false;
      const rows = await mgr.listAccounts({ provider: "codex" });
      return rows.find((a) => a.id === idA)?.primaryRemainPct === 45;
    }, "background SWR cache update to 45%");
    const afterBg = await mgr.listAccounts({ provider: "codex" });
    assert.equal(afterBg.find((a) => a.id === idA)?.primaryRemainPct, 45);
    assert.equal(probeCalls, 2);

    // 4. forceRefresh: true MUST wait for live slow probe and return fresh result
    clock += 200_000;
    probeUsedPct = 10; // remaining = 90%
    probeDelayMs = 80;
    const tForce0 = performance.now();
    const forced = await mgr.listAccounts({ provider: "codex", forceRefresh: true });
    const forceElapsed = performance.now() - tForce0;
    assert.ok(forceElapsed >= 60, `forceRefresh must await live probe (got ${forceElapsed.toFixed(1)}ms)`);
    assert.equal(forced.find((a) => a.id === idA)?.primaryRemainPct, 90);
    assert.equal(probeCalls, 3);

    // 5. Race safety: switching active account while a slow background SWR refresh is in-flight
    //    must NEVER let the older background refresh overwrite the newly active account in cache!
    clock += 200_000;
    probeDelayMs = 250;
    probeUsedPct = 80;
    const staleBeforeSwitch = await mgr.listAccounts({ provider: "codex" });
    assert.equal(staleBeforeSwitch.find((a) => a.isActive)?.id, idB);

    const switched = await mgr.switchAccount("codex", idA);
    assert.equal(switched.ok, true);
    assert.equal(switched.activeAccountId, idA);

    // Let the superseded background refresh finish
    const beforeReleaseCompleted = probeCompleted;
    slowProbeRef.release?.();
    await waitCondition(() => probeCompleted > beforeReleaseCompleted, "superseded background probe completion");
    await new Promise<void>((resolve) => setImmediate(resolve));

    const afterSwitch = await mgr.listAccounts({ provider: "codex", sweepStandby: false });
    assert.equal(afterSwitch.find((a) => a.isActive)?.id, idA, "stale background SWR refresh must never clobber switched active account");
  });
});
