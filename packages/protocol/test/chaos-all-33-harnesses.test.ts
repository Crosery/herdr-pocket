import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ALL_KNOWN_HARNESS_IDS,
  HARNESS_DEFAULT_THINKING_LEVELS,
  HARNESS_REGISTRY,
  UNIFLO_HARNESS_IDS,
  buildChoiceSelectKeys,
  buildHarnessSwitchCommands,
  canonicalUnifloHarnessId,
  inferAgentModelAndThinking,
  inferHarnessFromArgv,
  isAskQuestionResultOutput,
  isKnownAgentHarness,
  isQuestionToolName,
  isUnifloHarness,
  normalizeSwitchHarness,
  parseAskQuestionInput,
  parseTerminalChoices,
  shouldSuppressAskFallback,
  summarizeAskQuestionInput,
} from "../src/index.ts";

function makeRng(seed0: number) {
  let s = seed0 >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

describe("CHAOS-PROTO-01: Exhaustive 33-harness SSOT & 5,000-case adversarial argv/alias fuzz", () => {
  test("every registered harness ID, primaryBin, alias, and label round-trips deterministically", () => {
    assert.equal(UNIFLO_HARNESS_IDS.length, 33);
    assert.equal(ALL_KNOWN_HARNESS_IDS.length, 38);

    for (const entry of HARNESS_REGISTRY) {
      assert.equal(canonicalUnifloHarnessId(entry.id), entry.id);
      assert.equal(canonicalUnifloHarnessId(entry.id.toUpperCase()), entry.id);
      assert.equal(canonicalUnifloHarnessId(`  ${entry.label}  `), entry.id);
      assert.equal(canonicalUnifloHarnessId(entry.primaryBin), entry.id);
      assert.equal(canonicalUnifloHarnessId(`/usr/local/bin/${entry.primaryBin}`), entry.id);
      assert.equal(canonicalUnifloHarnessId(`C:\\Tools\\${entry.primaryBin}.exe`), entry.id);
      assert.equal(isKnownAgentHarness(entry.id), true);
      assert.equal(isUnifloHarness(entry.id), entry.inUniflo);
      assert.ok((HARNESS_DEFAULT_THINKING_LEVELS[entry.id]?.length ?? 0) >= 2, `missing thinking levels for ${entry.id}`);

      for (const alias of entry.aliases) {
        assert.equal(canonicalUnifloHarnessId(alias), entry.id, `alias ${alias} -> ${entry.id}`);
        assert.equal(isKnownAgentHarness(alias), true, `alias ${alias} must be known`);
        assert.equal(inferHarnessFromArgv([alias, "--help"]), entry.id, `argv[${alias}] -> ${entry.id}`);
        assert.equal(
          inferHarnessFromArgv(["/opt/bin/node", `/home/u/.pkg/${alias}.js`]),
          entry.id,
          `node-wrapped ${alias} -> ${entry.id}`,
        );
      }

      // Switch commands & model thinking never throw for any harness or alias
      const norm = normalizeSwitchHarness(entry.primaryBin);
      assert.ok(norm && norm !== "generic", `normalizeSwitchHarness(${entry.primaryBin}) returned ${norm}`);
      const plan = buildHarnessSwitchCommands(entry.primaryBin, { modelId: "test-model", thinkingLevel: "high" });
      assert.ok(plan.commands.length > 0 || plan.interactiveOnly === true || Boolean(plan.keys?.length));
      const inferred = inferAgentModelAndThinking(entry.primaryBin, undefined);
      assert.ok(Array.isArray(inferred.thinkingLevels));
    }
  });

  test("5,000 adversarial argv/path/prototype-pollution/unicode inputs never throw or misclassify shells/user scripts", () => {
    const rand = makeRng(0xbadc0de);
    const badInputs = [
      "",
      "   ",
      "__proto__",
      "constructor",
      "toString",
      "hasOwnProperty",
      "valueOf",
      "zsh",
      "bash",
      "sh",
      "fish",
      "pwsh",
      "git",
      "vim",
      "htop",
      "node",
      "python3",
      "/Users/u/.hermes/node/bin/node",
      "/Users/u/.minimax/bin/node",
      "/Users/u/.minimax-code/node/bin/node",
      "/Users/u/.claude/node/bin/node",
      "a".repeat(4096),
      "\0\x1b[31mclaude\x1b[0m",
      "../../../etc/passwd",
      "mcode; rm -rf /",
    ];
    for (const bad of badInputs) {
      assert.doesNotThrow(() => canonicalUnifloHarnessId(bad));
      assert.doesNotThrow(() => isKnownAgentHarness(bad));
      assert.doesNotThrow(() => normalizeSwitchHarness(bad));
      assert.equal(isKnownAgentHarness(bad), false, `adversarial input must not match known harness: ${bad.slice(0, 40)}`);
    }

    // Never false-classify internal omp sub-workers or generic user scripts under harness home directories
    assert.equal(inferHarnessFromArgv(["bun", "/u/.omp/cli.js", "--__omp_worker"]), undefined);
    assert.equal(inferHarnessFromArgv(["/Users/u/.hermes/node/bin/node", "index.js"]), undefined);
    assert.equal(inferHarnessFromArgv(["python3", "/Users/u/app/main.py"]), undefined);
    assert.equal(inferHarnessFromArgv(["git", "commit", "-m", "mcode"]), undefined);

    // 5,000 randomized fuzz argvs combining runtimes, flags, paths, and markers
    const runtimes = ["node", "/Users/u/.hermes/node/bin/node", "bun", "python3", "sh", "env", "git", "vim"];
    const noiseTokens = ["-e", "--flag=1", "--session", "abc12345", "server.js", "app.py", "build.mjs", "", "\0", "🚀"];
    const t0 = performance.now();
    for (let i = 0; i < 5_000; i += 1) {
      const len = 1 + Math.floor(rand() * 6);
      const argv: string[] = [runtimes[Math.floor(rand() * runtimes.length)]!];
      for (let j = 1; j < len; j += 1) {
        if (rand() < 0.25) {
          const entry = HARNESS_REGISTRY[Math.floor(rand() * HARNESS_REGISTRY.length)]!;
          const marker = entry.argvPathMarkers?.[0] ?? `/${entry.primaryBin}`;
          argv.push(`/opt/pkg${marker}/cli.js`);
        } else {
          argv.push(noiseTokens[Math.floor(rand() * noiseTokens.length)]!);
        }
      }
      const res = inferHarnessFromArgv(argv);
      if (argv[0] === "git" || argv[0] === "vim") {
        assert.equal(res, undefined, `non-runtime command ${argv[0]} must never be hijacked by args`);
      } else if (res !== undefined) {
        assert.equal(isKnownAgentHarness(res), true);
      }
    }
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 400, `5,000 argv fuzz iterations took ${elapsed.toFixed(1)}ms (budget <400ms)`);
  });
});

describe("CHAOS-PROTO-02: Universal Ask/Question/HTML-Form/Terminal-Choice 2,000-case torture", () => {
  test("parses all harness ask formats + 1,000 malformed HTML/JSON/partial payloads cleanly at sub-ms latency", () => {
    const tools = [
      "ask",
      "ask_question",
      "AskUserQuestion",
      "ask_user_question",
      "ask_followup_question",
      "request_user_input",
      "prompt_user",
      "confirm_action",
    ];
    for (const t of tools) assert.equal(isQuestionToolName(t), true);
    assert.equal(isQuestionToolName("bash"), false);
    assert.equal(isQuestionToolName("task_output"), false);

    // Cline / Roo follow_up + suggestions format
    const clineAsk = parseAskQuestionInput({
      question: "Which test runner should we configure?",
      follow_up: ["Vitest (Recommended)", "Node test runner", "Other"],
    });
    assert.equal(clineAsk.questions.length, 1);
    assert.equal(clineAsk.questions[0]!.options.length, 3);
    assert.equal(clineAsk.questions[0]!.options[0]!.recommended, true);
    assert.equal(clineAsk.questions[0]!.options[2]!.isWriteIn, true);

    // OMP HTML checkbox form with script injection attempt (must be stripped!)
    const ompCheckbox = parseAskQuestionInput({
      i: "Scope confirmation",
      html: '<form><script>alert(1)</script><p>Select services to keep:</p><label><input type="checkbox" value="a">Gateway</label><label><input type="checkbox" value="b">Relay</label></form>',
    });
    assert.equal(ompCheckbox.questions.length, 1);
    assert.equal(ompCheckbox.questions[0]!.multiSelect, true);
    assert.deepEqual(
      ompCheckbox.questions[0]!.options.map((o) => o.title),
      ["Gateway", "Relay"],
    );
    assert.ok(!ompCheckbox.questions[0]!.question.includes("alert(1)"));
    assert.ok(!summarizeAskQuestionInput(ompCheckbox).includes("<form>"));

    // 1,000 adversarial malformed JSON / huge HTML / deep nesting payloads
    const rand = makeRng(0xfeed1234);
    const t0 = performance.now();
    for (let i = 0; i < 1_000; i += 1) {
      const kind = i % 4;
      const payload =
        kind === 0
          ? `{"questions":"[{\\"question\\":\\"Q${i}\\",\\"options\\":[\\"A\\",\\"B\\"` // truncated partial JSON
          : kind === 1
            ? { i: `Title ${i}`, html: `<form>${"<label>Opt</label>".repeat(1 + (i % 5))}${"<div>".repeat(20)}${rand()}</form>` }
            : kind === 2
              ? { questions: Array.from({ length: 1 + (i % 4) }, (_, k) => ({ question: `Q${k}?`, options: ["Opt 1", "Opt 2", "Other"] })) }
              : "not-json-{{{<<<>>>" + "x".repeat(i % 200);
      const parsed = parseAskQuestionInput(payload);
      assert.ok(Array.isArray(parsed.questions));
      const summary = summarizeAskQuestionInput(payload, 80);
      assert.ok(typeof summary === "string" && [...summary].length <= 80);
    }
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 300, `1,000 ask fuzz parses took ${elapsed.toFixed(1)}ms (budget <300ms)`);

    // Result detection across harnesses
    assert.equal(isAskQuestionResultOutput("User selected: Option A", clineAsk.questions), true);
    assert.equal(isAskQuestionResultOutput("User approved tool execution", clineAsk.questions), true);
    assert.equal(isAskQuestionResultOutput("Command exited with code 0\nA1: fake", clineAsk.questions), false);

    // Terminal choice & key synthesis across ALL 38 known harnesses + shell
    const screen = [
      "Do you want to run `pnpm test`?",
      "❯ 1. Yes, allow once",
      "  2. Yes, always allow for this project",
      "  3. No, cancel (esc)",
    ];
    const choices = parseTerminalChoices(screen);
    assert.equal(choices.length, 3);
    for (const h of ALL_KNOWN_HARNESS_IDS) {
      assert.deepEqual(
        buildChoiceSelectKeys({ entries: choices, targetKey: "3", harness: h }),
        ["down", "down", "enter"],
      );
      // Even without a parsed cursor glyph on screen, known agent TUIs must still use arrow navigation!
      assert.deepEqual(
        buildChoiceSelectKeys({
          entries: [
            { key: "1", selected: false },
            { key: "2", selected: false },
          ],
          targetKey: "2",
          harness: h,
        }),
        ["down", "enter"],
        `cursorless arrow nav failed for ${h}`,
      );
    }
    // Anti-zombie guard
    assert.equal(
      shouldSuppressAskFallback({
        callId: "c1",
        agentStatus: "working",
        hasQuestionInteraction: false,
        choiceLines: ["Working on fix..."],
        submittedCallId: "c1",
      }),
      true,
    );
  });
});
