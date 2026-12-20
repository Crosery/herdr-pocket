import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, test } from "node:test";
import { WebSocketServer } from "ws";
import { aggregateMultiHostQuotas, evaluateQuotaAlerts } from "@herdr-pocket/protocol";
import {
  HcAdapter,
  detectScreenInlineQuotaError,
  detectScreenInteraction,
  hasIdleComposerScreen,
  isFalseAntigravityWorkingState,
  isFalseWorkingCandidateHarness,
  isFalseWorkingState,
  type HcTerminal,
} from "../src/hc.ts";
import { Host } from "../src/host.ts";
import {
  detectTuiToShellTransition,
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
});
