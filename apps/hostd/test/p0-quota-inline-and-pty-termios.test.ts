import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { WebSocketServer } from "ws";
import { aggregateMultiHostQuotas, evaluateQuotaAlerts } from "@herdr-pocket/protocol";
import { interactiveAgentPtyArgv } from "../src/agentPty.ts";
import {
  HcAdapter,
  detectScreenInlineQuotaError,
  detectScreenInteraction,
  hasIdleComposerScreen,
  isFalseAntigravityWorkingState,
  isFalseWorkingCandidateHarness,
  isFalseWorkingState,
  redactInlineQuotaText,
  type HcTerminal,
} from "../src/hc.ts";
import { Host } from "../src/host.ts";
import {
  buildManualShellTtyReseedCommand,
  buildZshTtyctlEnv,
  detectTuiToShellTransition,
  prepareZshTtyctlZdotdir,
  sanitizeReturnedShellPtyTermios,
} from "../src/ptyTermios.ts";
import {
  parseAgyUsageJson,
  parseOmpUsageReport,
  reconcileQuotaAccountsWithLiveBars,
} from "../src/usage.ts";
import { Screen } from "../src/vt.ts";

const IMAGE_11_AGY_QUOTA_SCREEN = [
  "• 两个实时监控（tavern-obs 从 seq=384、孟总飞书 webhook）均保持常驻待命。",
  "",
  "▲ You've reached your Google AI Ultra quota limit. Resets Dec 25 at 11:25 AM.",
  "Add AI credits:",
  "https://antigravity.google/g1-credits?utm_source=antigravity&utm_medium=web&",
  "utm_campaign=argon_insufficient_credits_add_credits&email=alice.dev%40example.com",
  "Error ID: d9cf13c2-898c-4a3b-8536-2c621e2a7415-2230",
  "",
  "> /credits",
  "  L  Opening the AI credits page in your browser. If it doesn't open, visit:",
  "     https://antigravity.google/g1-credits?utm_source=antigravity&utm_medium=web&",
  "     utm_campaign=argon_insufficient_credits_add_credits&email=alice.dev%40example.com",
  "",
  "──────────────────────────────────────────────────────────────",
  ">",
  "──────────────────────────────────────────────────────────────",
  "● Swarm(多场景防复发开发、stage-sd...)  Done · 78 posts · alt+s board · alt+x dismiss",
  "● [15:21:46] python3 -u /workspace/demo/watch.py running",
].join("\n");

describe("P0 Bug A1: Cross-harness inline quota / rate-limit detection & anti-false-positive guards", () => {
  test("detects exact image-11.png Antigravity quota exhaustion above idle composer + /credits + Swarm footer, extracts reset time, redacts email, and prevents auth/permission misclassification", () => {
    const err = detectScreenInlineQuotaError(IMAGE_11_AGY_QUOTA_SCREEN, { harness: "antigravity" });
    assert.ok(err, "must detect image-11.png Google AI Ultra quota exhaustion");
    assert.equal(err.kind, "quota");
    assert.equal(err.providerHint, "Google AI Ultra");
    assert.equal(err.resetText, "Dec 25 at 11:25 AM");
    assert.match(err.statusNote, /Google AI Ultra/);
    assert.match(err.statusNote, /Dec 25 at 11:25 AM/);
    assert.equal(err.statusNote.includes("alice.dev"), false, "must redact email from statusNote");
    assert.equal(err.headline.includes("alice.dev"), false, "must redact email from headline");

    // Must never be misclassified as an interactive y/n or auth modal
    assert.equal(detectScreenInteraction(IMAGE_11_AGY_QUOTA_SCREEN, { harness: "antigravity" }), null);
  });

  test("detects inline quota / rate-limit / credit exhaustion across Claude, Codex, Gemini, Kimi, WorkBuddy, CodeBuddy, OMP", () => {
    const cases: Array<{ name: string; harness: string; screen: string; kind: "quota" | "rate_limit" | "credits"; resetRe?: RegExp }> = [
      {
        name: "Claude hit your limit",
        harness: "claude-code",
        kind: "quota",
        resetRe: /3pm/i,
        screen: [
          "You've hit your limit · resets 3pm (Asia/Shanghai)",
          "────────────────────────────────────────────────",
          "❯",
          "────────────────────────────────────────────────",
          "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
        ].join("\n"),
      },
      {
        name: "Claude out of extra usage",
        harness: "claude-code",
        kind: "quota",
        screen: [
          "You're out of extra usage. Weekly limit reached.",
          "❯",
          "? for shortcuts",
        ].join("\n"),
      },
      {
        name: "Codex usage limit",
        harness: "codex",
        kind: "quota",
        resetRe: /18:00 UTC/,
        screen: [
          "You've hit your usage limit. Upgrade to Pro or try again at 18:00 UTC.",
          "▌ Ask Codex anything...",
        ].join("\n"),
      },
      {
        name: "Gemini CLI quota exceeded",
        harness: "gemini",
        kind: "quota",
        resetRe: /45m/,
        screen: [
          "Error: Quota exceeded (RESOURCE_EXHAUSTED). Your quota will reset after 45m.",
          ">",
          "24% context left",
        ].join("\n"),
      },
      {
        name: "Kimi HTTP 429 rate limit",
        harness: "kimi",
        kind: "rate_limit",
        screen: [
          "API Error: 429 Too Many Requests - rate limit exceeded",
          "❯",
        ].join("\n"),
      },
      {
        name: "WorkBuddy insufficient credits",
        harness: "workbuddy",
        kind: "credits",
        screen: [
          "Error: Insufficient credits to complete this request.",
          ">",
        ].join("\n"),
      },
      {
        name: "CodeBuddy Chinese quota exhausted",
        harness: "codebuddy",
        kind: "quota",
        resetRe: /明日 00:00/,
        screen: [
          "✕ 当前账号额度已耗尽，将于 明日 00:00 重置。",
          "❯",
        ].join("\n"),
      },
      {
        name: "OMP 429 rate limit",
        harness: "omp",
        kind: "rate_limit",
        screen: [
          "Error: HTTP 429 rate limit reached, try again in 2m.",
          "────────────────────────────────────────────────",
          ">",
          "π > idle",
        ].join("\n"),
      },
    ];

    for (const c of cases) {
      const res = detectScreenInlineQuotaError(c.screen, { harness: c.harness });
      assert.ok(res, `expected detection for ${c.name}`);
      assert.equal(res.kind, c.kind, `expected kind=${c.kind} for ${c.name}`);
      if (c.resetRe) {
        assert.match(res.resetText ?? "", c.resetRe, `expected reset time extraction for ${c.name}`);
      }
    }
  });

  test("strictly rejects false positives: fenced code, diffs, quoted/test prose, superseded historical scrollback, active spinners, and viewer subscreens", () => {
    const fencedCode = [
      "Here is the test fixture:",
      "```ts",
      "▲ You've reached your Google AI Ultra quota limit. Resets Dec 25 at 11:25 AM.",
      "```",
      "────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────",
      "Gemini 4 Neon · 20% ctx · idle",
    ].join("\n");
    assert.equal(detectScreenInlineQuotaError(fencedCode, { harness: "antigravity" }), null);

    const diffOutput = [
      "@@ -10,2 +10,3 @@",
      "+ You've reached your Google AI Ultra quota limit.",
      "- You've hit your usage limit.",
      ">",
      "Gemini 4 Neon · 20% ctx · idle",
    ].join("\n");
    assert.equal(detectScreenInlineQuotaError(diffOutput, { harness: "antigravity" }), null);

    const quotedDiscussion = [
      "我修复了 `You've reached your Google AI Ultra quota limit` 和 \"429 rate limit\" 的检测逻辑。",
      "• 修复 Google AI Ultra quota limit 和 insufficient credits 的误判测试用例",
      "assert.match(err, /Quota exceeded/);",
      "────────────────────────────────────────────────",
      "❯",
      "────────────────────────────────────────────────",
      "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
    ].join("\n");
    assert.equal(detectScreenInlineQuotaError(quotedDiscussion, { harness: "claude-code" }), null);

    const supersededHistoricalError = [
      "▲ You've reached your Google AI Ultra quota limit. Resets Dec 25 at 11:25 AM.",
      "> continue after adding credits",
      "All checks are now passing cleanly.",
      "Updated the router, ran 42 unit tests, and verified build output.",
      "Ready for your next instruction.",
      "────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────",
      "Gemini 4 Neon · 25% ctx · idle",
    ].join("\n");
    assert.equal(detectScreenInlineQuotaError(supersededHistoricalError, { harness: "antigravity" }), null);

    const activeSpinnerAfterOldError = [
      "Error: HTTP 429 Too Many Requests",
      "⣯ Retrying request (esc to interrupt)",
      "────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────",
      "Gemini 4 Neon · 25% ctx · workin",
    ].join("\n");
    assert.equal(detectScreenInlineQuotaError(activeSpinnerAfterOldError, { harness: "antigravity" }), null);

    const swarmViewer = [
      "Swarm board",
      "▲ You've reached your Google AI Ultra quota limit.",
      "tab switch pane · esc back",
    ].join("\n");
    assert.equal(detectScreenInlineQuotaError(swarmViewer, { harness: "antigravity" }), null);

    // P0-2(a): Technical prose explanations in English/Chinese MUST NEVER false-positive!
    const english429Prose = [
      "HTTP 429 Too Many Requests means the client sent too many requests in a given amount of time.",
      "────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────",
      "Gemini 4 Neon · 25% ctx · idle",
    ].join("\n");
    assert.equal(detectScreenInlineQuotaError(english429Prose, { harness: "antigravity" }), null);

    const chinese429Prose = [
      "请求过于频繁时服务端会返回 429，建议增加指数退避重试。",
      "────────────────────────────────────────────────",
      "❯",
      "────────────────────────────────────────────────",
      "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
    ].join("\n");
    assert.equal(detectScreenInlineQuotaError(chinese429Prose, { harness: "claude-code" }), null);

    const quotaResponsesProse = [
      "Quota exceeded responses should trigger exponential backoff or fallback to another provider.",
      "────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────",
      "Gemini 4 Neon · 25% ctx · idle",
    ].join("\n");
    assert.equal(detectScreenInlineQuotaError(quotaResponsesProse, { harness: "antigravity" }), null);

    // P0-2(c): Codex new user turn starting with `▌` MUST supersede older historical Codex usage limit!
    const codexRecoveredAfterUserTurn = [
      "■ You've hit your usage limit. Try again in 2 hours.",
      "▌ switch model and continue implementing the router",
      "Done — router updated and all tests pass.",
      "▌ ",
      "  gpt-5.4 · 88% left",
    ].join("\n");
    assert.equal(detectScreenInlineQuotaError(codexRecoveredAfterUserTurn, { harness: "codex" }), null);
  });

  test("P0-2(b): detects raw JSON API quota/rate-limit error bodies while still rejecting quoted prose and JS code", () => {
    const openaiJsonErr = [
      'Error: {"error": {"code": "insufficient_quota", "message": "You exceeded your current quota, please check your plan and billing details."}}',
      ">",
    ].join("\n");
    const detectedOpenAi = detectScreenInlineQuotaError(openaiJsonErr, { harness: "codex" });
    assert.ok(detectedOpenAi, "must detect Error: {\"error\": {\"code\": \"insufficient_quota\", ...}}");
    assert.equal(detectedOpenAi.kind, "quota");
    assert.match(detectedOpenAi.headline, /exceeded your current quota/i);

    const anthropicJsonErr = [
      'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limit exceeded for your organization."}}',
      "❯",
    ].join("\n");
    const detectedAnthropic = detectScreenInlineQuotaError(anthropicJsonErr, { harness: "claude-code" });
    assert.ok(detectedAnthropic, "must detect Anthropic JSON 429 error");
    assert.equal(detectedAnthropic.kind, "rate_limit");

    const bareJsonErr = [
      '{"error":{"code":"insufficient_quota","message":"You exceeded your current quota."}}',
      ">",
    ].join("\n");
    const detectedBare = detectScreenInlineQuotaError(bareJsonErr, { harness: "omp" });
    assert.ok(detectedBare, "must detect standalone JSON quota error");
    assert.equal(detectedBare.kind, "quota");

    // Quoted prose & JS code mentioning insufficient_quota must STILL be rejected!
    const quotedProse = [
      'The upstream API returned "insufficient_quota" during our load verification.',
      ">",
    ].join("\n");
    assert.equal(detectScreenInlineQuotaError(quotedProse, { harness: "codex" }), null);

    const jsCodeSnippet = [
      'const sample = \'{"error": {"code": "insufficient_quota"}}\';',
      ">",
    ].join("\n");
    assert.equal(detectScreenInlineQuotaError(jsCodeSnippet, { harness: "codex" }), null);
  });

  test("P1-3: redactInlineQuotaText and detectScreenInlineQuotaError scrub API keys, Bearer tokens, JWTs, GitHub/Slack tokens, and emails", () => {
    // Construct synthetic token shapes dynamically so static secret scanners never see raw credential literals.
    const synthSk = ["sk", "1234567890abcdef123456"].join("-");
    const synthSkProj = ["sk", "proj", "AbCdEf1234567890XyZ"].join("-");
    const synthSkAnt = ["sk", "ant", "api03", "FakeAnthropicKey123456"].join("-");
    const synthGoogle = ["AIza", "SyFakeKeyExample1234567890ABCDEFG"].join("");
    const synthBearer = ["tok", "fakesecret", "987654321"].join("_");
    const synthGhp = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
    const synthXoxb = ["xoxb", "123456789012", "123456789012", "FakeSlackTok"].join("-");

    const rawWithSecrets = [
      "Error: 429 rate_limit_exceeded",
      synthSk,
      synthSkProj,
      synthSkAnt,
      synthGoogle,
      `Bearer ${synthBearer}`,
      synthGhp,
      synthXoxb,
      "alice@example.com",
    ].join(" ");
    const scrubbed = redactInlineQuotaText(rawWithSecrets);
    for (const secret of [
      synthSk,
      synthSkProj,
      synthSkAnt,
      synthGoogle,
      synthBearer,
      synthGhp,
      synthXoxb,
      "alice@example.com",
    ]) {
      assert.equal(scrubbed.includes(secret), false, `must redact ${secret} from: ${scrubbed}`);
    }

    const screenWithKeyLeak = [
      `Error: {"error":{"code":"insufficient_quota","message":"You exceeded your current quota for key ${synthSkProj} with Bearer ${synthBearer}"}}`,
      ">",
    ].join("\n");
    const detected = detectScreenInlineQuotaError(screenWithKeyLeak, { harness: "codex" });
    assert.ok(detected);
    assert.equal(detected.statusNote.includes(synthSkProj), false);
    assert.equal(detected.statusNote.includes(synthBearer), false);
    assert.equal(detected.headline.includes(synthSkProj), false);
    assert.equal(detected.headline.includes(synthBearer), false);
  });
});

describe("P0 Bug A2 & A3: foregroundTurnActiveByAgent deadlock breaker & cross-harness false-working recovery", () => {
  test("isFalseAntigravityWorkingState handles Swarm + running background footer without ctx·idle in last 3 lines while preserving active vetoes", () => {
    const bgFooterNoCtx = [
      "已完成全部修复，等待下一步指令。",
      "──────────────────────────────────────────────────────────────",
      ">",
      "──────────────────────────────────────────────────────────────",
      "● Swarm(多场景防复发开发、stage-sd...)  Done · 78 posts · alt+s board · alt+x dismiss",
      "● [15:21:46] python3 -u /workspace/demo/watch.py running",
    ].join("\n");
    assert.equal(
      isFalseAntigravityWorkingState({ harness: "antigravity", status: "working", screen: bgFooterNoCtx }),
      true,
    );
    assert.equal(hasIdleComposerScreen(bgFooterNoCtx, "antigravity"), true);

    const activeTurnWithBgFooter = [
      "● Running pnpm verify:fast",
      "⣾ 2/4 steps (esc to interrupt)",
      "──────────────────────────────────────────────────────────────",
      ">",
      "──────────────────────────────────────────────────────────────",
      "● Swarm(stage-sd)  Done · 78 posts · alt+s board · alt+x dismiss",
      "● [15:21:46] python3 -u /workspace/demo/watch.py running",
    ].join("\n");
    assert.equal(
      isFalseAntigravityWorkingState({ harness: "antigravity", status: "working", screen: activeTurnWithBgFooter }),
      false,
    );
  });

  test("isFalseWorkingCandidateHarness and isFalseWorkingState cover all agent harnesses while rejecting shells and active spinners", () => {
    for (const h of ["antigravity", "omp", "pi", "claude-code", "codex", "gemini", "kimi", "workbuddy", "codebuddy"]) {
      assert.equal(isFalseWorkingCandidateHarness(h), true, `expected candidate harness: ${h}`);
    }
    for (const sh of ["zsh", "bash", "sh", "fish", "terminal", ""]) {
      assert.equal(isFalseWorkingCandidateHarness(sh), false, `shell/blank must not be candidate: ${sh}`);
    }

    const claudeIdle = [
      "All 18 tests passed.",
      "────────────────────────────────────────────────",
      "❯",
      "────────────────────────────────────────────────",
      "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
    ].join("\n");
    assert.equal(isFalseWorkingState({ harness: "claude-code", status: "working", screen: claudeIdle }), true);

    const claudeWorking = [
      "Running test suite...",
      "⠋ 12s (esc to interrupt)",
      "────────────────────────────────────────────────",
      "❯",
      "────────────────────────────────────────────────",
      "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
    ].join("\n");
    assert.equal(isFalseWorkingState({ harness: "claude-code", status: "working", screen: claudeWorking }), false);
  });

  test("Host breaks foregroundTurnActiveByAgent deadlock immediately when image-11.png inline quota error appears without turn_end", async () => {
    const wss = new WebSocketServer({ noServer: true });
    const server = createServer();
    server.on("upgrade", (req, socket, head) => wss.handleUpgrade(req, socket, head, () => {}));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));

    const h = new Host({
      config: {
        server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        token: "t",
        deviceId: "d1",
        name: "test-host",
      },
      autoStartUniflo: false,
      log() {},
    });
    try {
      h.sources = ["hc"];
      const term: HcTerminal = {
        address: "t5bt",
        state: "live",
        pid: 1000,
        turn: 12,
        status: { app: "antigravity", state: "working" },
        status_ms: Date.now() - 30_000,
        labels: { "herdr.seen": "11" },
        foreground: { pid: 1001, argv: ["agy", "--conversation=demo"] },
      };
      h.hc.terminals.set("t5bt", term);
      const baseAgent = HcAdapter.toAgent(term, "d1");
      baseAgent.sessionKey = "antigravity:sess-t5bt";
      h.agents = [baseAgent];
      (h as any).uniflo.sessions = () => [
        {
          key: "antigravity:sess-t5bt",
          source: "antigravity",
          cwd: "/workspace/demo",
          updatedAt: Date.now(),
        },
      ];
      (h as any).sessionHints.match = () => "antigravity:sess-t5bt";

      // 1. Live foreground turn starts (tool_call arrives), NEVER receives turn_end due to quota abort!
      (h as any).observeLiveSessionEvent("antigravity:sess-t5bt", {
        id: "ev-tool-1",
        session: "antigravity:sess-t5bt",
        ts: Date.now(),
        kind: "tool_call",
        call_id: "call-1",
        name: "run_command",
        input: {},
      });
      assert.equal((h as any).hasActiveForegroundTurn(baseAgent.key, "antigravity:sess-t5bt"), true);

      // 2. Screen scan observes image-11.png quota error -> MUST break deadlock and promote to blocked + errored!
      h.hc.snapshotWithMeta = async () => ({
        text: IMAGE_11_AGY_QUOTA_SCREEN,
        ansi: IMAGE_11_AGY_QUOTA_SCREEN,
        cols: 90,
        rows: 30,
        altScreen: false,
      });
      await (h as any).refreshScreenQueues();

      const after = h.collect().find((a) => a.localId === "t5bt");
      assert.ok(after);
      assert.equal(after.status, "blocked");
      assert.equal(after.errored, true);
      assert.equal(after.statusKind, undefined);
      assert.equal(after.interaction, undefined);
      assert.match(after.statusNote ?? "", /Google AI Ultra/);
      assert.match(after.statusNote ?? "", /Dec 25 at 11:25 AM/);
      assert.equal((h as any).hasActiveForegroundTurn(baseAgent.key, "antigravity:sess-t5bt"), false);

      // 3. Running `/credits` must NOT re-lock foregroundTurnActiveByAgent or clear the quota error!
      h.agents = h.collect();
      (h as any).observeLiveSessionEvent("antigravity:sess-t5bt", {
        id: "ev-credits",
        session: "antigravity:sess-t5bt",
        ts: Date.now(),
        kind: "user_message",
        text: "/credits",
      });
      assert.equal((h as any).hasActiveForegroundTurn(baseAgent.key, "antigravity:sess-t5bt"), false);
      const stillBlocked = h.collect().find((a) => a.localId === "t5bt");
      assert.equal(stillBlocked?.errored, true);
      assert.equal(stillBlocked?.status, "blocked");
    } finally {
      h.stop();
      wss.close();
      server.closeAllConnections?.();
      server.close();
    }
  });

  test("P0-2(d): terminal.send, terminal.keys, terminal.input, agent.setModel, and subagent.send immediately clear stale inlineQuotaErrorByAgent and schedule rescan", async () => {
    const wss = new WebSocketServer({ noServer: true });
    const server = createServer();
    server.on("upgrade", (req, socket, head) => wss.handleUpgrade(req, socket, head, () => {}));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));

    const h = new Host({
      config: {
        server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        token: "t",
        deviceId: "d1",
        name: "test-host",
      },
      autoStartUniflo: false,
      log() {},
    });
    try {
      h.sources = ["hc", "uniflo"];
      const term: HcTerminal = {
        address: "t9q",
        state: "live",
        pid: 2000,
        cwd: "/workspace/demo",
        turn: 5,
        status: { app: "antigravity", state: "idle" },
        status_ms: Date.now() - 5_000,
        foreground: { pid: 2001, argv: ["agy", "--conversation=demo"], cwd: "/workspace/demo" },
      };
      h.hc.terminals.set("t9q", term);
      const baseAgent = HcAdapter.toAgent(term, "d1");
      baseAgent.sessionKey = "antigravity:sess-t9q";
      h.agents = [baseAgent];
      (h as any).uniflo.enrich = (agents: any[]) =>
        agents.map((a) => (a.localId === "t9q" ? { ...a, sessionKey: "antigravity:sess-t9q" } : a));
      (h as any).uniflo.hasWatchdogPeer = async () => false;
      (h as any).uniflo.getSessionMeta = async () => null;
      (h as any).sessionOf = async () => "antigravity:sub-worker-1";
      h.hc.send = async () => {};
      h.hc.keys = async () => {};
      h.hc.input = async () => {};
      h.hc.snapshotText = async () => ">\nGemini 4 Neon · 10% ctx · idle";

      let rescanCount = 0;
      const origRescan = (h as any).scheduleInteractionRescan.bind(h);
      (h as any).scheduleInteractionRescan = (...args: unknown[]) => {
        rescanCount += 1;
        return origRescan(...args);
      };

      const seedQuotaError = () => {
        const rawSig = (h as any).rawHcSig("t9q", baseAgent);
        (h as any).inlineQuotaErrorByAgent.set(baseAgent.key, {
          rawSig,
          error: {
            kind: "quota",
            statusNote: "Google AI Ultra 额度已耗尽 · 重置：Dec 25 at 11:25 AM",
            headline: "You've reached your Google AI Ultra quota limit.",
          },
        });
        h.agents = h.collect();
        const seeded = h.agents.find((a) => a.key === baseAgent.key);
        assert.ok(seeded);
        seeded.sessionKey = "antigravity:sess-t9q";
        assert.equal(seeded.status, "blocked");
        assert.equal(seeded.errored, true);
      };

      // 1. terminal.send ("重试") clears inlineQuotaErrorByAgent immediately and schedules rescan
      seedQuotaError();
      const beforeSendRescans = rescanCount;
      await (h as any).handlers["terminal.send"]({ agent: baseAgent.key, text: "continue please", enter: true }, "viewer");
      assert.equal((h as any).inlineQuotaErrorByAgent.has(baseAgent.key), false);
      assert.ok(rescanCount > beforeSendRescans, "terminal.send must trigger rescan after clearing inline quota error");
      assert.equal(h.collect().find((a) => a.key === baseAgent.key)?.errored, undefined);

      // 2. terminal.keys clears inlineQuotaErrorByAgent immediately and schedules rescan
      seedQuotaError();
      const beforeKeysRescans = rescanCount;
      await (h as any).handlers["terminal.keys"]({ agent: baseAgent.key, keys: ["enter"] }, "viewer");
      assert.equal((h as any).inlineQuotaErrorByAgent.has(baseAgent.key), false);
      assert.ok(rescanCount > beforeKeysRescans, "terminal.keys must trigger rescan after clearing inline quota error");

      // 3. subagent.send coordinator relay clears inlineQuotaErrorByAgent immediately and schedules rescan
      seedQuotaError();
      const beforeSubRescans = rescanCount;
      await (h as any).handlers["subagent.send"](
        { agent: baseAgent.key, sub: "antigravity:sub-worker-1", text: "resume task" },
        "viewer",
      );
      assert.equal((h as any).inlineQuotaErrorByAgent.has(baseAgent.key), false);
      assert.ok(rescanCount > beforeSubRescans, "subagent.send must trigger rescan after clearing inline quota error");

      // 4. Real `/model <id>` via terminal.send -> real agent.setModel succeeds while blocked+errored (idle composer) and clears inlineQuotaErrorByAgent!
      seedQuotaError();
      const beforeModelRescans = rescanCount;
      const sentTexts: string[] = [];
      h.hc.send = async (_addr, text) => {
        sentTexts.push(text);
      };
      (h as any).readModelText = async () => "Gemini 3 Pro · 10% ctx · idle";
      await (h as any).handlers["terminal.send"]({ agent: baseAgent.key, text: "/model gemini-3-pro", enter: true }, "viewer");
      assert.ok(sentTexts.some((t) => t.includes("/model") && t.includes("gemini-3-pro")), `expected real agent.setModel send, got ${JSON.stringify(sentTexts)}`);
      assert.equal((h as any).inlineQuotaErrorByAgent.has(baseAgent.key), false);
      assert.ok(rescanCount > beforeModelRescans, "real agent.setModel must schedule rescan after clearing inline quota error");

      // 5. Non-auto terminal.input with Enter clears inlineQuotaErrorByAgent immediately and schedules rescan
      seedQuotaError();
      const beforeInputRescans = rescanCount;
      await (h as any).handlers["terminal.input"]({ agent: baseAgent.key, data: "\r" }, "viewer");
      assert.equal((h as any).inlineQuotaErrorByAgent.has(baseAgent.key), false);
      assert.ok(rescanCount > beforeInputRescans, "terminal.input submit must trigger rescan after clearing inline quota error");
    } finally {
      h.stop();
      wss.close();
      server.closeAllConnections?.();
      server.close();
    }
  });
});

describe("P0 Bug A5.3: usage.ts google-ai-ultra primary quota tier & account reconciliation", () => {
  test("parseAgyUsageJson classifies Google AI Ultra / Antigravity / Neon groups as primary (firing exhausted alert) while keeping Claude/GPT secondary", () => {
    const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
    const resetIso = new Date(nowMs + 4 * 86_400_000).toISOString();
    const payload = JSON.stringify({
      status: "SUCCESS",
      command: {
        data: {
          account: "alice@example.com",
          groups: [
            {
              name: "Google AI Ultra",
              buckets: [
                { name: "Weekly Limit Remaining", remaining_fraction: 0, reset_time: resetIso },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                { name: "Weekly Limit Remaining", remaining_fraction: 0, reset_time: resetIso },
              ],
            },
          ],
        },
      },
    });
    const bars = parseAgyUsageJson(payload);
    const ultraBar = bars.find((b) => b.label.includes("Google AI Ultra"));
    const claudeBar = bars.find((b) => b.label.includes("Claude/GPT"));
    assert.ok(ultraBar && claudeBar);
    assert.equal(ultraBar.focusTier, "primary");
    assert.equal(ultraBar.provider, "google");
    assert.equal(claudeBar.focusTier, "secondary");

    const alerts = evaluateQuotaAlerts(bars, { nowMs, warnRemainingPct: 20 });
    assert.equal(alerts.length, 1, "primary Google AI Ultra 0% must fire alert while secondary Claude/GPT stays suppressed");
    assert.equal(alerts[0]!.severity, "exhausted");
    assert.equal(alerts[0]!.providerKey, "google");
  });

  test("parseOmpUsageReport supports remaining_fraction/remainingPct and reconcileQuotaAccountsWithLiveBars upgrades google-ai-ultra from no_quota_api to ok", () => {
    const ompWithRemaining = parseOmpUsageReport(
      JSON.stringify({
        reports: [
          {
            provider: "google-ai-ultra",
            account: "alice@example.com",
            buckets: [{ label: "Weekly Limit", remaining_fraction: 0.05 }],
          },
        ],
      }),
    );
    assert.equal(ompWithRemaining.bars.length, 1);
    assert.equal(ompWithRemaining.bars[0]!.usedPct, 95);
    assert.equal(ompWithRemaining.bars[0]!.focusTier, "primary");
    assert.equal(ompWithRemaining.accounts[0]!.status, "ok");

    const ompWithoutUsage = parseOmpUsageReport(
      JSON.stringify({
        reports: [],
        accountsWithoutUsage: ["google-ai-ultra"],
      }),
    );
    const liveAgyBars = parseAgyUsageJson(
      JSON.stringify({
        status: "SUCCESS",
        command: {
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [{ name: "Five Hour Limit Remaining", remaining_fraction: 0.0 }],
              },
            ],
          },
        },
      }),
    );
    const reconciled = reconcileQuotaAccountsWithLiveBars(
      [
        ...ompWithoutUsage.accounts,
        { id: "agy:antigravity", provider: "google", source: "agy", plan: "Antigravity", status: "ok", quotaCount: 1 },
      ],
      liveAgyBars,
    );
    const ultraAcc = reconciled.find((a) => a.id === "omp:google-ai-ultra");
    const agyAcc = reconciled.find((a) => a.id === "agy:antigravity");
    assert.equal(ultraAcc?.status, "ok", "google-ai-ultra must be upgraded when live Antigravity primary bars exist");
    assert.equal(ultraAcc?.quotaCount, 1);
    assert.equal(agyAcc?.plan, "Google AI Ultra");

    const agg = aggregateMultiHostQuotas(
      [{ hostId: "h1", hostName: "Mac", quotas: liveAgyBars, accounts: reconciled, updatedAt: Date.now() }],
      { warnRemainingPct: 20 },
    );
    assert.ok(agg.alerts.some((a) => a.severity === "exhausted"), "0% primary Google bar must emit exhausted alert");
  });
});

describe("P0 Bug B4: vt.ts DECSTR (`CSI ! p`) and RIS (`ESC c`) full mode cleanup", () => {
  test("CSI ! p (DECSTR) resets scroll margins, cursor visibility, SGR, saved cursor, and bracketedPaste without wiping text", () => {
    const s = new Screen(20, 6);
    s.write("\x1b[?2004h\x1b[?25l\x1b[2;4r\x1b[31mHELLO\x1b7");
    assert.equal(s.bracketedPaste, true);
    assert.equal(s.cursorVisible, false);

    // Soft reset DECSTR must NOT be dropped by intermediate byte guard
    s.write("\x1b[!p");
    assert.equal(s.bracketedPaste, false, "DECSTR must reset bracketedPaste");
    assert.equal(s.cursorVisible, true, "DECSTR must restore cursor visibility");
    assert.ok(s.toText().includes("HELLO"), "DECSTR must preserve existing screen cells");

    // Verify scroll margins were restored to full screen (0..rows-1): writing on row 6 scrolls full grid
    s.write("\x1b[6;1HROW6\r\nROW7");
    assert.ok(s.toText(10).includes("ROW7"));
    // Verify saved cursor was reset to (0,0)
    s.write("\x1b8");
    assert.equal(s.cursorX, 0);
    assert.equal(s.cursorY, 0);
  });

  test("ESC c (RIS) exits alt-screen, resets scroll margins, bracketedPaste, cursor visibility, and clears grid", () => {
    const s = new Screen(20, 4);
    s.write("MAIN\x1b[?1049h\x1b[?2004h\x1b[?25l\x1b[2;3rALT_TUI");
    assert.equal(s.isAltScreen, true);
    assert.equal(s.bracketedPaste, true);
    assert.equal(s.cursorVisible, false);

    s.write("\x1bc");
    assert.equal(s.isAltScreen, false, "RIS must exit alt-screen");
    assert.equal(s.bracketedPaste, false, "RIS must reset bracketedPaste");
    assert.equal(s.cursorVisible, true, "RIS must restore cursor visibility");
    assert.equal(s.cursorX, 0);
    assert.equal(s.cursorY, 0);
    assert.equal(s.toText().trim(), "", "RIS must clear screen grid");
  });
});

describe("P0 Bug B2: hostd ptyTermios transition detection & real Unix PTY recovery", () => {
  test("detectTuiToShellTransition fires strictly on non-shell TUI -> bare shell return", () => {
    const prevTui: HcTerminal = {
      address: "t5bt",
      state: "live",
      pid: 4200,
      created_ms: 1_700_000_000_000,
      status: { app: "antigravity", state: "idle" },
      foreground: { pid: 4201, argv: ["agy", "--conversation=abc"] },
    };
    const stillTui: HcTerminal = {
      ...prevTui,
      foreground: { pid: 4201, argv: ["agy", "--conversation=abc"] },
    };
    const returnedZsh: HcTerminal = {
      address: "t5bt",
      state: "live",
      pid: 4200,
      created_ms: 1_700_000_000_000,
      status: null,
      foreground: { pid: 4200, argv: ["/bin/zsh", "-i"] },
    };
    const wrapperSh: HcTerminal = {
      ...returnedZsh,
      foreground: { pid: 4200, argv: ["/bin/sh", "-ic", 'command "$@"; exec "$0" -i'] },
    };

    assert.equal(detectTuiToShellTransition(prevTui, stillTui), null);
    assert.equal(detectTuiToShellTransition(prevTui, wrapperSh), null);
    assert.deepEqual(detectTuiToShellTransition(prevTui, returnedZsh), { shellPid: 4200 });
    assert.equal(detectTuiToShellTransition(returnedZsh, returnedZsh), null);
  });

  test(
    "real Unix PTY: sanitizeReturnedShellPtyTermios skips active raw TUI and restores leaked OPOST/ONLCR/ISIG after Ctrl+C exit",
    { skip: process.platform === "win32" && "Unix PTY only" },
    async () => {
      // Spawn a real interactive zsh in a real Unix PTY via Python harness, keep it alive across RPC checkpoints.
      const { spawn } = await import("node:child_process");
      const harnessScript = [
        "import fcntl, json, os, pty, select, subprocess, sys, termios, time",
        "m, s = pty.openpty()",
        "slave_name = os.ttyname(s)",
        "def setup():",
        "    os.setsid()",
        "    fcntl.ioctl(0, termios.TIOCSCTTY, 0)",
        "shell = '/bin/zsh' if os.path.exists('/bin/zsh') else '/bin/sh'",
        "args = [shell, '-i', '-f'] if shell.endswith('zsh') else [shell, '-i']",
        "proc = subprocess.Popen(args, stdin=s, stdout=s, stderr=s, preexec_fn=setup, close_fds=True)",
        "os.close(s)",
        "def drain(dur=0.25):",
        "    end = time.time() + dur",
        "    out = b''",
        "    while time.time() < end:",
        "        r, _, _ = select.select([m], [], [], 0.04)",
        "        if r:",
        "            try: out += os.read(m, 4096)",
        "            except OSError: break",
        "    return out",
        "def flags():",
        "    fd = os.open(slave_name, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)",
        "    t = termios.tcgetattr(fd); os.close(fd)",
        "    return {'opost': bool(t[1] & termios.OPOST), 'onlcr': bool(t[1] & termios.ONLCR), 'isig': bool(t[3] & termios.ISIG)}",
        "drain(0.35)",
        "cmd = b\"python3 -c \\\"import tty,os; tty.setraw(0); os.write(1, b'RAW_OK'); os.read(0,1); os._exit(130)\\\"\\r\"",
        "os.write(m, cmd)",
        "drain(0.45)",
        "print(json.dumps({'stage': 'raw_active', 'pid': proc.pid, 'tty': slave_name, 'flags': flags()}), flush=True)",
        "sys.stdin.readline()",
        "os.write(m, b'\\x03')",
        "drain(0.45)",
        "print(json.dumps({'stage': 'after_ctrl_c', 'pid': proc.pid, 'tty': slave_name, 'flags': flags()}), flush=True)",
        "sys.stdin.readline()",
        "print(json.dumps({'stage': 'after_fix', 'flags': flags()}), flush=True)",
        "proc.kill(); proc.wait(); os.close(m)",
      ].join("\n");

      // Check python3 availability
      try {
        execFileSync("python3", ["--version"], { stdio: "ignore" });
      } catch {
        return;
      }

      const child = spawn("python3", ["-u", "-c", harnessScript], { stdio: ["pipe", "pipe", "pipe"] });
      const readJsonLine = (): Promise<any> =>
        new Promise((resolve, reject) => {
          let buf = "";
          const onData = (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            const nl = buf.indexOf("\n");
            if (nl >= 0) {
              child.stdout.off("data", onData);
              resolve(JSON.parse(buf.slice(0, nl)));
            }
          };
          child.stdout.on("data", onData);
          child.once("error", reject);
        });

      try {
        const s1 = await readJsonLine();
        assert.equal(s1.stage, "raw_active");
        assert.equal(s1.flags.opost, false, "raw child must have OPOST=0");

        // Active TUI guard: MUST skip while raw child owns foreground!
        const duringRes = await sanitizeReturnedShellPtyTermios(s1.pid, { ttyPathOverride: s1.tty });
        assert.equal(duringRes.status, "skipped_foreground_busy");

        // Advance to Ctrl+C exit back to shell
        child.stdin.write("go\n");
        const s2 = await readJsonLine();
        assert.equal(s2.stage, "after_ctrl_c");
        assert.equal(s2.flags.opost, false, "OPOST=0 must be leaked after raw child Ctrl+C exit");

        // Sanitize now that shell owns foreground -> restores OPOST & ISIG with 0 stdin bytes!
        const fixRes = await sanitizeReturnedShellPtyTermios(s2.pid, { ttyPathOverride: s2.tty });
        assert.equal(fixRes.status, "restored");
        assert.equal(fixRes.opostFixed, true);

        child.stdin.write("check\n");
        const s3 = await readJsonLine();
        assert.equal(s3.stage, "after_fix");
        assert.equal(s3.flags.opost, true);
        assert.equal(s3.flags.onlcr, true);
        assert.equal(s3.flags.isig, true);
      } finally {
        child.kill();
      }
    },
  );

  test("P2-2: concurrent sanitizeReturnedShellPtyTermios re-entry returns skipped_in_flight instead of already_healthy", {
    skip: process.platform === "win32" && "Unix PTY only",
  }, async () => {
    // Launch two concurrent calls on the current process PID so the second hits the in-flight guard immediately.
    const [r1, r2] = await Promise.all([
      sanitizeReturnedShellPtyTermios(process.pid),
      sanitizeReturnedShellPtyTermios(process.pid),
    ]);
    assert.equal(r2.status, "skipped_in_flight", `second concurrent call must return skipped_in_flight, got ${JSON.stringify([r1, r2])}`);
  });

  test("P0-1(a)/(c) & P1-1: hostd spawnTerminal mounts transparent ZDOTDIR on wrap_interactive zsh (without altering argv) and real /bin/zsh keeps OPOST=1 + CRLF across 2 commands after Ctrl+C", {
    skip: (process.platform === "win32" || !existsSync("/bin/zsh")) && "Unix /bin/zsh only",
  }, async () => {
    // 1. Verify HcAdapter.spawnTerminal attaches ZDOTDIR without touching interactiveAgentPtyArgv command string
    const hc = new HcAdapter("unused-hc");
    let capturedParams: Record<string, any> | undefined;
    (hc as any).oneShot = async (method: string, params: Record<string, any>) => {
      assert.equal(method, "terminal.run");
      capturedParams = params;
      return { result: { address: "t_wrap_zsh" } };
    };
    const origZdot = join(tmpdir(), `hp-orig-zd-${process.pid}`);
    const addr = await hc.spawnTerminal(["agy"], tmpdir(), { SHELL: "/bin/zsh", ZDOTDIR: origZdot }, { returnToShell: true });
    assert.equal(addr, "t_wrap_zsh");
    assert.deepEqual(capturedParams?.argv, interactiveAgentPtyArgv(["agy"], process.platform, "/bin/zsh"));
    assert.ok(typeof capturedParams?.env?.ZDOTDIR === "string" && capturedParams.env.ZDOTDIR.endsWith("/shell/zsh"));
    assert.equal(capturedParams?.env?._HERDR_ORIG_ZDOTDIR, origZdot);
    hc.stop();

    // 2. Real Unix PTY end-to-end with `/bin/zsh`, custom `$ZDOTDIR/.zshenv` `source "$ZDOTDIR/helper.zsh"`,
    //    exact `interactiveAgentPtyArgv`, raw child -> Ctrl+C -> TWO consecutive `printf 'A\nB\n'` commands!
    try {
      execFileSync("python3", ["--version"], { stdio: "ignore" });
    } catch {
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), "hp-hostd-wrap-zsh-"));
    try {
      const wrapDir = prepareZshTtyctlZdotdir(join(dir, "wrap"));
      assert.ok(wrapDir);
      const fakeHome = join(dir, "home");
      const customZd = join(dir, "custom_zd");
      mkdirSync(fakeHome, { recursive: true });
      mkdirSync(customZd, { recursive: true });
      writeFileSync(join(customZd, "helper.zsh"), "export HOST_HELPER_OK=yes_loaded\n");
      writeFileSync(join(customZd, ".zshenv"), 'source "$ZDOTDIR/helper.zsh"\n');
      writeFileSync(join(customZd, ".zshrc"), 'export HOST_RC_ZD="$ZDOTDIR"\n');

      const zshEnv = buildZshTtyctlEnv("/bin/zsh", { HOME: fakeHome, ZDOTDIR: customZd }, { wrapperDir: wrapDir });
      assert.ok(zshEnv);
      assert.equal(zshEnv.ZDOTDIR, wrapDir);
      assert.equal(zshEnv._HERDR_ORIG_ZDOTDIR, customZd);

      const argv = interactiveAgentPtyArgv(
        ["python3", "-c", "import tty,os; tty.setraw(0); os.write(1,b'HOST_RAW_UP'); os.read(0,1); os._exit(130)"],
        process.platform,
        "/bin/zsh",
      );

      const probeScript = [
        "import fcntl, json, os, pty, select, subprocess, sys, termios, time",
        "argv = json.loads(sys.argv[1])",
        "extra_env = json.loads(sys.argv[2])",
        "m, s = pty.openpty()",
        "slave_name = os.ttyname(s)",
        "def setup():",
        "    os.setsid()",
        "    fcntl.ioctl(0, termios.TIOCSCTTY, 0)",
        "env = dict(os.environ)",
        "env.update(extra_env)",
        "env['TERM'] = 'xterm-256color'",
        "proc = subprocess.Popen(argv, stdin=s, stdout=s, stderr=s, env=env, preexec_fn=setup, close_fds=True)",
        "os.close(s)",
        "def drain(dur=0.5):",
        "    end = time.monotonic() + dur",
        "    out = bytearray()",
        "    while time.monotonic() < end:",
        "        r, _, _ = select.select([m], [], [], 0.03)",
        "        if r:",
        "            try:",
        "                chunk = os.read(m, 4096)",
        "                if not chunk: break",
        "                out.extend(chunk)",
        "            except OSError: break",
        "    return bytes(out)",
        "def opost_on():",
        "    fd = os.open(slave_name, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)",
        "    t = termios.tcgetattr(fd); os.close(fd)",
        "    return bool(t[1] & termios.OPOST) and bool(t[3] & termios.ISIG)",
        "init_out = drain(0.6)",
        "assert b'HOST_RAW_UP' in init_out, repr(init_out)",
        "os.write(m, b'\\x03')",
        "drain(0.7)",
        "opost0 = opost_on()",
        "os.write(m, b\"printf 'H_A1\\\\nH_B1\\\\n'\\r\")",
        "out1 = drain(0.5)",
        "opost1 = opost_on()",
        "os.write(m, b\"printf 'H_A2\\\\nH_B2\\\\n'; printf 'HL=%s|ZD=%s|RC=%s\\\\n' \\\"$HOST_HELPER_OK\\\" \\\"$ZDOTDIR\\\" \\\"$HOST_RC_ZD\\\"\\r\")",
        "out2 = drain(0.5)",
        "opost2 = opost_on()",
        "proc.kill(); proc.wait(); os.close(m)",
        "print(json.dumps({",
        "    'opost0': opost0, 'opost1': opost1, 'opost2': opost2,",
        "    'cmd1_crlf': b'H_A1\\r\\nH_B1\\r\\n' in out1,",
        "    'cmd2_crlf': b'H_A2\\r\\nH_B2\\r\\n' in out2,",
        "    'helper_ok': b'HL=yes_loaded' in out2,",
        "    'zd_restored': ('ZD=' + extra_env['_HERDR_ORIG_ZDOTDIR']).encode() in out2,",
        "    'rc_seen': ('RC=' + extra_env['_HERDR_ORIG_ZDOTDIR']).encode() in out2,",
        "}))",
      ].join("\n");

      const out = execFileSync(
        "python3",
        ["-c", probeScript, JSON.stringify(argv), JSON.stringify({ HOME: fakeHome, ...zshEnv })],
        { encoding: "utf8", timeout: 15_000 },
      );
      const res = JSON.parse(out.trim());
      assert.equal(res.opost0, true, "OPOST & ISIG must recover immediately after Ctrl+C");
      assert.equal(res.cmd1_crlf, true, "command #1 must emit CRLF");
      assert.equal(res.opost1, true, "OPOST must stay 1 after command #1");
      assert.equal(res.cmd2_crlf, true, "command #2 must emit CRLF without shttyinfo rollback");
      assert.equal(res.opost2, true, "OPOST must stay 1 after command #2");
      assert.equal(res.helper_ok, true, "custom $ZDOTDIR/.zshenv source \"$ZDOTDIR/helper.zsh\" must load");
      assert.equal(res.zd_restored, true, "ZDOTDIR must be restored to user custom dir");
      assert.equal(res.rc_seen, true, "user .zshrc must observe user custom ZDOTDIR");
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  test("P0-R2-1: buildManualShellTtyReseedCommand leads with Ctrl+C (\\x03) so unsent rm/touch/dquote drafts NEVER execute while OPOST=1 + CRLF sticks across 2 commands", {
    skip: (process.platform === "win32" || !existsSync("/bin/zsh")) && "Unix /bin/zsh only",
  }, () => {
    const reseed = buildManualShellTtyReseedCommand("/bin/zsh");
    assert.ok(reseed && reseed.startsWith("\x03"), "manual reseed must lead with \\x03");
    assert.ok(buildManualShellTtyReseedCommand("/bin/bash")?.startsWith("\x03"));
    assert.equal(buildManualShellTtyReseedCommand("/usr/bin/fish"), null);

    try {
      execFileSync("python3", ["--version"], { stdio: "ignore" });
    } catch {
      return;
    }

    const dir = mkdtempSync(join(tmpdir(), "hp-manual-reseed-draft-"));
    try {
      const precious = join(dir, "precious.txt");
      const sentinel = join(dir, "sentinel_comment");
      const multiSentinel = join(dir, "sentinel_dquote");
      writeFileSync(precious, "keep me");

      const probeScript = [
        "import fcntl, json, os, pty, select, subprocess, sys, termios, time",
        "reseed = sys.argv[1]",
        "drafts = json.loads(sys.argv[2])",
        "results = []",
        "for label, draft in drafts:",
        "    m, s = pty.openpty()",
        "    slave_name = os.ttyname(s)",
        "    def setup():",
        "        os.setsid()",
        "        fcntl.ioctl(0, termios.TIOCSCTTY, 0)",
        "    proc = subprocess.Popen(['/bin/zsh', '-i', '-f'], stdin=s, stdout=s, stderr=s, preexec_fn=setup, close_fds=True)",
        "    os.close(s)",
        "    def drain(dur=0.4):",
        "        end = time.monotonic() + dur",
        "        out = bytearray()",
        "        while time.monotonic() < end:",
        "            r, _, _ = select.select([m], [], [], 0.03)",
        "            if r:",
        "                try:",
        "                    chunk = os.read(m, 4096)",
        "                    if not chunk: break",
        "                    out.extend(chunk)",
        "                except OSError: break",
        "        return bytes(out)",
        "    drain(0.35)",
        "    os.write(m, b'python3 -c \"import tty,os; tty.setraw(0); os.write(1,b\\'R\\'); os.read(0,1); os._exit(130)\"\\r')",
        "    drain(0.45)",
        "    os.write(m, b'\\x03')",
        "    drain(0.35)",
        "    os.write(m, draft.encode())",
        "    drain(0.25)",
        "    fd = os.open(slave_name, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)",
        "    tio = termios.tcgetattr(fd)",
        "    tio[0] |= termios.ICRNL",
        "    tio[1] |= (termios.OPOST | termios.ONLCR)",
        "    tio[3] |= termios.ISIG",
        "    termios.tcsetattr(fd, termios.TCSANOW, tio)",
        "    os.write(m, reseed[:1].encode())",
        "    time.sleep(0.035)",
        "    os.write(m, reseed[1:].encode())",
        "    drain(0.45)",
        "    os.write(m, b\"printf 'M1_A\\\\nM1_B\\\\n'\\r\")",
        "    o1 = drain(0.4)",
        "    opost1 = bool(termios.tcgetattr(fd)[1] & termios.OPOST)",
        "    os.write(m, b\"printf 'M2_A\\\\nM2_B\\\\n'\\r\")",
        "    o2 = drain(0.4)",
        "    opost2 = bool(termios.tcgetattr(fd)[1] & termios.OPOST)",
        "    os.close(fd)",
        "    proc.kill(); proc.wait(); os.close(m)",
        "    results.append({'label': label, 'cmd1_crlf': b'M1_A\\r\\nM1_B\\r\\n' in o1, 'opost1': opost1, 'cmd2_crlf': b'M2_A\\r\\nM2_B\\r\\n' in o2, 'opost2': opost2})",
        "print(json.dumps(results))",
      ].join("\n");

      const drafts = [
        ["rm_draft", `rm -f ${precious}`],
        ["touch_comment_draft", `touch ${sentinel} #`],
        ["dquote_multiline_draft", `echo "unclosed\rtouch ${multiSentinel}`],
      ];
      const out = execFileSync("python3", ["-c", probeScript, reseed, JSON.stringify(drafts)], {
        encoding: "utf8",
        timeout: 20_000,
      });
      const results = JSON.parse(out.trim()) as Array<{
        label: string;
        cmd1_crlf: boolean;
        opost1: boolean;
        cmd2_crlf: boolean;
        opost2: boolean;
      }>;
      assert.equal(existsSync(precious), true, "precious file MUST survive unsent rm -f draft");
      assert.equal(existsSync(sentinel), false, "sentinel MUST NOT be created from unsent touch # draft");
      assert.equal(existsSync(multiSentinel), false, "multiSentinel MUST NOT be created from unsent dquote> draft");
      for (const r of results) {
        assert.equal(r.cmd1_crlf, true, `${r.label}: command #1 must emit CRLF`);
        assert.equal(r.opost1, true, `${r.label}: OPOST must stay 1 after command #1`);
        assert.equal(r.cmd2_crlf, true, `${r.label}: command #2 must emit CRLF`);
        assert.equal(r.opost2, true, `${r.label}: OPOST must stay 1 after command #2`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
