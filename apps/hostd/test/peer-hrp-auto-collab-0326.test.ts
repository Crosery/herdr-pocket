/**
 * Regression, Property-Based, and Mutation-Hardening suite for:
 * 1. PeerTimeline persistence across hostd restarts (unbound deliveries no longer dropped)
 *    and CRLF/whitespace normalization so Agent peer messages never degrade to human bubbles.
 * 2. `hrp agents send` routing from a bound Agent via structured `peerCommand("tell", ...)`
 *    even without optional send flags (unless `--raw` is explicitly passed).
 * 3. Experimental default-on `experimental.hrpAutoCollab` auto-provisioning across
 *    `agents`, `claude`, `codex`, `gemini`, `dsh`, and `omp` while keeping `syncHrpSkill()`
 *    strictly opt-in and `SKILL.md <= 40` lines.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ConvEvent, PeerAgentRef, PeerDelivery } from "@herdr-pocket/protocol";
import { PeerTimeline, peerEnvelope } from "../src/peerTimeline.ts";
import {
  ensureExperimentalHrpCollabSkill,
  renderHrpSkillBundle,
  syncHrpSkill,
} from "../src/hrpSkill.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const CLI_SRC = readFileSync(join(THIS_DIR, "../src/cli.ts"), "utf8");

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makePeerDelivery(id: string, fromAgent: string): PeerDelivery {
  return {
    id,
    alias: "PM Designer",
    sender: {
      agent: fromAgent,
      sessionKey: "agy:t4jm",
    },
  };
}

describe("PeerTimeline durability & CRLF normalization regression", () => {
  test("unbound peer delivery persists across hostd restart and binds on subsequent CRLF-padded user_message", async () => {
    const dir = mkdtempSync(join(tmpdir(), "herdr-peer-restart-"));
    try {
      const storePath = join(dir, "peer-timeline.json");
      const recipient: PeerAgentRef = { agent: "dev-mac/hc:t4gw", sessionKey: "codex:t4gw" };
      const body = "Please review quota pill layout\nline 2";
      const envelope = peerEnvelope("msg-restart-1", "dev-mac/hc:t4jm", body);

      const first = new PeerTimeline();
      await first.load(storePath);
      first.record(makePeerDelivery("msg-restart-1", "dev-mac/hc:t4jm"), recipient, envelope);
      await first.flush();

      // Simulate daemon restart: load into a fresh PeerTimeline instance.
      const restarted = new PeerTimeline();
      await restarted.load(storePath);
      const ev: ConvEvent = {
        id: "u1",
        session: "codex:t4gw",
        ts: 1_700_000_005_000,
        kind: "user_message",
        text: `  ${envelope}   \r\n`,
      };
      const projected = restarted.project(ev, recipient);
      assert.equal(projected.kind, "system");
      assert.equal(projected.subtype, "peer");
      assert.equal(projected.peer?.id, "msg-restart-1");
      assert.equal(projected.peer?.sender.agent, "dev-mac/hc:t4jm");
      assert.equal(projected.text, body);

      // Duplicate raw paste after binding MUST stay user_message (anti-spoofing invariant).
      const dup: ConvEvent = {
        id: "u2",
        session: "codex:t4gw",
        ts: 1_700_000_009_000,
        kind: "user_message",
        text: envelope,
      };
      const projectedDup = restarted.project(dup, recipient);
      assert.equal(projectedDup.kind, "user_message");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("250-case Property-Based test: restart + CRLF/whitespace + Unicode envelopes always bind cleanly once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "herdr-peer-pbt-"));
    try {
      const rand = mulberry32(0x7ee70326);
      const storePath = join(dir, "peer-timeline.json");
      const payloads = [
        "多窗口额度 5h + 周额度",
        "Markdown **bold** and `code`\n| A | B |\n|---|---|\n| 1 | 2 |",
        'JSON-like {"k": [1,2,3]}',
        "Line A\n\nLine B\nLine C",
      ];

      const tl1 = new PeerTimeline();
      await tl1.load(storePath);
      const records: Array<{ id: string; text: string; envelope: string; recipient: PeerAgentRef }> = [];

      for (let i = 0; i < 250; i++) {
        const msgId = `pbt-msg-${i}`;
        const text = `${payloads[i % payloads.length]!} #${Math.floor(rand() * 100000)}`;
        const envelope = peerEnvelope(msgId, "dev-mac/hc:sender", text);
        const recipient: PeerAgentRef = { agent: `dev-mac/hc:recv-${i % 5}`, sessionKey: `sess-${i % 5}` };
        tl1.record(makePeerDelivery(msgId, "dev-mac/hc:sender"), recipient, envelope);
        records.push({ id: msgId, text, envelope, recipient });
      }
      await tl1.flush();

      // Reload into brand-new instance simulating restart
      const tl2 = new PeerTimeline();
      await tl2.load(storePath);

      for (let i = 0; i < records.length; i++) {
        const rec = records[i]!;
        const prefixPad = rand() > 0.5 ? "  " : "";
        const suffixPad = rand() > 0.5 ? "\r\n  " : "\n";
        const transformed = tl2.project(
          {
            id: `ev-${i}`,
            session: rec.recipient.sessionKey!,
            ts: 1_700_100_000_500 + i * 1000,
            kind: "user_message",
            text: `${prefixPad}${rec.envelope}${suffixPad}`,
          },
          rec.recipient,
        );
        assert.equal(transformed.kind, "system", `PBT case ${i} failed to bind`);
        assert.equal(transformed.subtype, "peer", `PBT case ${i} missing subtype peer`);
        assert.equal(transformed.text, rec.text, `PBT case ${i} altered peer text`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("hrp agents send bound-agent peer routing regression", () => {
  test("cli.ts routes flagless bound-agent `hrp agents send` through peerCommand('tell') unless --raw is set", () => {
    assert.match(
      CLI_SRC,
      /if\s*\(hasPeerSelf\s*&&\s*!hasRawSendFlag\(sendArgs\)\s*&&\s*!hasHelpFlag\(sendArgs\)\)\s*\{\s*return\s+peerCommand\("tell",\s*sendArgs,\s*leadingFlags\);/,
      "bound-agent `hrp agents send` must route via peerCommand('tell') even without send flags",
    );
  });
});

describe("Experimental HRP Auto-Collab skill provisioning", () => {
  test("SKILL.md remains <= 40 lines, documents in-instance vs cross-boundary Atma CLI, and preserves trigger guardrails", () => {
    const bundle = renderHrpSkillBundle({ plugins: [] });
    assert.ok(bundle.lines <= 40, `SKILL.md exceeded 40 lines: ${bundle.lines}`);
    assert.match(bundle.skillMd, /In-instance/i);
    assert.match(bundle.skillMd, /Cross-boundary/i);
    assert.match(bundle.skillMd, /atma where/);
    assert.match(bundle.skillMd, /atma agents tell/);
    assert.match(bundle.skillMd, /Do NOT trigger for general coding/i);
  });

  test("ensureExperimentalHrpCollabSkill auto-provisions detected harnesses including dsh & omp when enabled (default), skips when false, and keeps syncHrpSkill opt-in", () => {
    const dir = mkdtempSync(join(tmpdir(), "herdr-exp-hrp-"));
    try {
      const homeDir = join(dir, "home");
      const cfgPath = join(dir, "config.json");
      mkdirSync(join(homeDir, ".claude"), { recursive: true });
      mkdirSync(join(homeDir, ".codex"), { recursive: true });
      mkdirSync(join(homeDir, ".gemini"), { recursive: true });
      mkdirSync(join(homeDir, ".dsh"), { recursive: true });
      mkdirSync(join(homeDir, ".omp"), { recursive: true });

      // 1. syncHrpSkill MUST remain strictly opt-in on empty home
      const optInSync = syncHrpSkill({ homeDir, configPath: cfgPath, plugins: [] });
      assert.equal(optInSync.syncedCount, 0);
      assert.equal(existsSync(join(homeDir, ".claude/skills/atma/SKILL.md")), false);

      // 2. Default config (missing experimental key) => experimental.hrpAutoCollab = true => auto-provisions all detected targets
      writeFileSync(cfgPath, "{}\n", "utf8");
      const auto1 = ensureExperimentalHrpCollabSkill({ homeDir, configPath: cfgPath, plugins: [] });
      assert.equal(auto1.enabled, true);
      assert.ok(auto1.updatedCount >= 6, `expected >=6 targets updated, got ${auto1.updatedCount}`);
      assert.ok(auto1.installedTargets.includes("dsh"));
      assert.ok(auto1.installedTargets.includes("omp"));
      assert.equal(existsSync(join(homeDir, ".claude/skills/atma/SKILL.md")), true);
      assert.equal(existsSync(join(homeDir, ".codex/skills/atma/SKILL.md")), true);
      assert.equal(existsSync(join(homeDir, ".gemini/skills/atma/SKILL.md")), true);
      assert.equal(existsSync(join(homeDir, ".agents/skills/atma/SKILL.md")), true);
      assert.equal(existsSync(join(homeDir, ".dsh/skills/atma/SKILL.md")), true);
      assert.equal(existsSync(join(homeDir, ".omp/agent/skills/atma/SKILL.md")), true);

      // 3. Second call is idempotent (0 writes)
      const auto2 = ensureExperimentalHrpCollabSkill({ homeDir, configPath: cfgPath, plugins: [] });
      assert.equal(auto2.enabled, true);
      assert.equal(auto2.updatedCount, 0);

      // 4. Explicit opt-out (`experimental.hrpAutoCollab: false`) does zero writes
      const homeOff = join(dir, "home-off");
      mkdirSync(join(homeOff, ".dsh"), { recursive: true });
      const cfgOff = join(dir, "config-off.json");
      writeFileSync(cfgOff, JSON.stringify({ experimental: { hrpAutoCollab: false } }), "utf8");
      const offRes = ensureExperimentalHrpCollabSkill({ homeDir: homeOff, configPath: cfgOff, plugins: [] });
      assert.equal(offRes.enabled, false);
      assert.equal(offRes.updatedCount, 0);
      assert.equal(existsSync(join(homeOff, ".claude/skills/atma/SKILL.md")), false);
      assert.equal(existsSync(join(homeOff, ".dsh/skills/atma/SKILL.md")), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
