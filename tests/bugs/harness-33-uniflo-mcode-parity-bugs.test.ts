import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  HARNESS_DEFAULT_THINKING_LEVELS,
  UNIFLO_HARNESS_IDS,
  buildChoiceSelectKeys,
  buildHarnessSwitchCommands,
  canonicalUnifloHarnessId,
  inferHarnessFromArgv,
  isKnownAgentHarness,
  isQuestionToolName,
  parseAskQuestionInput,
} from "../../packages/protocol/src/index.ts";
import { HcAdapter } from "../../apps/hostd/src/hc.ts";
import { LAUNCHERS } from "../../apps/hostd/src/create.ts";
import { buildFallbackResumeArgv } from "../../apps/hostd/src/sessionRestore.ts";
import { UnifloAdapter, cleanEvent, harnessId } from "../../apps/hostd/src/uniflo.ts";
import { foldName } from "../../apps/relay/src/assistant/lookup.ts";

const REPO = join(import.meta.dirname, "..", "..");

describe("B-HAR-01..05: All-33 Uniflo Harness & mcode Full-Stack Parity", () => {
  test("B-HAR-01: mcode, .mcode-launcher, and ~/.hermes/node wrapper resolve to minimax (never hermes/node/unknown)", () => {
    assert.equal(canonicalUnifloHarnessId("mcode"), "minimax");
    assert.equal(canonicalUnifloHarnessId(".mcode-launcher"), "minimax");
    assert.equal(canonicalUnifloHarnessId("minimax-code"), "minimax");
    assert.equal(canonicalUnifloHarnessId("MiniMax Code"), "minimax");
    assert.equal(harnessId("mcode"), "minimax");
    assert.equal(harnessId("mimo"), "mimocode");

    // Critical real-world Mac layout: mcode's launcher execs ~/.hermes/node/bin/node .../@minimax-ai/code/cli.js
    const mcodeArgv = [
      "/Users/demo/.hermes/node/bin/node",
      "/Users/demo/.minimax-code/releases/0.4.12/lib/node_modules/@minimax-ai/code/cli.js",
      "--session",
      "mvs_12345678",
    ];
    assert.equal(inferHarnessFromArgv(mcodeArgv), "minimax");
    assert.equal(
      HcAdapter.harness({
        address: "t-mcode",
        argv: ["/bin/zsh"],
        foreground: { argv: mcodeArgv, pid: 4242 },
      }),
      "minimax",
    );
    assert.equal(
      HcAdapter.harness({
        address: "t-mcode-2",
        argv: ["/bin/zsh"],
        foreground: { argv: ["/Users/demo/.minimax-code/releases/0.4.12/.mcode-launcher"], pid: 4243 },
      }),
      "minimax",
    );
    // Plain runtime running user code must NEVER false-match a harness
    assert.equal(inferHarnessFromArgv(["/Users/demo/.hermes/node/bin/node", "server.js"]), undefined);
  });

  test("B-HAR-02: all 33 Uniflo harnesses have assets on Desktop & Mobile, thinking defaults, switch cmds, and lookup", () => {
    assert.equal(UNIFLO_HARNESS_IDS.length, 33);
    const deskVendorSrc = readFileSync(join(REPO, "apps/desktop/src/lib/vendorLook.ts"), "utf8");
    const mobHarnessSrc = readFileSync(join(REPO, "apps/mobile/src/lib/harness.ts"), "utf8");
    const mobIconsSrc = readFileSync(join(REPO, "apps/mobile/src/lib/harnessIcons.ts"), "utf8");

    for (const id of UNIFLO_HARNESS_IDS) {
      assert.equal(canonicalUnifloHarnessId(id), id);
      assert.equal(isKnownAgentHarness(id), true, `${id} must be recognized`);
      assert.equal(harnessId(id), id);
      assert.ok((HARNESS_DEFAULT_THINKING_LEVELS[id]?.length ?? 0) >= 2, `missing thinking levels for ${id}`);

      const stickerFile = id === "claude" ? "claude-code.webp" : `${id}.webp`;
      assert.ok(
        existsSync(join(REPO, "apps/desktop/public/assets/vendors", stickerFile)),
        `missing desktop sticker ${stickerFile}`,
      );
      assert.ok(
        existsSync(join(REPO, "apps/mobile/assets/vendors", stickerFile)),
        `missing mobile sticker ${stickerFile}`,
      );
      assert.match(deskVendorSrc, new RegExp(`\\b${id}:`), `desktop LOOKS missing ${id}`);
      assert.match(mobHarnessSrc, new RegExp(`\\b${id}:`), `mobile LOOKS missing ${id}`);
      assert.match(mobIconsSrc, new RegExp(`^\\s*${id}:`, "m"), `mobile HARNESS_GLYPHS missing ${id}`);

      const sw = buildHarnessSwitchCommands(id, { modelId: "m-test", thinkingLevel: "high" });
      assert.ok(sw.commands.length > 0 || sw.interactiveOnly === true || Boolean(sw.keys?.length));
    }

    // mcode & mimo launchers + fallback resume + voice lookup
    assert.ok(LAUNCHERS.some((l) => l.id === "minimax" && l.argv[0] === "mcode"));
    assert.ok(LAUNCHERS.some((l) => l.id === "mimocode" && l.argv[0] === "mimo"));
    assert.deepEqual(
      buildFallbackResumeArgv({ harness: "mcode", sessionKey: "minimax:mvs_10d4ac657a8a44d5" }),
      ["mcode", "--session", "mvs_10d4ac657a8a44d5"],
    );
    assert.deepEqual(
      buildFallbackResumeArgv({ harness: "mimo", sessionKey: "mimocode:ses_10d4ac657a8a44d5" }),
      ["mimo", "--session", "ses_10d4ac657a8a44d5"],
    );
    assert.equal(foldName("打开 mcode"), "打开minimax");
    assert.equal(foldName("看看 mimo"), "看看mimocode");
  });

  test("B-HAR-03: non-hooked harnesses publish programPid and surface live Uniflo work status without overriding native hc status", () => {
    const mcodeAgent = HcAdapter.toAgent(
      {
        address: "t-mc",
        argv: ["/bin/zsh"],
        cwd: "/tmp/proj",
        foreground: {
          argv: ["/Users/demo/.hermes/node/bin/node", "/Users/demo/.minimax-code/releases/0.4.12/lib/node_modules/@minimax-ai/code/cli.js"],
          cwd: "/tmp/proj",
          pid: 9101,
        },
      },
      "dev1",
    );
    assert.equal(mcodeAgent.harness, "minimax");
    assert.equal(mcodeAgent.isShell, false);
    assert.equal(mcodeAgent.programPid, 9101);
    assert.equal(mcodeAgent.status, "idle");

    // Plain shell & generic command keep programPid undefined
    const gitAgent = HcAdapter.toAgent(
      { address: "t-git", argv: ["/bin/zsh"], foreground: { argv: ["git", "status"], pid: 9102 } },
      "dev1",
    );
    assert.equal(gitAgent.programPid, undefined);

    const u = new UnifloAdapter("http://127.0.0.1:1");
    u.sessions = [
      {
        key: "minimax:mvs_live_001",
        harness: "minimax",
        cwd: "/tmp/proj",
        title: "MiniMax Task",
        model: "MiniMax-M3",
        status: "work",
        pid: 9101,
        updated_at: Date.now(),
        usage: { last_context_tokens: 45_000, context_limit: 1_000_000, cost_usd: 0.12 },
      },
    ];
    const [enriched] = u.enrich(
      [mcodeAgent],
      new Map([[mcodeAgent.key, 9101]]),
      new Map(),
      new Map(),
      new Map(),
      new Set([mcodeAgent.key]),
    );
    assert.equal(enriched!.sessionKey, "minimax:mvs_live_001");
    assert.equal(enriched!.status, "working");
    assert.equal(enriched!.model, "MiniMax-M3");
    assert.equal(enriched!.contextLimit, 1_000_000);

    // Native hc status always wins when noNativeStatus does NOT contain the agent
    const [nativeIdle] = u.enrich([mcodeAgent], new Map([[mcodeAgent.key, 9101]]), new Map(), new Map(), new Map());
    assert.equal(nativeIdle!.status, "idle");
  });

  test("B-HAR-04 & B-HAR-05: universal Ask (all 33 harnesses + omp HTML form) & synthetic noise filtering", () => {
    for (const id of UNIFLO_HARNESS_IDS) {
      const keys = buildChoiceSelectKeys({
        entries: [{ key: "1", selected: false }, { key: "2", selected: false }],
        targetKey: "2",
        harness: id,
      });
      assert.deepEqual(keys, ["down", "enter"], `${id} must use arrow-key TUI navigation`);
    }
    assert.equal(isQuestionToolName("AskUserQuestion"), true);
    assert.equal(isQuestionToolName("ask_user_question"), true);
    assert.equal(isQuestionToolName("ask"), true);
    assert.equal(isQuestionToolName("ask_followup_question"), true);

    const ompHtml = parseAskQuestionInput({
      i: "Confirming deployment scope",
      html: '<form><p>Deploy to staging or production?</p><label><input type="radio" name="env" value="staging">Staging (Recommended)</label><label><input type="radio" name="env" value="prod">Production</label></form>',
    });
    assert.equal(ompHtml.questions.length, 1);
    assert.equal(ompHtml.questions[0]!.header, "Confirming deployment scope");
    assert.equal(ompHtml.questions[0]!.options.length, 2);
    assert.equal(ompHtml.questions[0]!.options[0]!.recommended, true);

    // Synthetic `[desktop-send]` marker from MiMo Code is stripped cleanly
    assert.equal(
      cleanEvent({ id: "s1", session: "mimocode:1", ts: 1, kind: "user_message", text: "[desktop-send]", synthetic: true } as any),
      null,
    );
  });
});
