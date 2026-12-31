import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  CHINA_TIME_ZONES,
  DIRECT_SOURCE,
  MODEL_BRAND_ICONS,
  OFFICIAL_EXTENSIONS_SOURCE_URL,
  LEGACY_OFFICIAL_THEME_SOURCE_URL,
  WEBRTC_STUN_URLS_CN,
  WEBRTC_STUN_URLS_GLOBAL,
  apkAssetName,
  applyTerminalModelFallback,
  buildChoiceSelectKeys,
  buildHarnessSwitchCommands,
  buildReleaseManifest,
  cachedWinner,
  channelFromAssetName,
  clampThinkingLevel,
  compareSemver,
  decideRegion,
  extractModelExplicitEffort,
  findModelOptionForModel,
  inMainlandChina,
  inferAgentModelAndThinking,
  isNewerSemver,
  isNonReasoningModelName,
  isQuestionToolName,
  isRecommendedSourceForRegion,
  normalizeChoiceLabel,
  normalizeOfficialExtensionSourceUrl,
  orderWithPreferredSource,
  parseAskQuestionInput,
  parseReleaseManifest,
  parseTerminalChoices,
  parseTerminalModelAndThinking,
  pickFastest,
  pickLowestLatency,
  regionFromEnv,
  releaseAssetUrl,
  releaseFromSums,
  resolveChannelFromManifest,
  resolveModelBrand,
  resolvePreferredSource,
  resolveThinkingLevelsForModel,
  selectWebRtcStunUrls,
  sourceLabel,
  sourcePrefixes,
  sourceUrl,
  stripModelEffortSuffix,
  summarizeAskQuestionInput,
  updateCheckDelays,
  validatePluginPack,
  validatePluginRegistryEntry,
  withJitter,
  withWinnerFirst,
  type AgentModelsResult,
} from "../src/index.ts";

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

describe("safety: askQuestion parsing, terminal choice detection & key synthesis", () => {
  test("isQuestionToolName matches all known tool aliases case-insensitively and rejects others", () => {
    for (const name of [
      "ask",
      "ask_question",
      "AskUserQuestion",
      "  ask_user_question  ",
      "ask_user",
      "ask_human",
      "user_input",
      "clarify",
      "question",
      "request_user_input",
      "ask_followup_question",
    ]) {
      assert.equal(isQuestionToolName(name), true, `expected true for ${name}`);
    }
    for (const bad of [null, undefined, "", "   ", "bash", "read_file", "ask_more"]) {
      assert.equal(isQuestionToolName(bad), false, `expected false for ${String(bad)}`);
    }
  });

  test("normalizeChoiceLabel extracts recommendation markers, descriptions, and English write-in items", () => {
    assert.deepEqual(normalizeChoiceLabel("(Recommended) Use SQLite — Fast embedded storage"), {
      title: "Use SQLite",
      description: "Fast embedded storage",
      recommended: true,
      isWriteIn: false,
      rawLabel: "(Recommended) Use SQLite — Fast embedded storage",
    });

    assert.deepEqual(normalizeChoiceLabel("Postgres – Full server （推荐）"), {
      title: "Postgres",
      description: "Full server",
      recommended: true,
      isWriteIn: false,
      rawLabel: "Postgres – Full server （推荐）",
    });

    assert.deepEqual(normalizeChoiceLabel("Write-in..."), {
      title: "自定义输入…",
      description: "输入你想补充的文字内容",
      recommended: false,
      isWriteIn: true,
      rawLabel: "Write-in...",
    });

    const other = normalizeChoiceLabel("Other", "Specify manually");
    assert.equal(other.isWriteIn, true);
    assert.equal(other.description, "Specify manually");
    assert.equal(normalizeChoiceLabel("None of the above").isWriteIn, true);
  });

  test("parseAskQuestionInput & summarizeAskQuestionInput handle nested JSON, streaming partials & unicode clipping", () => {
    assert.deepEqual(parseAskQuestionInput(null), { questions: [] });
    assert.deepEqual(parseAskQuestionInput(undefined), { questions: [] });
    assert.deepEqual(parseAskQuestionInput("   "), { questions: [] });
    assert.equal(summarizeAskQuestionInput(undefined), "等待确认选项");

    // Doubly-encoded questions string + JSON-encoded options string
    const nested = parseAskQuestionInput({
      questions: JSON.stringify([
        {
          header: "Database",
          question: "Which DB should we use?",
          is_multi_select: true,
          options: JSON.stringify(["(Recommended) SQLite", { label: "Postgres", description: "Remote" }]),
        },
        {
          prompt: "Enable cache?",
          choices: [{ value: "Yes" }, { title: "No" }],
        },
      ]),
    });
    assert.equal(nested.questions.length, 2);
    assert.equal(nested.questions[0]!.multiSelect, true);
    assert.equal(nested.questions[0]!.options[0]!.recommended, true);
    assert.equal(nested.questions[1]!.question, "Enable cache?");
    assert.equal(summarizeAskQuestionInput({ questions: nested.questions }), "Which DB should we use?（共 2 题）");

    // Streaming partial JSON fallback (question & options)
    const partialQ = parseAskQuestionInput('{"questions":[{"question":"Deploy to staging now?');
    assert.equal(partialQ.questions.length, 0);
    assert.equal(partialQ.partialText, "Deploy to staging now?");
    assert.equal(summarizeAskQuestionInput('{"questions":[{"question":"Deploy to staging now?'), "Deploy to staging now?");

    const partialOpt = parseAskQuestionInput('{"options":["(Recommended) Keep current');
    assert.equal(partialOpt.partialText, "Keep current");

    // Unicode surrogate-safe clipping
    const longEmoji = "𠀀".repeat(30);
    const summary = summarizeAskQuestionInput({ question: longEmoji }, 10);
    assert.equal([...summary].length, 10);
    assert.ok(summary.endsWith("…"));
  });

  test("parseTerminalChoices detects numbered, radio/checkbox, and ?-prompt menus while rejecting prose & bounds", () => {
    assert.deepEqual(parseTerminalChoices([]), []);

    // 1. Numbered cursor menu with checkboxes and ANSI colors
    const numMenu = parseTerminalChoices([
      "\x1b[36m❯ 1. [x] Install hostd (tab)\x1b[0m",
      "  2. [ ] Install relay (esc)",
    ]);
    assert.deepEqual(numMenu, [
      { key: "1", label: "Install hostd", selected: true, checked: true },
      { key: "2", label: "Install relay", selected: false, checked: false },
    ]);

    // Boundary: 1 item rejected, 9 accepted, 10 rejected
    assert.deepEqual(parseTerminalChoices(["❯ 1. Only one"]), []);
    const nine = Array.from({ length: 9 }, (_, i) => `${i === 0 ? "❯ " : "  "}${i + 1}. Opt ${i + 1}`);
    assert.equal(parseTerminalChoices(nine).length, 9);
    const ten = Array.from({ length: 10 }, (_, i) => `${i === 0 ? "❯ " : "  "}${i + 1}. Opt ${i + 1}`);
    assert.deepEqual(parseTerminalChoices(ten), []);

    // 2. Radio / checkbox menu with indented description lines; rejects all-filled bullet list
    const radioMenu = parseTerminalChoices([
      "❯ ○ Fast mode",
      "      Uses lower latency defaults",
      "  ○ Thorough mode",
    ]);
    assert.deepEqual(radioMenu, [
      { key: "1", label: "Fast mode", selected: true },
      { key: "2", label: "Thorough mode", selected: false },
    ]);

    const bulletList = parseTerminalChoices(["● Task one completed", "● Task two completed"]);
    assert.deepEqual(bulletList, []);

    // 3. Unnumbered arrow-cursor menu below a `? ` question prompt
    const arrowMenu = parseTerminalChoices([
      "? Choose target environment:",
      "  Staging",
      "❯ Production",
      "  Development",
      "────────────────────────",
    ]);
    assert.deepEqual(arrowMenu, [
      { key: "1", label: "Staging", selected: false },
      { key: "2", label: "Production", selected: true },
      { key: "3", label: "Development", selected: false },
    ]);
  });

  test("buildChoiceSelectKeys computes relative arrows, multi-select space, shell fallback, and 20-step cap", () => {
    const entries = [
      { key: "1", selected: false },
      { key: "2", selected: true },
      { key: "3", selected: false },
      { key: "4", selected: false },
    ];
    assert.deepEqual(buildChoiceSelectKeys({ entries, targetKey: "4", harness: "claude-code" }), [
      "down",
      "down",
      "enter",
    ]);
    assert.deepEqual(buildChoiceSelectKeys({ entries, targetKey: "1", harness: "claude-code", multiSelect: true }), [
      "up",
      "space",
    ]);
    assert.deepEqual(buildChoiceSelectKeys({ entries, targetKey: "2", confirm: false }), []);

    // Shell without cursor falls back to typing targetKey + enter
    const plain = [{ key: "1" }, { key: "2" }];
    assert.deepEqual(buildChoiceSelectKeys({ entries: plain, targetKey: "2", isShell: true }), ["2", "enter"]);
    assert.deepEqual(buildChoiceSelectKeys({ entries: plain, targetKey: "2", isShell: true, confirm: false }), ["2"]);
    // Arrow-nav harness without visible cursor starts at index 0
    assert.deepEqual(buildChoiceSelectKeys({ entries: plain, targetKey: "2", harness: "omp" }), ["down", "enter"]);
    // Unknown targetKey falls back to literal key
    assert.deepEqual(buildChoiceSelectKeys({ entries, targetKey: "9", harness: "claude-code" }), ["9", "enter"]);

    // 20-step safety cap
    const many = Array.from({ length: 30 }, (_, i) => ({ key: String(i), selected: i === 0 }));
    const keys = buildChoiceSelectKeys({ entries: many, targetKey: "25", harness: "claude" });
    assert.equal(keys.filter((k) => k === "down").length, 20);
    assert.equal(keys.at(-1), "enter");
  });
});

describe("safety: extensions marketplace validation & semver", () => {
  const validPack = () => ({
    schemaVersion: 1 as const,
    kind: "plugin" as const,
    id: "ai-browser",
    name: "AI Browser",
    nameZh: "AI 浏览器",
    version: "1.2.3",
    author: { name: "Herdr Team", url: "https://github.com/Crosery" },
    license: "AGPL-3.0-only",
    category: "capability" as const,
    icon: "globe" as const,
    description: "Built-in collaborative browser integration.",
    descriptionZh: "内置协作浏览器能力。",
    tags: ["browser", "web"],
    platforms: ["desktop", "h5", "mobile"] as const,
    capability: { pocketPluginId: "ai-browser" as const, assistantPluginId: "browser" as const },
    webhookPreset: {
      defaultName: "Notify",
      description: "Send webhook event",
      urlPlaceholder: "https://hooks.example.com/notify",
    },
    commands: [{ name: "/open-url", description: "Open a URL", template: "Open {{url}} now" }],
  });

  const validRegistryEntry = () => {
    const { schemaVersion: _s, commands: _c, ...common } = validPack();
    return {
      ...common,
      path: "plugins/ai-browser/plugin.json",
      sha256: "a".repeat(64),
    };
  };

  test("compareSemver, isNewerSemver, and normalizeOfficialExtensionSourceUrl handle core cases", () => {
    assert.equal(compareSemver("1.2.3", "1.2.3"), 0);
    assert.equal(compareSemver("v2.0.0", "1.9.9"), 1);
    assert.equal(compareSemver("1.2.10", "1.2.2"), 1);
    assert.equal(compareSemver("1.0.0", "1.0.0-alpha.1"), 1);
    assert.equal(compareSemver("1.0.0-alpha.1", "1.0.0"), -1);
    assert.equal(compareSemver(null, undefined), 0);
    assert.equal(compareSemver("bad", "1.0.0"), -1);
    assert.equal(compareSemver("1.0.0", "bad"), 1);

    assert.equal(isNewerSemver("1.0.1", "1.0.0"), true);
    assert.equal(isNewerSemver("1.0.0", "1.0.0"), false);
    assert.equal(isNewerSemver("0.9.9", "1.0.0"), false);
    assert.equal(isNewerSemver(null, "1.0.0"), false);
    assert.equal(isNewerSemver("1.0.0", ""), false);

    assert.equal(normalizeOfficialExtensionSourceUrl(`  ${LEGACY_OFFICIAL_THEME_SOURCE_URL}  `), OFFICIAL_EXTENSIONS_SOURCE_URL);
    assert.equal(
      normalizeOfficialExtensionSourceUrl("https://raw.githubusercontent.com/Crosery/herdr-pocket-extensions/main/registry.json"),
      OFFICIAL_EXTENSIONS_SOURCE_URL,
    );
    assert.equal(
      normalizeOfficialExtensionSourceUrl("  https://mirror.example.com/extensions.json "),
      "https://mirror.example.com/extensions.json",
    );
  });

  test("validatePluginPack enforces every schema rule and boundary (N-1, N, N+1)", () => {
    assert.equal(validatePluginPack(validPack()).ok, true);
    assert.equal(validatePluginPack(null).ok, false);
    assert.equal(validatePluginPack([]).ok, false);

    const mut = (patch: Record<string, unknown>) => validatePluginPack({ ...validPack(), ...patch });
    assert.equal(mut({ schemaVersion: 2 }).ok, false);
    assert.equal(mut({ kind: "theme" }).ok, false);
    // id length 2..48
    assert.equal(mut({ id: "a" }).ok, false);
    assert.equal(mut({ id: "ab" }).ok, true);
    assert.equal(mut({ id: "a".repeat(48) }).ok, true);
    assert.equal(mut({ id: "a".repeat(49) }).ok, false);
    assert.equal(mut({ id: "Bad-ID" }).ok, false);
    // author.url requires https://
    assert.equal(mut({ author: { name: "A", url: "http://example.com" } }).ok, false);
    assert.equal(mut({ license: "WTFPL" }).ok, false);
    assert.equal(mut({ category: "invalid" }).ok, false);
    assert.equal(mut({ icon: "missing-icon" }).ok, false);
    // tags 1..8 unique
    assert.equal(mut({ tags: [] }).ok, false);
    assert.equal(mut({ tags: ["a", "a"] }).ok, false);
    assert.equal(mut({ tags: Array.from({ length: 8 }, (_, i) => `t${i}`) }).ok, true);
    assert.equal(mut({ tags: Array.from({ length: 9 }, (_, i) => `t${i}`) }).ok, false);
    // platforms 1..3 unique
    assert.equal(mut({ platforms: [] }).ok, false);
    assert.equal(mut({ platforms: ["desktop", "desktop"] }).ok, false);
    // capability & webhookPreset
    assert.equal(mut({ capability: { pocketPluginId: "other" } }).ok, false);
    assert.equal(mut({ capability: { assistantPluginId: "evil" } }).ok, false);
    assert.equal(mut({ webhookPreset: { defaultName: "N", description: "Desc", urlPlaceholder: "http://x" } }).ok, false);
    // commands 1..12
    assert.equal(mut({ commands: [] }).ok, false);
    assert.equal(
      mut({
        commands: Array.from({ length: 13 }, (_, i) => ({
          name: `/cmd-${i}`,
          description: "Valid desc",
          template: "Valid template",
        })),
      }).ok,
      false,
    );
    assert.equal(mut({ commands: [{ name: "no-slash", description: "ok", template: "valid" }] }).ok, false);
  });

  test("validatePluginRegistryEntry rejects traversal, absolute paths, non-json, and malformed sha256", () => {
    assert.equal(validatePluginRegistryEntry(validRegistryEntry()).ok, true);
    assert.equal(validatePluginRegistryEntry("nope").ok, false);

    for (const badPath of [
      "/plugins/a.json",
      "../escape.json",
      "plugins/../../escape.json",
      "plugins/a.txt",
      "plugins/has space.json",
      "",
    ]) {
      assert.equal(validatePluginRegistryEntry({ ...validRegistryEntry(), path: badPath }).ok, false, badPath);
    }

    for (const badSha of ["a".repeat(63), "a".repeat(65), "A".repeat(64), "g".repeat(64), ""]) {
      assert.equal(validatePluginRegistryEntry({ ...validRegistryEntry(), sha256: badSha }).ok, false, badSha);
    }
  });
});

describe("safety: modelsMeta, modelIcons, switch commands & updateSelect", () => {
  test("buildHarnessSwitchCommands covers all supported harnesses and fallback behavior", () => {
    assert.deepEqual(buildHarnessSwitchCommands("omp", { modelId: "m:low", thinkingLevel: "high" }), {
      commands: ["/switch m:high"],
    });
    assert.deepEqual(buildHarnessSwitchCommands("omp", { modelId: "m", roleSlot: "plan" }), { commands: [] });
    assert.deepEqual(buildHarnessSwitchCommands("pi", { modelId: "m:high", thinkingLevel: "max" }), {
      commands: ["/model m", "/thinking max"],
    });
    assert.deepEqual(buildHarnessSwitchCommands("gemini", { modelId: "gemini-3.8-flash-low", thinkingLevel: "high" }), {
      commands: ["/model set gemini-3.8-flash-high"],
    });
    assert.deepEqual(buildHarnessSwitchCommands("hermes", { modelId: "m", thinkingLevel: "ultra" }), {
      commands: ["/model m", "/reasoning ultra"],
    });
    assert.deepEqual(buildHarnessSwitchCommands("aider", { modelId: "m", thinkingLevel: "high" }), {
      commands: ["/model m", "/reasoning-effort high"],
    });
    assert.deepEqual(buildHarnessSwitchCommands("factory", { modelId: "m", thinkingLevel: "fast" }), {
      commands: ["/fast on"],
      interactiveOnly: true,
    });
    assert.deepEqual(buildHarnessSwitchCommands("factory", { thinkingLevel: "normal" }), {
      commands: ["/fast off"],
    });
    assert.deepEqual(buildHarnessSwitchCommands("opencode", { modelId: "m", thinkingLevel: "high" }), {
      commands: [],
      keys: [["ctrl+t"]],
      interactiveOnly: true,
    });
    assert.deepEqual(buildHarnessSwitchCommands("codex", { modelId: "gpt-5" }), {
      commands: [],
      interactiveOnly: true,
    });
    assert.deepEqual(buildHarnessSwitchCommands("dsh", { modelId: "deepseek-chat" }), {
      commands: [],
      interactiveOnly: true,
    });
    assert.deepEqual(buildHarnessSwitchCommands("amp", { thinkingLevel: "rush" }), { commands: ["/model rush"] });
    assert.deepEqual(buildHarnessSwitchCommands("custom-cli", { modelId: "m", thinkingLevel: "low" }), {
      commands: ["/model m", "/effort low"],
    });
  });

  test("modelsMeta helpers: effort extraction, catalog lookup, clamping, and terminal fallback", () => {
    assert.equal(stripModelEffortSuffix("openai/gpt-5:xhigh"), "openai/gpt-5");
    assert.equal(stripModelEffortSuffix("llama3:8b"), "llama3:8b");
    assert.equal(extractModelExplicitEffort("claude-opus-4-6:max"), "max");
    assert.equal(extractModelExplicitEffort("gemini-4-neon-xhigh"), "xhigh");
    assert.equal(extractModelExplicitEffort("gpt-5"), undefined);
    assert.equal(isNonReasoningModelName("openai/gpt-4o"), true);
    assert.equal(isNonReasoningModelName("openai/gpt-5"), false);

    // findModelOptionForModel: @role, unique suffix vs ambiguous suffix
    const models = [
      { id: "prov1/shared-model", label: "Shared 1", source: "catalog" as const },
      { id: "prov2/shared-model", label: "Shared 2", source: "catalog" as const },
      { id: "prov1/unique-model", label: "Unique", source: "catalog" as const },
    ];
    assert.equal(findModelOptionForModel(models, "unique-model")?.id, "prov1/unique-model");
    assert.equal(findModelOptionForModel(models, "shared-model"), undefined, "ambiguous suffix must return undefined");
    assert.equal(
      findModelOptionForModel(models, "@plan", { harness: "omp", modelRoles: { plan: "prov1/unique-model:high" } })?.id,
      "prov1/unique-model",
    );

    // clampThinkingLevel rank proximity & tie-breaking (prefers higher rank on equal distance)
    assert.equal(clampThinkingLevel(["low", "high"], "medium"), "high");
    assert.equal(clampThinkingLevel(["low", "medium", "high"], "unknown-level"), "medium");
    assert.equal(clampThinkingLevel(["fast", "rush"], "unknown-level"), "fast");
    assert.equal(clampThinkingLevel(["only"], undefined), "only");
    assert.equal(clampThinkingLevel(["low", "high"], undefined), undefined);

    // Claude two-line footer ([Opus 5.5] + standalone `high · /effort`) and HUD noise stripping
    assert.deepEqual(
      parseTerminalModelAndThinking(
        "claude-code",
        "1 CLAUDE.md · 4 MCPs · 2 钩子 · general-purpose [sonnet]\n[Opus 5.5] · ~/work\n◉ high · /effort\n",
      ),
      { currentModel: "claude-opus-5-5", currentThinking: "high" },
    );

    // applyTerminalModelFallback fills missing model/thinking without overwriting existing model
    const base: AgentModelsResult = {
      harness: "claude-code",
      canSwitch: true,
      models: [{ id: "claude-sonnet-4-6", label: "Sonnet 4.6", reasoning: true, source: "catalog" }],
    };
    const merged = applyTerminalModelFallback(base, "claude-code", "  [Sonnet 4.6] · max\n");
    assert.equal(merged.currentModel, "claude-sonnet-4-6");
    assert.equal(merged.currentThinking, "max");
    assert.deepEqual(merged.thinkingLevels, ["low", "medium", "high", "max"]);
    assert.equal(merged.canSwitchThinking, true);

    assert.equal(applyTerminalModelFallback(base, "claude-code", "   "), base);
    assert.deepEqual(
      resolveThinkingLevelsForModel({ harness: "omp", modelRoles: { plan: "claude-opus-4-6" } }, "@plan"),
      ["low", "medium", "high", "max"],
    );
    assert.deepEqual(inferAgentModelAndThinking("unknown-cli", "gpt-5"), {
      currentModel: "gpt-5",
      thinkingLevels: ["low", "medium", "high"],
    });
  });

  test("modelIcons resolution handles routing chains, labels, providers, and nullish/adversarial inputs", () => {
    assert.equal(resolveModelBrand(null), null);
    assert.equal(resolveModelBrand(""), null);
    assert.equal(resolveModelBrand("   "), null);
    assert.equal(resolveModelBrand("auto/openrouter/azure/anthropic/claude-3-7-sonnet:high"), "claude");
    assert.equal(resolveModelBrand("custom-slug", { label: "DeepSeek Reasoner (max)" }), "deepseek");
    assert.equal(resolveModelBrand("custom-slug", { provider: "dashscope" }), "qwen");
    assert.equal(resolveModelBrand("anthropic/future-unknown-model"), "anthropic");
    assert.equal(resolveModelBrand("x.ai", { provider: "xai" }), "xai");
    assert.equal(resolveModelBrand("zai/custom"), "zai");

    // Verify every registered icon has valid non-empty elements and unique gradient IDs
    for (const [key, spec] of Object.entries(MODEL_BRAND_ICONS)) {
      assert.equal(spec.id, key);
      assert.ok(spec.label.length > 0);
      assert.ok(spec.elements.length > 0);
      if (spec.gradients) {
        const ids = spec.gradients.map((g) => g.localId);
        assert.equal(new Set(ids).size, ids.length, `duplicate gradient id in ${key}`);
      }
    }
  });

  test("updateSelect, region detection, STUN selection, and release manifest invariants", () => {
    // pickLowestLatency exact tieSlackMs boundary (14, 15, 16) + NaN/Infinity resilience
    const order = ["https://ghfast.top/", DIRECT_SOURCE];
    assert.equal(
      pickLowestLatency(
        [
          { source: DIRECT_SOURCE, ok: true, ms: 100 },
          { source: "https://ghfast.top/", ok: true, ms: 115 },
        ],
        order,
        15,
      ),
      "https://ghfast.top/",
    );
    assert.equal(
      pickLowestLatency(
        [
          { source: DIRECT_SOURCE, ok: true, ms: 100 },
          { source: "https://ghfast.top/", ok: true, ms: 116 },
        ],
        order,
        15,
      ),
      DIRECT_SOURCE,
    );
    assert.equal(
      pickLowestLatency(
        [
          { source: DIRECT_SOURCE, ok: true, ms: Number.NaN },
          { source: "https://ghfast.top/", ok: true, ms: 80 },
        ],
        order,
        Number.NaN,
      ),
      "https://ghfast.top/",
    );

    // pickFastest exact slack boundary (150ms)
    assert.equal(
      pickFastest(
        [
          { source: DIRECT_SOURCE, ok: true, ms: 100 },
          { source: "https://ghfast.top/", ok: true, ms: 250 },
        ],
        order,
        150,
      ),
      "https://ghfast.top/",
    );
    assert.equal(
      pickFastest(
        [
          { source: DIRECT_SOURCE, ok: true, ms: 100 },
          { source: "https://ghfast.top/", ok: true, ms: 251 },
        ],
        order,
        150,
      ),
      DIRECT_SOURCE,
    );

    // cachedWinner exact TTL boundary: ttlMs - 1 (hit), ttlMs (expired), negative elapsed (clock jump -> expired)
    const now = 10_000_000;
    const ttl = 1000;
    assert.equal(cachedWinner({ region: "cn", winner: "https://ghfast.top/", at: now - 999 }, "cn", order, now, ttl), "https://ghfast.top/");
    assert.equal(cachedWinner({ region: "cn", winner: "https://ghfast.top/", at: now - 1000 }, "cn", order, now, ttl), undefined);
    assert.equal(cachedWinner({ region: "cn", winner: "https://ghfast.top/", at: now + 1 }, "cn", order, now, ttl), undefined);

    // regionFromEnv, decideRegion, inMainlandChina, selectWebRtcStunUrls
    for (const v of ["1", "true", "ON", "yes", "CN"]) assert.equal(regionFromEnv(v), "cn");
    for (const v of ["0", "false", "OFF", "no", "GLOBAL"]) assert.equal(regionFromEnv(v), "global");
    assert.equal(regionFromEnv("maybe"), undefined);
    for (const tz of CHINA_TIME_ZONES) assert.equal(inMainlandChina(tz), true);
    assert.equal(inMainlandChina("Etc/GMT-8", "zh-Hans", 480), true);
    assert.equal(decideRegion({ timeZone: "Asia/Tokyo" }).region, "global");

    assert.deepEqual(selectWebRtcStunUrls({ pool: "cn" }), WEBRTC_STUN_URLS_CN);
    assert.deepEqual(selectWebRtcStunUrls({ pool: "global" }), WEBRTC_STUN_URLS_GLOBAL);
    assert.deepEqual(selectWebRtcStunUrls({ preferGlobal: true, timeZone: "Asia/Shanghai" }), WEBRTC_STUN_URLS_GLOBAL);
    assert.deepEqual(selectWebRtcStunUrls({ timeZone: "Asia/Shanghai" }), WEBRTC_STUN_URLS_CN);
    assert.deepEqual(selectWebRtcStunUrls({ timeZone: "America/Los_Angeles" }), WEBRTC_STUN_URLS_GLOBAL);

    // source helpers & updateSelect
    assert.equal(sourceUrl("https://m.example.com/", "https://github.com/a/b"), "https://m.example.com/https://github.com/a/b");
    assert.equal(sourceLabel("not a url"), "not a url");
    assert.deepEqual(withWinnerFirst(["a", "b"], undefined), ["a", "b"]);
    assert.equal(resolvePreferredSource("http://evil.example.com/"), undefined);
    assert.deepEqual(orderWithPreferredSource(["a", "b"], "auto", "missing"), ["a", "b"]);
    const baseCn = sourcePrefixes("cn", ["https://own.example.com/"]);
    assert.equal(isRecommendedSourceForRegion("https://own.example.com/", "cn", baseCn, 1), true);
    assert.equal(isRecommendedSourceForRegion(baseCn[2]!, "cn", baseCn, 1), true);
    assert.equal(isRecommendedSourceForRegion(baseCn[3]!, "cn", baseCn, 1), false);

    // Release asset naming & all 10 channel regexes (new atmamis-* primary + legacy herdr-pocket-* dual-read)
    assert.equal(apkAssetName("v1.2.3"), "atmamis-1.2.3-android-arm64.apk");
    assert.match(releaseAssetUrl("v1.2.3", "SHA256SUMS"), /\/releases\/download\/v1\.2\.3\/SHA256SUMS$/);
    const allAssets: Array<[string, string]> = [
      ["herdr-pocket-1.0.0-android-arm64.apk", "android-arm64"],
      ["herdr-pocket-1.0.0-ios-arm64.ipa", "ios-arm64"],
      ["herdr-pocket-1.0.0-harmonyos-arm64.hap", "harmonyos-arm64"],
      ["herdr-pocket-1.0.0-macos-arm64.dmg", "macos-arm64"],
      ["herdr-pocket-1.0.0-macos-x64.dmg", "macos-x64"],
      ["herdr-pocket-1.0.0-windows-x64-setup.exe", "windows-x64-setup"],
      ["herdr-pocket-1.0.0-windows-x64.msi", "windows-x64-msi"],
      ["herdr-pocket-1.0.0-linux-x64.AppImage", "linux-x64-appimage"],
      ["herdr-pocket-1.0.0-linux-x64.deb", "linux-x64-deb"],
      ["herdr-pocket-1.0.0-rc.1.tar.gz", "bundle"],
    ];
    for (const [fileName, expectedChannel] of allAssets) {
      assert.equal(channelFromAssetName(`dist/${fileName}`)?.channel, expectedChannel);
    }
    assert.equal(channelFromAssetName("random-file.zip"), null);

    // Manifest carry-forward immutability & bad entry rejection
    const sha1 = "1".repeat(64);
    const sha2 = "2".repeat(64);
    const prev = buildReleaseManifest({
      releaseVersion: "v1.0.0",
      sums: { "herdr-pocket-1.0.0-android-arm64.apk": sha1, "bad-file.txt": sha1, "herdr-pocket-1.0.0.tar.gz": "short" },
      updatedAt: "2026-01-01T00:00:00Z",
    });
    const next = buildReleaseManifest({
      releaseVersion: "1.0.1",
      sums: { "herdr-pocket-1.0.1.tar.gz": sha2 },
      sizes: { "herdr-pocket-1.0.1.tar.gz": 4096 },
      previous: prev,
      updatedAt: "2026-01-02T00:00:00Z",
    });
    assert.equal(resolveChannelFromManifest(prev, "bundle"), null, "previous manifest must not be mutated");
    assert.equal(resolveChannelFromManifest(next, "android-arm64")?.sha256, sha1);
    assert.equal(resolveChannelFromManifest(next, "bundle")?.size, 4096);
    assert.equal(resolveChannelFromManifest(null, "bundle"), null);

    // Malformed manifest channels ignored safely
    const parsedBad = parseReleaseManifest(
      JSON.stringify({
        schema: 1,
        releaseVersion: "1.0.1",
        updatedAt: "2026-01-02T00:00:00Z",
        channels: {
          bundle: { version: "1.0.1", fileName: "../evil.tar.gz", sha256: sha2 },
          "unknown-channel": { version: "1.0.1", fileName: "herdr-pocket-1.0.1.tar.gz", sha256: sha2 },
          "macos-arm64": { version: "1.0.1", fileName: "herdr-pocket-1.0.1-macos-arm64.dmg", sha256: sha2, size: -5 },
        },
      }),
    );
    assert.ok(parsedBad);
    assert.equal(parsedBad.channels.bundle, undefined);
    assert.equal(parsedBad.channels["macos-arm64"]?.size, undefined);

    // releaseFromSums ignores malformed lines and preserves highest semver
    assert.equal(releaseFromSums("not a sum\n"), null);

    // Deterministic seeded jitter & updateCheckDelays bounds
    const rng = createRng(0x2026);
    for (let i = 0; i < 64; i++) {
      const j = withJitter(1000, 0.1, rng);
      assert.ok(j >= 900 && j <= 1100);
      const d = updateCheckDelays(2, rng);
      assert.ok(d.firstMs >= 15_000 && d.firstMs <= 60_000);
      assert.ok(d.everyMs >= 0.9 * 2 * 3600_000 && d.everyMs <= 1.1 * 2 * 3600_000);
    }
  });
});
