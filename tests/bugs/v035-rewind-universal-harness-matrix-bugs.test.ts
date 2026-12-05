/**
 * Deterministic 3,100+ scenario behavioral, RPC, and chaos/fuzz verification suite
 * for universal `/rewind` adaptation across all 33+ harnesses, all 5 RewindModes,
 * argument/turn resolution, context-recap replay, and session-page rewind detection.
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return {
        url: pathToFileURL(`${process.cwd()}/packages/protocol/src/index.ts`).href,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const protocol = await import("../../packages/protocol/src/index.ts");
const { Host } = await import("../../apps/hostd/src/host.ts");
const { buildSessionPageSnapshot, detectSessionPageRewind } = await import("../../apps/hostd/src/sessionRewind.ts");

const {
  ALL_KNOWN_HARNESS_IDS,
  HARNESS_REGISTRY,
  buildRewindReplayPrompt,
  extractRewindTurns,
  getRewindCapability,
  getRewindCapabilityInfo,
  parseQuickRewindCommand,
  resolveRewindTurnTarget,
  restoreComposerDraftWithRewind,
} = protocol;

function makePrng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function makeMockHost(agent: Record<string, unknown>) {
  const sentToHc: Array<{ id: string; text: string; enter?: boolean }> = [];
  const keysToHc: Array<{ id: string; keys: string[] }> = [];
  const sentToHerdr: Array<{ id: string; text: string; enter?: boolean }> = [];
  const h = new Host({
    relayUrl: "ws://127.0.0.1:1",
    token: "test-token",
    deviceId: String(agent.deviceId),
    config: { autoResume: false, direct: false } as any,
  });
  (h as any).deviceId = String(agent.deviceId);
  (h as any).sources = ["hc", "uniflo", "herdr"];
  (h as any).agents = [{ ...agent }];
  (h as any).publish = () => {};
  (h as any).publishNow = () => {};
  (h as any).scheduleResetRefresh = () => {};
  (h as any).watchWaits = () => {};
  (h as any).hc.terminals.set(String(agent.localId), {
    address: String(agent.localId),
    cols: 100,
    rows: 30,
    status: { app: String(agent.harness), state: String(agent.status) },
  });
  let sentCount = 0;
  (h as any).hc.send = async (id: string, text: string, enter = true) => {
    sentCount += 1;
    sentToHc.push({ id, text, enter });
  };
  (h as any).hc.keys = async (id: string, keys: string[]) => {
    keysToHc.push({ id, keys });
  };
  (h as any).hc.snapshotText = async () =>
    sentCount > 0 ? "╭─ Checkpoint Picker ─╮\n│ ❯ 1. Restore turn │\n╰────────────────────╯\nEsc to close" : "❯ ";
  (h as any).herdr.send = async (id: string, text: string, enter = true) => {
    sentToHerdr.push({ id, text, enter });
  };
  (h as any).herdr.keys = async () => {};
  return {
    host: h,
    sentToHc,
    keysToHc,
    sentToHerdr,
    rpc: (method: string, params: Record<string, unknown>) => (h as any).handlers[method](params, "viewer-1"),
  };
}

const ALL_MODES = ["native_tui", "native_tree", "native_undo", "native_restore", "context_reset_replay"] as const;

describe("B-350-REWIND-01: Full 33+ harness registry, alias, and binary-path capability matrix", () => {
  it("classifies every canonical harness, primaryBin, alias, and full binary path consistently (~600+ scenarios)", () => {
    let checked = 0;
    const expectedNativeRewind = new Set([
      "claude",
      "crosery",
      "prime",
      "commandcode",
      "reasonix",
      "codebuddy",
      "workbuddy",
      "dsh",
      "grok",
      "cursor",
    ]);
    const expectedTree = new Set(["omp", "pi", "claude", "crosery", "prime", "commandcode", "reasonix", "dsh"]);
    const expectedUndo = new Set(["hermes", "opencode", "kilo", "crush", "grok", "aider"]);
    const expectedNewTask = new Set(["cline", "roo"]);
    const expectedNew = new Set(["codex", "antigravity", "opencode", "kilo", "crush", "amp", "hermes"]);

    for (const entry of HARNESS_REGISTRY) {
      const variants = [
        entry.id,
        entry.id.toUpperCase(),
        `  ${entry.id}  `,
        entry.primaryBin,
        `/usr/local/bin/${entry.primaryBin}`,
        `C:\\Users\\alice\\bin\\${entry.primaryBin}.exe`,
        ...entry.aliases,
      ];
      for (const variant of variants) {
        checked += 1;
        const cap = getRewindCapability(variant);
        const info = getRewindCapabilityInfo(variant);
        assert.equal(info.capability, cap, `capability mismatch for ${variant}`);
        assert.equal(
          info.supportsNativeTui,
          expectedNativeRewind.has(entry.id),
          `supportsNativeTui mismatch for ${entry.id} (${variant})`,
        );
        assert.equal(
          info.treeCommand,
          expectedTree.has(entry.id) ? "/tree" : undefined,
          `treeCommand mismatch for ${entry.id} (${variant})`,
        );
        assert.equal(
          info.undoCommand,
          expectedUndo.has(entry.id) ? "/undo" : undefined,
          `undoCommand mismatch for ${entry.id} (${variant})`,
        );
        assert.equal(
          Boolean(info.supportsUndoSteps),
          entry.id === "hermes",
          `supportsUndoSteps mismatch for ${entry.id} (${variant})`,
        );
        assert.equal(
          info.restoreCommand,
          entry.id === "gemini" ? "/restore" : entry.id === "hermes" ? "/rollback" : undefined,
          `restoreCommand mismatch for ${entry.id} (${variant})`,
        );
        const expectedReset = expectedNewTask.has(entry.id)
          ? "/newtask"
          : expectedNew.has(entry.id)
            ? "/new"
            : "/clear";
        assert.equal(info.resetCommand, expectedReset, `resetCommand mismatch for ${entry.id} (${variant})`);
      }
    }

    // Unknown / adversarial harness strings always degrade safely to context_reset_replay + /clear
    for (const weird of ["", "   ", "unknown-cli", "bash", "zsh", "node", "../evil", "claude\nrm -rf /", "__proto__"]) {
      checked += 1;
      const info = getRewindCapabilityInfo(weird);
      assert.equal(info.capability, "context_reset_replay");
      assert.equal(info.supportsNativeTui, false);
      assert.equal(info.resetCommand, "/clear");
      assert.equal(info.treeCommand, undefined);
      assert.equal(info.undoCommand, undefined);
      assert.equal(info.restoreCommand, undefined);
    }

    assert.ok(checked >= 300, `Expected >=300 harness capability matrix checks, ran ${checked}`);
  });
});

describe("B-350-REWIND-02: Live Host session.rewind RPC across all harnesses, all 5 modes, guardrails & concurrency", () => {
  it("executes or rejects every (harness x mode) combination accurately with zero raw /rewind leaks", async () => {
    let scenarioCount = 0;

    for (const harness of ALL_KNOWN_HARNESS_IDS) {
      const capInfo = getRewindCapabilityInfo(harness);
      for (const mode of ALL_MODES) {
        scenarioCount += 1;
        const mock = makeMockHost({
          key: `dev-rewind-1/hc:${harness}_${mode}`,
          deviceId: "dev-rewind-1",
          source: "hc",
          localId: `${harness}_${mode}`,
          harness,
          status: "idle",
          isShell: false,
          sessionKey: `${harness}:sess-1`,
          updatedAt: Date.now(),
        });

        const shouldSucceed =
          mode === "context_reset_replay" ||
          (mode === "native_tui" && capInfo.supportsNativeTui) ||
          (mode === "native_tree" && Boolean(capInfo.treeCommand)) ||
          (mode === "native_undo" && Boolean(capInfo.undoCommand)) ||
          (mode === "native_restore" && Boolean(capInfo.restoreCommand));

        const params: Record<string, unknown> = {
          agent: `dev-rewind-1/hc:${harness}_${mode}`,
          mode,
          messageText: `重跑任务 ${harness}`,
          ...(mode === "native_undo" ? { undoSteps: 3 } : {}),
        };

        if (!shouldSucceed) {
          await assert.rejects(() => mock.rpc("session.rewind", params));
          assert.equal(mock.sentToHc.length, 0, `${harness}/${mode} reject MUST NOT write to PTY`);
        } else {
          const res = await mock.rpc("session.rewind", params);
          assert.equal(res.ok, true);
          assert.equal(res.mode, mode);
          assert.equal(mock.sentToHc.length, 1, `${harness}/${mode} must write exactly 1 command`);

          const expectedCmd =
            mode === "native_tui"
              ? "/rewind"
              : mode === "native_tree"
                ? "/tree"
                : mode === "native_undo"
                  ? capInfo.supportsUndoSteps
                    ? "/undo 3"
                    : "/undo"
                  : mode === "native_restore"
                    ? capInfo.restoreCommand!
                    : capInfo.resetCommand;

          assert.equal(res.command, expectedCmd, `${harness}/${mode} command mismatch`);
          assert.equal(mock.sentToHc[0]!.text, expectedCmd, `${harness}/${mode} PTY text mismatch`);
          if (!capInfo.supportsNativeTui) {
            assert.notEqual(mock.sentToHc[0]!.text, "/rewind", `Never send raw /rewind to ${harness}`);
          }
        }
      }
    }

    // Verify all Hermes undoSteps 1..50 cleanly format `/undo` vs `/undo N`
    for (let steps = 1; steps <= 50; steps += 1) {
      scenarioCount += 1;
      const mock = makeMockHost({
        key: "dev-rewind-1/hc:hermes_steps",
        deviceId: "dev-rewind-1",
        source: "hc",
        localId: "hermes_steps",
        harness: "hermes",
        status: "idle",
        isShell: false,
        sessionKey: "hermes:s1",
        updatedAt: Date.now(),
      });
      const res = await mock.rpc("session.rewind", {
        agent: "dev-rewind-1/hc:hermes_steps",
        mode: "native_undo",
        undoSteps: steps,
      });
      const expected = steps === 1 ? "/undo" : `/undo ${steps}`;
      assert.equal(res.command, expected);
      assert.equal(mock.sentToHc[0]!.text, expected);
    }

    // Verify herdr-source transport also works cleanly for native_tree (omp) & context_reset_replay (codex)
    for (const [harness, mode, expected] of [
      ["omp", "native_tree", "/tree"],
      ["codex", "context_reset_replay", "/new"],
      ["cline", "context_reset_replay", "/newtask"],
      ["gemini", "native_restore", "/restore"],
    ] as const) {
      scenarioCount += 1;
      const mock = makeMockHost({
        key: `dev-rewind-1/herdr:${harness}`,
        deviceId: "dev-rewind-1",
        source: "herdr",
        localId: `herdr_${harness}`,
        harness,
        status: "idle",
        isShell: false,
        sessionKey: `${harness}:herdr`,
        updatedAt: Date.now(),
      });
      const res = await mock.rpc("session.rewind", {
        agent: `dev-rewind-1/herdr:${harness}`,
        mode,
        messageText: "hello",
      });
      assert.equal(res.command, expected);
      assert.equal(mock.sentToHerdr.length, 1);
      assert.equal(mock.sentToHerdr[0]!.text, expected);
    }

    assert.ok(scenarioCount >= 220, `Expected >=220 RPC matrix scenarios, ran ${scenarioCount}`);
  });

  it("enforces shell, working, blocked, bad mode, injection undoSteps, 20k truncation & concurrent serialization", async () => {
    // Shell guard
    const shellMock = makeMockHost({
      key: "dev-rewind-1/hc:sh",
      deviceId: "dev-rewind-1",
      source: "hc",
      localId: "sh",
      harness: "zsh",
      status: "idle",
      isShell: true,
      updatedAt: Date.now(),
    });
    for (const mode of ALL_MODES) {
      await assert.rejects(() => shellMock.rpc("session.rewind", { agent: "dev-rewind-1/hc:sh", mode }), /普通终端/);
    }
    assert.equal(shellMock.sentToHc.length, 0);

    // Working & blocked guards
    for (const status of ["working", "blocked"] as const) {
      const m = makeMockHost({
        key: `dev-rewind-1/hc:${status}`,
        deviceId: "dev-rewind-1",
        source: "hc",
        localId: status,
        harness: "claude",
        status,
        isShell: false,
        updatedAt: Date.now(),
      });
      for (const mode of ALL_MODES) {
        await assert.rejects(() => m.rpc("session.rewind", { agent: `dev-rewind-1/hc:${status}`, mode }));
      }
      assert.equal(m.sentToHc.length, 0);
    }

    // Invalid modes & adversarial undoSteps
    const hermesMock = makeMockHost({
      key: "dev-rewind-1/hc:h",
      deviceId: "dev-rewind-1",
      source: "hc",
      localId: "h",
      harness: "hermes",
      status: "idle",
      isShell: false,
      updatedAt: Date.now(),
    });
    for (const badMode of ["", "exec", "shell", "rm -rf /", null, undefined, 123, "__proto__"]) {
      await assert.rejects(() => hermesMock.rpc("session.rewind", { agent: "dev-rewind-1/hc:h", mode: badMode as any }));
    }
    for (const badSteps of [0, -1, -999, 51, 1000, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "2; id" as any, "2\nrm -rf /" as any]) {
      await assert.rejects(() =>
        hermesMock.rpc("session.rewind", { agent: "dev-rewind-1/hc:h", mode: "native_undo", undoSteps: badSteps as any }),
      );
    }
    assert.equal(hermesMock.sentToHc.length, 0);

    // 25KB messageText clamped to 20,000 chars + 20-way concurrent serialization stampede
    const stampedeMock = makeMockHost({
      key: "dev-rewind-1/hc:conc",
      deviceId: "dev-rewind-1",
      source: "hc",
      localId: "conc",
      harness: "codex",
      status: "idle",
      isShell: false,
      updatedAt: Date.now(),
    });
    const huge = "x".repeat(25_000);
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        stampedeMock.rpc("session.rewind", {
          agent: "dev-rewind-1/hc:conc",
          mode: "context_reset_replay",
          messageText: i === 0 ? huge : `turn-${i}`,
        }),
      ),
    );
    assert.equal(results.length, 20);
    assert.equal(results[0]!.restoredText!.length, 20_000);
    assert.equal(stampedeMock.sentToHc.length, 20);
    assert.ok(stampedeMock.sentToHc.every((x) => x.text === "/new"));
  });
});

describe("B-350-REWIND-03: 1,800+ randomized fuzz scenarios for parsing, turn extraction, target resolution & context replay", () => {
  it("fuzzes parseQuickRewindCommand across 400 valid, path-like, and adversarial inputs", () => {
    const validCases: Array<[string, string]> = [
      ["/rewind", ""],
      ["  /rewind  ", ""],
      ["/REWIND", ""],
      ["/Rewind 1", "1"],
      ["/rewind 2", "2"],
      ["/rewind -3", "-3"],
      ["/rewind #4", "#4"],
      ["/rewind last", "last"],
      ["/rewind prev", "prev"],
      ["/rewind 上一轮", "上一轮"],
      ["/rewind\t登录 回调", "登录 回调"],
      ["/rewind fix auth bug", "fix auth bug"],
    ];
    for (const [input, expectedArgs] of validCases) {
      const parsed = parseQuickRewindCommand(input);
      assert.ok(parsed, `Expected valid /rewind parse for ${JSON.stringify(input)}`);
      assert.equal(parsed.args, expectedArgs);
    }

    const rejectedCases = [
      "",
      "   ",
      "rewind",
      "please /rewind",
      "run /rewind 2 now",
      "/src/rewind",
      "/rewind/foo",
      "/rewind/foo.ts",
      "/rewind.ts",
      "/rewind.json",
      "/rewind-test",
      "/rewinds",
      "//rewind",
      "\\rewind",
      "/Users/alice/rewind",
      "/clear",
      "/resume 2",
    ];
    for (const input of rejectedCases) {
      assert.equal(parseQuickRewindCommand(input), null, `Expected null for ${JSON.stringify(input)}`);
    }

    // 400 randomized generated inputs
    const rand = makePrng(0x20260350);
    const words = ["auth", "登录", "cache", "fix-123", "v0.3.5", "压测", "API", "sqlite", "port:3000"];
    for (let i = 0; i < 400; i += 1) {
      const kind = Math.floor(rand() * 5);
      if (kind === 0) {
        const n = 1 + Math.floor(rand() * 25);
        const s = `/rewind ${n}`;
        assert.deepEqual(parseQuickRewindCommand(s), { raw: s, args: String(n) });
      } else if (kind === 1) {
        const n = 1 + Math.floor(rand() * 25);
        const s = `/rewind #${n}`;
        assert.deepEqual(parseQuickRewindCommand(s), { raw: s, args: `#${n}` });
      } else if (kind === 2) {
        const w = words[Math.floor(rand() * words.length)]!;
        const s = `/rewind ${w}`;
        assert.deepEqual(parseQuickRewindCommand(s), { raw: s, args: w });
      } else if (kind === 3) {
        const seg = words[Math.floor(rand() * words.length)]!;
        assert.equal(parseQuickRewindCommand(`/rewind/${seg}.ts`), null);
      } else {
        const seg = words[Math.floor(rand() * words.length)]!;
        assert.equal(parseQuickRewindCommand(`${seg} /rewind`), null);
      }
    }
  });

  it("fuzzes 1,400 randomized multi-turn conversations across extractRewindTurns, resolveRewindTurnTarget, buildRewindReplayPrompt & draft merge", () => {
    const rand = makePrng(0x55aa3501);
    const topics = [
      "重构登录回调与 Ed25519 验签",
      "修复移动端底栏宽度溢出",
      "优化 SQLite 缓存与并发读写",
      "Add Playwright E2E regression tests",
      "Debug Windows PowerShell process timeout",
      "支持 /rewind 多轮上下文回退",
      "整理 release notes 与打包脚本",
    ];
    const controlNoise = ["/clear", "/new", "/newtask", "/reset", "/rewind", "/resume", "/exit", "/quit", "   ", ""];

    let totalScenarios = 0;
    for (let c = 0; c < 350; c += 1) {
      const eventCount = Math.floor(rand() * 80);
      const events: any[] = [];
      let realUserCount = 0;

      for (let j = 0; j < eventCount; j += 1) {
        const roll = rand();
        if (roll < 0.35) {
          events.push({ kind: "assistant_text", id: `a-${c}-${j}`, ts: 1000 + j * 10, text: `reply ${j}` });
        } else if (roll < 0.48) {
          events.push({ kind: "user_message", id: `syn-${c}-${j}`, ts: 1000 + j * 10, text: "injected", synthetic: true });
        } else if (roll < 0.60) {
          const noise = controlNoise[Math.floor(rand() * controlNoise.length)]!;
          events.push({ kind: "user_message", id: `ctrl-${c}-${j}`, ts: 1000 + j * 10, text: noise });
        } else {
          realUserCount += 1;
          const topic = topics[Math.floor(rand() * topics.length)]!;
          const withControlChars = rand() < 0.2 ? `\x00\x07${topic}\r\n第二行 #${realUserCount}` : `${topic} #${realUserCount}`;
          events.push({ kind: "user_message", id: `u-${c}-${j}`, ts: 1000 + j * 10, text: withControlChars });
        }
      }

      const turns = extractRewindTurns(events);
      assert.equal(turns.length, realUserCount, `conversation ${c} turn extraction mismatch`);
      for (let k = 0; k < turns.length; k += 1) {
        assert.equal(turns[k]!.turnIndex, k + 1);
      }

      // Exercise 4 distinct argument resolution + replay scenarios per conversation -> 1,400 scenarios
      const queries = [
        "",
        "last",
        String(1 + Math.floor(rand() * Math.max(1, turns.length + 3))),
        `#${1 + Math.floor(rand() * Math.max(1, turns.length + 3))}`,
        `-${1 + Math.floor(rand() * Math.max(1, turns.length + 2))}`,
        turns.length > 0 ? topics[Math.floor(rand() * topics.length)]!.slice(0, 4) : "missing",
      ];

      for (let qIdx = 0; qIdx < 4; qIdx += 1) {
        totalScenarios += 1;
        const q = queries[(c + qIdx) % queries.length]!;
        const match = resolveRewindTurnTarget(turns, q);
        if (turns.length === 0) {
          assert.equal(match.turn, null);
          assert.equal(match.stepsBack, 1);
          assert.equal(buildRewindReplayPrompt(turns, null, true), "");
          continue;
        }
        assert.ok(match.turn !== null);
        assert.ok(match.stepsBack >= 1 && match.stepsBack <= turns.length);

        const targetIdx = turns.findIndex((t) => t.eventId === match.turn!.eventId);
        assert.equal(turns.length - targetIdx, match.stepsBack);

        const plainPrompt = buildRewindReplayPrompt(turns, match.turn!.eventId, false);
        assert.equal(plainPrompt, match.turn!.text.trim());

        const recapPrompt = buildRewindReplayPrompt(turns, match.turn!.eventId, true);
        assert.ok(recapPrompt.endsWith(match.turn!.text.trim()));
        if (targetIdx === 0) {
          assert.equal(recapPrompt, match.turn!.text.trim());
        } else {
          assert.match(recapPrompt, /^\[回退前文摘要（第 \d+–\d+ 轮/);
          // Summary lines must never contain raw NUL/BEL control characters
          const summaryHeader = recapPrompt.slice(0, recapPrompt.indexOf("\n\n[从第"));
          assert.doesNotMatch(summaryHeader, /[\x00-\x08\x0b-\x1f\x7f]/);
          const recapLines = summaryHeader.split("\n").slice(1);
          assert.ok(recapLines.length >= 1 && recapLines.length <= 6);
        }

        // Draft restoration invariants
        const existingDraft = qIdx % 2 === 0 ? "" : "补充条件：附带单测";
        const merged = restoreComposerDraftWithRewind(existingDraft, plainPrompt);
        assert.ok(merged.includes(plainPrompt));
        if (existingDraft) {
          assert.ok(merged.includes(existingDraft));
        }
      }
    }

    assert.equal(totalScenarios, 1400);
  });
});

describe("B-350-REWIND-04: 700-scenario chaos verification of detectSessionPageRewind (sliding window vs real rewind/clear)", () => {
  it("never false-triggers on forward growth/sliding windows and always catches genuine truncation/rewind/clear", () => {
    const rand = makePrng(0x99887766);
    let scenarios = 0;

    for (let i = 0; i < 700; i += 1) {
      scenarios += 1;
      const baseLen = 5 + Math.floor(rand() * 120);
      const makePage = (startPos: number, count: number, more: boolean) => {
        const events = Array.from({ length: count }, (_, idx) => ({
          kind: "user_message" as const,
          id: `ev-${startPos + idx}`,
          pos: String(startPos + idx),
          ts: 10_000 + (startPos + idx) * 100,
          text: `msg ${startPos + idx}`,
        }));
        return { events, more };
      };

      const prevWindowCount = Math.min(40, baseLen);
      const prevStart = Math.max(0, baseLen - prevWindowCount);
      const prevPage = makePage(prevStart, prevWindowCount, prevStart > 0);
      const prevSnap = buildSessionPageSnapshot(prevPage.events, prevPage.more);

      const mode = i % 5;
      if (mode === 0) {
        // Normal forward append (1..5 new events) -> MUST be "none"
        const add = 1 + Math.floor(rand() * 5);
        const nextTotal = baseLen + add;
        const nextCount = Math.min(40, nextTotal);
        const nextStart = Math.max(0, nextTotal - nextCount);
        const nextPage = makePage(nextStart, nextCount, nextStart > 0);
        const verdict = detectSessionPageRewind(prevSnap, nextPage);
        assert.equal(verdict, "none", `Forward append must not false-rewind (scenario ${i})`);
      } else if (mode === 1) {
        // Big forward jump past entire previous 40-event window -> MUST be "none"
        const jump = 45 + Math.floor(rand() * 30);
        const nextTotal = baseLen + jump;
        const nextStart = nextTotal - 40;
        const nextPage = makePage(nextStart, 40, true);
        const verdict = detectSessionPageRewind(prevSnap, nextPage);
        assert.equal(verdict, "none", `Large forward jump must not false-rewind (scenario ${i})`);
      } else if (mode === 2) {
        // Genuine in-place rewind (tail truncated backward by 1..min(baseLen-1, 15)) -> MUST be "rewind"
        const drop = 1 + Math.floor(rand() * Math.min(baseLen - 1, 15));
        const nextTotal = Math.max(1, baseLen - drop);
        const nextCount = Math.min(40, nextTotal);
        const nextStart = Math.max(0, nextTotal - nextCount);
        const nextPage = makePage(nextStart, nextCount, nextStart > 0);
        const verdict = detectSessionPageRewind(prevSnap, nextPage);
        assert.equal(verdict, "rewind", `Tail truncation must be detected as rewind (scenario ${i})`);
      } else if (mode === 3) {
        // Genuine /clear -> empty page with more=false -> MUST be "clear"
        const verdict = detectSessionPageRewind(prevSnap, { events: [], more: false });
        assert.equal(verdict, "clear", `Full clear must be detected as clear (scenario ${i})`);
      } else {
        // Empty filtered transient page with more=true -> MUST be "empty_filtered"
        const verdict = detectSessionPageRewind(prevSnap, { events: [], more: true });
        assert.equal(verdict, "empty_filtered", `Filtered page with more=true must be empty_filtered (scenario ${i})`);
      }
    }

    assert.equal(scenarios, 700);
  });
});
