/**
 * Regression tests for T-073 hrp stability fixes:
 * 1) Persisting & hydrating SessionBindings launch receipts across hostd restart/upgrade
 *    eliminates UNBOUND_INSTANCE on writes while keeping spoofed/reused PTYs strictly blocked.
 * 2) HerdrDocCoalescer coalesces concurrent `herdr.doc.get` calls and falls back cleanly on timeout.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import type { HcTerminal } from "../src/hc.ts";
import { newLaunchGeneration } from "../src/hrpLaunch.ts";
import type { ProcessInfo } from "../src/ports.ts";
import { SessionBindings } from "../src/sessionBinding.ts";
import {
  HerdrDocCoalescer,
  loadPersistedLaunches,
  savePersistedLaunches,
} from "../src/sessionBindingPersistence.ts";

function makeLiveFixture() {
  const deviceId = "dev_local_1";
  const localId = "t9a1";
  const ptyPid = 4100;
  const agentPid = 4200;
  const callerPid = 4300;
  const createdMs = 1798500000000;
  const generation = newLaunchGeneration();

  const agent: Agent = {
    key: `${deviceId}/hc:${localId}`,
    deviceId,
    source: "hc",
    localId,
    harness: "antigravity",
    title: "Live Agent",
    cwd: "/workspace/demo",
    status: "working",
    isShell: false,
    programPid: agentPid,
    sessionKey: "antigravity:sess-1",
    updatedAt: createdMs,
  };
  const term: HcTerminal = {
    address: localId,
    pid: ptyPid,
    created_ms: createdMs,
    state: "running",
    foreground: { pid: agentPid, name: "antigravity" },
  };
  const processes = new Map<number, ProcessInfo>([
    [callerPid, { ppid: agentPid, name: "node" }],
    [agentPid, { ppid: ptyPid, name: "antigravity" }],
    [ptyPid, { ppid: 1, name: "zsh" }],
  ]);

  return { deviceId, localId, ptyPid, agentPid, callerPid, createdMs, generation, agent, term, processes };
}

describe("T-073 hrp restart persistence & herdr.doc.get coalescing", () => {
  test("hydrated launch receipts preserve writing:true across hostd restart while rejecting reused PTY", () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-hrp-persist-"));
    const file = join(dir, "hrp-launches.json");
    try {
      const fx = makeLiveFixture();
      const before = new SessionBindings(32, { onChange: (entries) => savePersistedLaunches(file, entries) });
      before.attach(fx.localId, fx.generation, fx.term);
      before.observe([fx.agent], new Map([[fx.localId, fx.term]]));

      // Verify 0600 file permissions on POSIX.
      if (process.platform !== "win32") {
        assert.equal(statSync(file).mode & 0o777, 0o600);
      }

      // Simulate fresh hostd process booting after upgrade.
      const after = new SessionBindings(32);
      const count = after.hydrateLaunches(loadPersistedLaunches(file));
      assert.equal(count, 1);

      // Live pane can immediately execute `writing: true` (`hrp agents tell/reply`) without UNBOUND_INSTANCE.
      const located = after.locate({
        hint: {
          terminal: fx.localId,
          generation: fx.generation,
          ptyOwner: String(fx.ptyPid),
          pid: fx.callerPid,
        },
        writing: true,
        deviceId: fx.deviceId,
        agents: [fx.agent],
        terminals: new Map([[fx.localId, fx.term]]),
        processes: fx.processes,
      });
      assert.equal(located.key, fx.agent.key);

      // Security invariant preserved: a reused PTY with a different created_ms still fails closed!
      const reusedTerm: HcTerminal = { ...fx.term, created_ms: fx.createdMs + 9999 };
      assert.throws(
        () =>
          after.locate({
            hint: {
              terminal: fx.localId,
              generation: fx.generation,
              ptyOwner: String(fx.ptyPid),
              pid: fx.callerPid,
            },
            writing: true,
            deviceId: fx.deviceId,
            agents: [fx.agent],
            terminals: new Map([[fx.localId, reusedTerm]]),
            processes: fx.processes,
          }),
        /UNBOUND_INSTANCE/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("HerdrDocCoalescer deduplicates concurrent calls and falls back to disk on live stall", async () => {
    const coalescer = new HerdrDocCoalescer<{ spaces: string[] }>(50);
    let liveCalls = 0;

    // 1. Coalesce 5 concurrent live reads into 1 single upstream call.
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        coalescer.get(
          async () => {
            liveCalls += 1;
            await new Promise((r) => setTimeout(r, 15));
            return { value: { spaces: ["s1"] }, version: 7 };
          },
          (v): v is { spaces: string[] } => Boolean(v && typeof v === "object" && Array.isArray((v as { spaces?: unknown }).spaces)),
          () => ({ value: { spaces: ["disk"] }, version: 1 }),
        ),
      ),
    );
    assert.equal(liveCalls, 1);
    for (const r of results) {
      assert.equal(r.version, 7);
      assert.deepEqual(r.value, { spaces: ["s1"] });
    }

    // 2. Hanging live read bounds cleanly to timeoutMs and falls back without 30s stall.
    const fallback = await coalescer.get(
      () => new Promise(() => {}),
      (v): v is { spaces: string[] } => Boolean(v && typeof v === "object" && Array.isArray((v as { spaces?: unknown }).spaces)),
      () => ({ value: { spaces: ["disk-fallback"] }, version: 8 }),
    );
    assert.equal(fallback.version, 8);
    assert.deepEqual(fallback.value, { spaces: ["disk-fallback"] });
  });
});
