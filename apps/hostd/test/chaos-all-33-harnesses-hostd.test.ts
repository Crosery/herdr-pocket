import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  HARNESS_REGISTRY,
  UNIFLO_HARNESS_IDS,
  agentProgram,
  isOtherProgram,
  type Agent,
} from "@herdr-pocket/protocol";
import { LAUNCHERS } from "../src/create.ts";
import { HcAdapter, detectScreenInteraction, type HcTerminal } from "../src/hc.ts";
import { clearModelsCacheForTest, getAgentModels } from "../src/models.ts";
import { buildFallbackResumeArgv } from "../src/sessionRestore.ts";
import { scanAgentSlashCommands } from "../src/slash.ts";
import { UnifloAdapter, cleanEvent, harnessId, type UnifloSession } from "../src/uniflo.ts";

function makeRng(seed0: number) {
  let s = seed0 >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

describe("CHAOS-HOSTD-33: Destructive 100-agent 33-harness simultaneous fleet storm & terminal-switching torture", () => {
  test("processes 500 chaotic fleet ticks across all 33 Uniflo harnesses + mcode + shells with zero mis-matches or leaks", () => {
    const rand = makeRng(0x33c0de);
    const u = new UnifloAdapter("http://127.0.0.1:1");
    const now = Date.now();

    // Build 99 live agents (3 per each of the 33 Uniflo harnesses using mixed aliases, wrappers & raw IDs) + 10 shells/cmds
    interface SimSlot {
      address: string;
      canonicalId: string;
      pid: number;
      cwd: string;
      hasNativeStatus: boolean;
      isShell: boolean;
      argv: string[];
      fgArgv: string[];
      prevProgram: string | null;
      switches: number;
    }

    const slots: SimSlot[] = [];
    let pidSeq = 20_000;
    for (let hIdx = 0; hIdx < UNIFLO_HARNESS_IDS.length; hIdx += 1) {
      const id = UNIFLO_HARNESS_IDS[hIdx]!;
      const entry = HARNESS_REGISTRY.find((e) => e.id === id)!;
      for (let copy = 0; copy < 3; copy += 1) {
        const pid = pidSeq++;
        const cwd = `/work/${id}/repo-${copy}`;
        const hasNativeStatus = copy === 0 && (id === "claude" || id === "codex" || id === "antigravity" || id === "omp");
        const fgArgv =
          id === "minimax" && copy === 0
            ? ["/Users/demo/.hermes/node/bin/node", "/Users/demo/.minimax-code/releases/0.4.12/lib/node_modules/@minimax-ai/code/cli.js"]
            : id === "minimax" && copy === 1
              ? ["/Users/demo/.minimax-code/releases/0.4.12/.mcode-launcher"]
              : id === "minimax"
                ? ["mcode"]
                : copy === 1 && entry.aliases.length > 0
                  ? [entry.aliases[0]!]
                  : [entry.primaryBin];
        slots.push({
          address: `t-${id}-${copy}`,
          canonicalId: id,
          pid,
          cwd,
          hasNativeStatus,
          isShell: false,
          argv: ["/bin/zsh"],
          fgArgv,
          prevProgram: null,
          switches: 0,
        });
      }
    }
    // Add 10 noisy plain shells / ordinary foreground commands (git, vim, node server.js)
    const noisyCmds = [["zsh"], ["bash"], ["git", "status"], ["vim", "a.ts"], ["/Users/demo/.hermes/node/bin/node", "server.js"]];
    for (let i = 0; i < 10; i += 1) {
      slots.push({
        address: `t-shell-${i}`,
        canonicalId: "shell",
        pid: pidSeq++,
        cwd: `/work/shell-${i}`,
        hasNativeStatus: false,
        isShell: true,
        argv: ["/bin/zsh"],
        fgArgv: noisyCmds[i % noisyCmds.length]!,
        prevProgram: null,
        switches: 0,
      });
    }

    const t0 = performance.now();
    let totalProgramSwitchesDetected = 0;
    let totalUnifloWorkPromotions = 0;

    for (let tick = 0; tick < 500; tick += 1) {
      const sessions: UnifloSession[] = [];
      const agents: Agent[] = [];
      const pids = new Map<string, number | undefined>();
      const hints = new Map<string, string>();
      const created = new Map<string, number>();
      const statusMsgs = new Map<string, string>();
      const noNativeStatus = new Set<string>();

      // Randomly mutate 10 slots per tick (exit to shell, switch to another harness like mcode <-> codex <-> mimo, flip work/idle)
      for (let m = 0; m < 10; m += 1) {
        const slot = slots[Math.floor(rand() * 99)]!;
        const action = Math.floor(rand() * 4);
        if (action === 0) {
          // Exit agent -> bare shell
          slot.isShell = true;
          slot.fgArgv = ["zsh"];
          slot.hasNativeStatus = false;
          slot.pid = pidSeq++;
        } else if (action === 1) {
          // Relaunch into a DIFFERENT random Uniflo harness (testing full cross-harness terminal switch!)
          const nextId = UNIFLO_HARNESS_IDS[Math.floor(rand() * UNIFLO_HARNESS_IDS.length)]!;
          const nextEntry = HARNESS_REGISTRY.find((e) => e.id === nextId)!;
          slot.isShell = false;
          slot.canonicalId = nextId;
          slot.pid = pidSeq++;
          slot.hasNativeStatus = rand() < 0.35;
          slot.fgArgv =
            nextId === "minimax"
              ? ["/Users/demo/.hermes/node/bin/node", "/Users/demo/.minimax-code/releases/0.4.12/lib/node_modules/@minimax-ai/code/cli.js"]
              : [nextEntry.primaryBin];
        }
      }

      for (const slot of slots) {
        const isWorkingInUniflo = !slot.isShell && (tick + slot.pid) % 3 === 0;
        const term: HcTerminal = {
          address: slot.address,
          argv: slot.argv,
          cwd: slot.cwd,
          created_ms: now - 60_000,
          foreground: { argv: slot.fgArgv, cwd: slot.cwd, pid: slot.pid },
          ...(slot.hasNativeStatus && !slot.isShell
            ? { status: { app: slot.canonicalId, state: "idle" } }
            : {}),
        };
        const a = HcAdapter.toAgent(term, "dev-chaos");
        if (slot.isShell) {
          assert.equal(a.programPid, undefined, `shell/cmd ${slot.fgArgv.join(" ")} must never get programPid`);
        } else {
          assert.equal(harnessId(a.harness), slot.canonicalId, `tick ${tick} ${a.harness} -> ${slot.canonicalId}`);
          assert.equal(a.programPid, slot.pid, `recognized harness ${slot.canonicalId} must publish programPid`);
          if (!term.status) noNativeStatus.add(a.key);
          sessions.push({
            key: `${slot.canonicalId}:s-${slot.pid}`,
            harness: slot.canonicalId,
            cwd: slot.cwd,
            title: `Task ${slot.canonicalId}`,
            model: slot.canonicalId === "minimax" ? "MiniMax-M3" : `${slot.canonicalId}-model`,
            status: isWorkingInUniflo ? "work" : "idle",
            pid: slot.pid,
            started_at: now - 10_000,
            updated_at: now + tick,
            usage: { input: 1000, output: 500, cache_read: 4000, last_context_tokens: 12000, context_limit: 1_000_000, cost_usd: 0.05 },
          });
        }
        pids.set(a.key, slot.pid);
        created.set(a.key, now - 60_000);
        agents.push(a);
      }

      u.sessions = sessions;
      const enriched = u.enrich(agents, pids, hints, created, statusMsgs, noNativeStatus);
      for (let i = 0; i < enriched.length; i += 1) {
        const a = enriched[i]!;
        const slot = slots[i]!;
        const prog = agentProgram(a);
        if (slot.prevProgram && isOtherProgram(slot.prevProgram, prog)) {
          totalProgramSwitchesDetected += 1;
        }
        slot.prevProgram = prog;

        if (slot.isShell) {
          assert.equal(a.sessionKey, undefined, "shell/cmd must never attach an agent session");
        } else {
          assert.equal(a.sessionKey, `${slot.canonicalId}:s-${slot.pid}`, `tick ${tick}: exact PID match failed for ${slot.canonicalId}`);
          assert.equal(a.cacheHitPct, 80);
          const expectedWork = (tick + slot.pid) % 3 === 0;
          if (!slot.hasNativeStatus && expectedWork) {
            assert.equal(a.status, "working", `unhooked ${slot.canonicalId} must promote to working`);
            totalUnifloWorkPromotions += 1;
          } else if (slot.hasNativeStatus) {
            assert.equal(a.status, "idle", "native hc status must never be overwritten by Uniflo");
          }
        }
      }
    }

    const elapsedMs = performance.now() - t0;
    assert.ok(totalProgramSwitchesDetected > 500, `expected >500 program transitions, got ${totalProgramSwitchesDetected}`);
    assert.ok(totalUnifloWorkPromotions > 500, `expected >500 Uniflo live work promotions, got ${totalUnifloWorkPromotions}`);
    assert.ok(elapsedMs < 3_500, `500 ticks × 109 agents took ${elapsedMs.toFixed(1)}ms (budget <3500ms)`);
  });

  test("mcode config.yaml secret redaction, launcher/resume/slash scan & interactive screen Ask detection across harnesses", async () => {
    clearModelsCacheForTest();
    const fakeHome = mkdtempSync(join(tmpdir(), "hp-mcode-chaos-"));
    try {
      mkdirSync(join(fakeHome, ".minimax", "skills", "video-check"), { recursive: true });
      writeFileSync(
        join(fakeHome, ".minimax", "skills", "video-check", "SKILL.md"),
        "---\ndescription: Inspect generated videos\n---\nBody",
      );
      writeFileSync(
        join(fakeHome, ".minimax", "config.yaml"),
        [
          "logLevel: info",
          "defaultModel: minimax/MiniMax-M3.1-Flash-Preview",
          "defaultModelThinking: high",
          "provider:",
          "  apiKey: SUPER_SECRET_KEY_NEVER_LEAK",
          "  token: ANOTHER_SECRET_TOKEN",
        ].join("\n"),
      );
      mkdirSync(join(fakeHome, ".config", "mimocode"), { recursive: true });
      writeFileSync(
        join(fakeHome, ".config", "mimocode", "mimocode.jsonc"),
        '{ "model": "mimo-v2.6-pro", "apiKey": "SECRET_MIMO_KEY" }',
      );

      // 1. Models resolution for `mcode` picks up non-secret model & thinking and NEVER leaks secrets
      const mcodeModels = await getAgentModels(
        {
          key: "dev/hc:t1",
          deviceId: "dev",
          source: "hc",
          localId: "t1",
          harness: "mcode",
          status: "idle",
          isShell: false,
          updatedAt: Date.now(),
        },
        { homeDir: fakeHome },
      );
      const serialized = JSON.stringify(mcodeModels);
      assert.ok(!serialized.includes("SUPER_SECRET_KEY_NEVER_LEAK"));
      assert.ok(!serialized.includes("ANOTHER_SECRET_TOKEN"));
      assert.ok(!serialized.includes("SECRET_MIMO_KEY"));
      assert.equal(mcodeModels.currentThinking, "high");
      assert.ok(mcodeModels.models.some((m) => m.id === "minimax/MiniMax-M3.1-Flash-Preview"));

      // 2. Slash skill scan for `mcode` scans ~/.minimax/skills!
      const mcodeSlash = await scanAgentSlashCommands("mcode", undefined, fakeHome);
      assert.ok(mcodeSlash.some((s) => s.name === "/video-check"));

      // 3. Screen interaction detection for MiniMax Code / MiMo Code / Claude / DSH approval & Ask menus
      const mcodeAskScreen = [
        "MiniMax Code · MiniMax-M3.1-Flash-Preview",
        "╭──────────────────────────────────────────╮",
        "│ Do you want to allow this command?       │",
        "│ $ pnpm verify:fast                       │",
        "│ ❯ 1. Allow once                          │",
        "│   2. Allow always                        │",
        "│   3. Deny (esc)                          │",
        "╰──────────────────────────────────────────╯",
      ].join("\n");
      const inter = detectScreenInteraction(mcodeAskScreen, { harness: "mcode" });
      assert.equal(inter?.kind, "permission");
      assert.equal(inter?.choices?.length, 3);

      // 4. All resumable Uniflo harnesses build safe fallback argv & reject shell injection
      for (const [h, sid, bin] of [
        ["mcode", "mvs_10d4ac657a8a44d5", "mcode"],
        ["minimax", "mvs_10d4ac657a8a44d5", "mcode"],
        ["mimo", "ses_10d4ac657a8a44d5", "mimo"],
        ["qoder", "aa57d4a1-6110-4a9a-b211", "qodercli"],
        ["qwen", "23cc2d9a-5045-4fd8-9a43", "qwen"],
        ["workbuddy", "caefef2f-9355-4d81-a105", "workbuddy"],
        ["codebuddy", "01a218a1-ff22-7a1b-a1f5", "codebuddy"],
        ["hermes", "07797afb-20dc-4316-8638", "hermes"],
        ["factory", "a388e5dc-ae9d-4a7e-b9b5", "droid"],
        ["cursor", "f4cc8472-3764-4a97-bc6a", "cursor-agent"],
        ["grok", "01a1581c-e42b-76d2-b043", "grok"],
        ["kimi", "session_398c3cde-1989", "kimi"],
        ["prime", "01a1f712-bcbd-72d6-953d", "prime"],
        ["kilo", "ses_dd9d90272ffebOQMCweid", "kilo"],
        ["pi", "01a22624-babe-759d-b43b", "pi"],
      ] as const) {
        const argv = buildFallbackResumeArgv({ harness: h, sessionId: sid });
        assert.equal(argv?.[0], bin, `resume bin for ${h}`);
        assert.equal(buildFallbackResumeArgv({ harness: h, sessionId: `${sid};rm -rf /` }), null);
      }

      // 5. All installed CLI harnesses exist in LAUNCHERS
      for (const expectedLauncher of ["minimax", "mimocode", "dsh", "grok", "zcode", "workbuddy", "commandcode", "reasonix", "prime", "crosery"]) {
        assert.ok(LAUNCHERS.some((l) => l.id === expectedLauncher), `missing launcher ${expectedLauncher}`);
      }

      // 6. Synthetic noise cleaning
      assert.equal(cleanEvent({ id: "n1", session: "mimocode:1", ts: 1, kind: "user_message", text: "[desktop-send]", synthetic: true } as any), null);
      assert.equal(cleanEvent({ id: "n2", session: "mimocode:1", ts: 1, kind: "user_message", text: "", synthetic: true } as any), null);
    } finally {
      clearModelsCacheForTest();
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});
