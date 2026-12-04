import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ALL_BUILTIN_SLASH_COMMANDS,
  BUILTIN_SLASH_CATALOGS,
  classifySlashAction,
  getBuiltinSlashCommands,
  isDestructiveSlashCommand,
  isPathLikeSlashToken,
  isSlashCommandAutoSendSafe,
  matchesOptimisticCommand,
  matchesOptimisticCommandInNotes,
  normalizeLeadingBackslashCommand,
  normalizeSlashHarnessId,
  parseLocalCommandOutputTag,
  parseModelSwitchText,
  type Agent,
  type SessionStreamEvent,
  type SlashCommandActionKind,
  type SlashCommandEffect,
  type SlashCommandItem,
  type StreamEvent,
  type TerminalSendResult,
} from "../src/index.ts";

describe("slash SSOT: isPathLikeSlashToken & backslash normalization", () => {
  test("isPathLikeSlashToken rejects filesystem paths while allowing slash commands", () => {
    const pathInputs = [
      "/src/app.ts",
      "/foo/bar",
      "/Users/a",
      "  /Users/demo/project/file.tsx inspect this",
      "c:\\foo",
      "C:\\Users\\demo\\notes.md",
      "D:/work/repo",
      "//server/share/file",
      "~/Documents/readme.md",
      "./relative/file.ts",
      "../parent/file.ts",
      ".\\win\\file.ts",
      "..\\win\\file.ts",
      "/foo\\bar",
      "\\Users\\demo",
      "\\\\unc\\share",
    ];
    for (const input of pathInputs) {
      assert.equal(isPathLikeSlashToken(input), true, `expected path-like: ${JSON.stringify(input)}`);
      assert.equal(classifySlashAction(input), null, `expected null classification for path: ${JSON.stringify(input)}`);
    }

    const nonPaths = [
      "",
      "   ",
      "hello world",
      "/clear",
      "/plugin:cmd",
      "/my-plugin:deploy-v2",
      "/review /src/app.ts",
      "/add-dir /Users/demo/project",
      "\\clear",
      "\\btw what is this",
    ];
    for (const input of nonPaths) {
      assert.equal(isPathLikeSlashToken(input), false, `expected non-path: ${JSON.stringify(input)}`);
    }
  });

  test("normalizeLeadingBackslashCommand normalizes known commands and leaves paths/unknowns untouched", () => {
    assert.equal(normalizeLeadingBackslashCommand("\\clear"), "/clear");
    assert.equal(normalizeLeadingBackslashCommand("  \\btw check logs"), "  /btw check logs");
    assert.equal(normalizeLeadingBackslashCommand("\\model opus"), "/model opus");
    assert.equal(normalizeLeadingBackslashCommand("\\reasoning high"), "/reasoning high");
    assert.equal(
      normalizeLeadingBackslashCommand("\\mycustom arg", [
        { name: "/mycustom", description: "custom", source: "project" },
      ]),
      "/mycustom arg",
    );

    // Paths and unknown backslash tokens stay unchanged
    assert.equal(normalizeLeadingBackslashCommand("\\Users\\alice"), "\\Users\\alice");
    assert.equal(normalizeLeadingBackslashCommand("\\alpha + \\beta"), "\\alpha + \\beta");
    assert.equal(normalizeLeadingBackslashCommand("/clear"), "/clear");

    // classifySlashAction requires opt-in normalizeBackslash
    assert.equal(classifySlashAction("\\clear"), null);
    const normalized = classifySlashAction("  \\CLEAR  ", "claude", { normalizeBackslash: true });
    assert.ok(normalized);
    assert.equal(normalized.command, "/clear");
    assert.equal(normalized.actionKind, "session_reset");
  });
});

describe("slash SSOT: classifySlashAction 4-quadrant semantics", () => {
  test("classifies every SlashCommandActionKind and exact flag matrix", () => {
    const cases: Array<{
      input: string;
      harness?: string;
      opts?: { hasAttachments?: boolean; hasThinkingLevels?: boolean };
      kind: SlashCommandActionKind;
      suppressBubble: boolean;
      expectsReply: boolean;
      clearBoundary: boolean;
      destructiveNoArg: boolean;
    }> = [
      // local_ui
      { input: "/usage", kind: "local_ui", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/usage-limits", kind: "local_ui", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/model", kind: "local_ui", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/models", kind: "local_ui", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/switch", harness: "omp", kind: "local_ui", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/effort", opts: { hasThinkingLevels: true }, kind: "local_ui", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/thinking", opts: { hasThinkingLevels: true }, kind: "local_ui", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/reasoning", opts: { hasThinkingLevels: true }, kind: "local_ui", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: false },

      // side_channel
      { input: "/btw why did test fail?", kind: "side_channel", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "  /BTW\nline 1\nline 2", kind: "side_channel", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: false },

      // model_switch
      { input: "/model claude-opus-4-6", kind: "model_switch", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/model set gemini-2.5-pro", harness: "gemini", kind: "model_switch", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/switch openai/gpt-5:high", harness: "omp", kind: "model_switch", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/effort xhigh", kind: "model_switch", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/thinking max", harness: "pi", kind: "model_switch", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/reasoning high", harness: "hermes", kind: "model_switch", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/reasoning-effort medium", harness: "aider", kind: "model_switch", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: false },

      // session_reset
      { input: "/clear", kind: "session_reset", suppressBubble: true, expectsReply: false, clearBoundary: true, destructiveNoArg: true },
      { input: "  /NEW  ", kind: "session_reset", suppressBubble: true, expectsReply: false, clearBoundary: true, destructiveNoArg: true },
      { input: "/reset", kind: "session_reset", suppressBubble: true, expectsReply: false, clearBoundary: true, destructiveNoArg: true },
      { input: "/fresh", harness: "omp", kind: "session_reset", suppressBubble: true, expectsReply: false, clearBoundary: true, destructiveNoArg: true },
      { input: "/new auth-refactor", harness: "hermes", kind: "session_reset", suppressBubble: true, expectsReply: false, clearBoundary: true, destructiveNoArg: false },

      // session_compact
      { input: "/compact", kind: "session_compact", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/compact keep error logs", kind: "session_compact", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/compress", harness: "gemini", kind: "session_compact", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/smol", harness: "cline", kind: "session_compact", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/shake", harness: "omp", kind: "session_compact", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/handoff", harness: "omp", kind: "session_compact", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: false },

      // session_switch
      { input: "/resume sess-123", kind: "session_switch", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/rewind 2", kind: "session_switch", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/undo", kind: "session_switch", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: true },
      { input: "/rollback", kind: "session_switch", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: true },
      { input: "/archive", kind: "session_switch", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: true },
      { input: "/delete", kind: "session_switch", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: true },
      { input: "/fork", kind: "session_switch", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: false },

      // mode_toggle
      { input: "/plan", kind: "mode_toggle", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/plan on", kind: "mode_toggle", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/fast", kind: "mode_toggle", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/fast off", kind: "mode_toggle", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/vim", kind: "mode_toggle", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/mode architect", harness: "cline", kind: "mode_toggle", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: false },

      // viewer
      { input: "/status", kind: "viewer", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/help", kind: "viewer", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/cost", kind: "viewer", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/context", kind: "viewer", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/diff", kind: "viewer", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/diff staged", harness: "hermes", kind: "viewer", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/memory show", harness: "gemini", kind: "viewer", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/usage reset", harness: "hermes", kind: "viewer", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: false },

      // interactive_picker
      { input: "/resume", kind: "interactive_picker", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/rewind", kind: "interactive_picker", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: true },
      { input: "/mcp", kind: "interactive_picker", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/permissions", kind: "interactive_picker", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/memory", kind: "interactive_picker", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/effort", opts: { hasThinkingLevels: false }, kind: "interactive_picker", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: false },
      { input: "/review", harness: "codex", kind: "interactive_picker", suppressBubble: false, expectsReply: false, clearBoundary: false, destructiveNoArg: false },

      // lifecycle_exit
      { input: "/exit", kind: "lifecycle_exit", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: true },
      { input: "/quit", kind: "lifecycle_exit", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: true },
      { input: "/logout", kind: "lifecycle_exit", suppressBubble: true, expectsReply: false, clearBoundary: false, destructiveNoArg: true },

      // prompt_turn
      { input: "/plan refactor auth module", kind: "prompt_turn", suppressBubble: false, expectsReply: true, clearBoundary: false, destructiveNoArg: false },
      { input: "/review", harness: "claude", kind: "prompt_turn", suppressBubble: false, expectsReply: true, clearBoundary: false, destructiveNoArg: false },
      { input: "/review main", harness: "codex", kind: "prompt_turn", suppressBubble: false, expectsReply: true, clearBoundary: false, destructiveNoArg: false },
      { input: "/init", kind: "prompt_turn", suppressBubble: false, expectsReply: true, clearBoundary: false, destructiveNoArg: false },
      { input: "/plugin:cmd --dry-run\ncheck all modules", kind: "prompt_turn", suppressBubble: false, expectsReply: true, clearBoundary: false, destructiveNoArg: false },
      { input: "/my-custom-skill arg1", kind: "prompt_turn", suppressBubble: false, expectsReply: true, clearBoundary: false, destructiveNoArg: false },
    ];

    for (const tc of cases) {
      const res = classifySlashAction(tc.input, tc.harness, tc.opts);
      assert.ok(res, `expected parsed result for ${JSON.stringify(tc.input)}`);
      assert.equal(res.actionKind, tc.kind, `actionKind mismatch for ${JSON.stringify(tc.input)}`);
      assert.equal(res.suppressesOptimisticBubble, tc.suppressBubble, `suppressesOptimisticBubble mismatch for ${tc.input}`);
      assert.equal(res.expectsAssistantReply, tc.expectsReply, `expectsAssistantReply mismatch for ${tc.input}`);
      assert.equal(res.blocksSteer, true, `blocksSteer must be true for ${tc.input}`);
      assert.equal(res.isClearBoundary, tc.clearBoundary, `isClearBoundary mismatch for ${tc.input}`);
      assert.equal(res.isDestructiveNoArg, tc.destructiveNoArg, `isDestructiveNoArg mismatch for ${tc.input}`);
      assert.equal(res.autoSendSafe, false, `autoSendSafe must always be false for ${tc.input}`);
      assert.equal(isSlashCommandAutoSendSafe(res.command), false);
    }
  });

  test("attachment safety degrades control commands to prompt_turn while preserving /btw side_channel", () => {
    const degraded = [
      "/clear",
      "/new",
      "/reset",
      "/fresh",
      "/usage",
      "/compact",
      "/exit",
      "/quit",
      "/logout",
      "/model",
      "/model opus",
      "/effort",
      "/effort high",
      "/thinking max",
      "/reasoning high",
    ];
    for (const cmd of degraded) {
      const res = classifySlashAction(cmd, "claude", { hasAttachments: true });
      assert.ok(res, `expected result for ${cmd}`);
      assert.equal(res.suppressedByAttachments, true, `expected suppressedByAttachments for ${cmd}`);
      assert.equal(res.actionKind, "prompt_turn", `expected prompt_turn degradation for ${cmd}`);
      assert.notEqual(res.baseActionKind, "prompt_turn", `expected non-prompt baseActionKind for ${cmd}`);
      assert.equal(res.suppressesOptimisticBubble, false);
      assert.equal(res.expectsAssistantReply, true);
      assert.equal(res.isClearBoundary, false);
      assert.equal(res.isDestructiveNoArg, false);
      assert.equal(res.blocksSteer, true);
    }

    // /btw remains side_channel even when attachments are present
    const btw = classifySlashAction("/btw summarize this image", "claude", { hasAttachments: true });
    assert.ok(btw);
    assert.equal(btw.actionKind, "side_channel");
    assert.equal(btw.suppressedByAttachments, false);
  });

  test("handles leading whitespace, multiline args, colon/hyphen names, and rejects bare / or prose", () => {
    const multi = classifySlashAction("  \n\t/my-plugin:deploy-v2  --env=prod\nline 2\nline 3  ");
    assert.ok(multi);
    assert.equal(multi.command, "/my-plugin:deploy-v2");
    assert.equal(multi.bare, "my-plugin:deploy-v2");
    assert.equal(multi.args, "--env=prod\nline 2\nline 3");
    assert.equal(multi.hasArgs, true);

    for (const nonCmd of ["", "   ", "/", "/   ", "/\n", "hello /clear", "run a/b test", "/!bad", "/?help"]) {
      assert.equal(classifySlashAction(nonCmd), null, `expected null for ${JSON.stringify(nonCmd)}`);
    }

    assert.equal(isDestructiveSlashCommand("/clear"), true);
    assert.equal(isDestructiveSlashCommand("delete"), true);
    assert.equal(isDestructiveSlashCommand("/help"), false);
  });
});

describe("slash SSOT: unified 24+ harness catalogs", () => {
  test("covers every required harness and alias with strict superset commands and actionKind annotations", () => {
    const requiredHarnesses = [
      "claude",
      "codex",
      "gemini",
      "antigravity",
      "omp",
      "pi",
      "opencode",
      "kilo",
      "dsh",
      "hermes",
      "grok",
      "codebuddy",
      "cursor",
      "qoder",
      "qwen",
      "cline",
      "roo",
      "goose",
      "amp",
      "copilot",
      "kiro",
      "kimi",
      "minimax",
      "mimocode",
      "zcode",
      "factory",
      "aider",
      "generic",
    ];
    for (const h of requiredHarnesses) {
      assert.ok(Object.hasOwn(BUILTIN_SLASH_CATALOGS, h), `missing catalog for ${h}`);
      const cmds = getBuiltinSlashCommands(h);
      assert.ok(cmds.length >= 8, `catalog too small for ${h}: ${cmds.length}`);
      const names = new Set(cmds.map((c) => c.name.toLowerCase()));
      assert.equal(names.size, cmds.length, `duplicate commands in ${h}`);
      assert.ok(names.has("/help"), `${h} must include /help`);
      assert.ok(names.has("/usage"), `${h} must include /usage`);
      assert.ok(names.has("/btw"), `${h} must include /btw`);
      assert.ok(names.has("/model"), `${h} must include /model`);
      for (const item of cmds) {
        assert.ok(item.name.startsWith("/"), `command name must start with /: ${item.name}`);
        assert.ok(item.actionKind, `missing actionKind on ${h}:${item.name}`);
      }
    }

    // Key per-harness commands verified explicitly
    const has = (h: string, name: string) => getBuiltinSlashCommands(h).some((c) => c.name === name);
    assert.equal(has("claude", "/reset"), true);
    assert.equal(has("claude", "/clear"), true);
    assert.equal(has("claude", "/compact"), true);
    assert.equal(has("claude", "/effort"), true);
    assert.equal(has("claude", "/thinking"), true);
    assert.equal(has("claude", "/rewind"), true);
    assert.equal(has("claude", "/plan"), true);
    assert.equal(has("claude", "/fast"), true);
    assert.equal(has("claude", "/permissions"), true);
    assert.equal(has("claude", "/memory"), true);
    assert.equal(has("claude", "/exit"), true);

    assert.equal(has("codex", "/new"), true);
    assert.equal(has("codex", "/plan"), true);
    assert.equal(has("codex", "/exit"), true);
    assert.equal(has("gemini", "/compress"), true);
    assert.equal(has("gemini", "/model"), true);
    assert.equal(has("cursor", "/compress"), true);
    assert.equal(has("omp", "/switch"), true);
    assert.equal(has("omp", "/effort"), true);
    assert.equal(has("omp", "/fresh"), true);
    assert.equal(has("pi", "/thinking"), true);
    assert.equal(has("pi", "/new"), true);
    assert.equal(has("hermes", "/reasoning"), true);
    assert.equal(has("aider", "/reasoning-effort"), true);
    assert.equal(has("aider", "/reset"), true);

    // Alias canonicalization, shell exclusion, and defensive cloning
    assert.equal(normalizeSlashHarnessId("claude-code"), "claude");
    assert.equal(normalizeSlashHarnessId("oh-my-pi"), "omp");
    assert.equal(normalizeSlashHarnessId("agy"), "antigravity");
    assert.equal(normalizeSlashHarnessId("mcode"), "minimax");
    assert.equal(normalizeSlashHarnessId(""), "generic");
    assert.deepEqual(getBuiltinSlashCommands("claude", true), []);

    const cloned = getBuiltinSlashCommands("claude");
    cloned[0]!.description = "MUTATED";
    assert.notEqual(BUILTIN_SLASH_CATALOGS.claude![0]!.description, "MUTATED");
    assert.ok(ALL_BUILTIN_SLASH_COMMANDS.length >= 100);
  });
});

describe("slash SSOT: optimistic command matching, notes, tags & wire contract types", () => {
  test("matchesOptimisticCommandInNotes reconciles folded activity_group/tools notes", () => {
    const notes = [
      { subtype: "command", summary: "命令 /init", text: "<command-name>/init</command-name>" },
      { subtype: "compact_boundary", summary: "上下文已压缩" },
      { subtype: "session_reset", summary: "已开启新对话" },
      { kind: "model_switch", summary: "已切换思考等级为 高" },
    ];
    assert.equal(matchesOptimisticCommandInNotes("/init", notes), true);
    assert.equal(matchesOptimisticCommandInNotes("/compact", notes), true);
    assert.equal(matchesOptimisticCommandInNotes("/compress", notes), true);
    assert.equal(matchesOptimisticCommandInNotes("/clear", notes), true);
    assert.equal(matchesOptimisticCommandInNotes("/reasoning high", notes), true);
    assert.equal(matchesOptimisticCommandInNotes("/diff", notes), false);
    assert.equal(matchesOptimisticCommandInNotes("/clear", []), false);
    assert.equal(matchesOptimisticCommandInNotes("/clear", null), false);
  });

  test("parseLocalCommandOutputTag & parseModelSwitchText handle mixed tags, ANSI, and /reasoning", () => {
    assert.deepEqual(
      parseLocalCommandOutputTag(
        "  <LOCAL-COMMAND-STDOUT>\x1b[32mfirst\x1b[0m</LOCAL-COMMAND-STDOUT>\n<local-command-stderr>\x1b[31msecond\x1b[0m</local-command-stderr> ",
      ),
      { body: "first\nsecond", isError: true },
    );
    assert.deepEqual(
      parseLocalCommandOutputTag("<local-command-stdout></local-command-stdout>"),
      { body: "", isError: false },
    );
    assert.equal(
      parseLocalCommandOutputTag("<local-command-stdout>ok</local-command-stdout> trailing"),
      null,
    );
    assert.equal(
      parseLocalCommandOutputTag("<local-command-stdout>unclosed"),
      null,
    );

    // Mixed stdout+stderr must NOT be treated as a successful model switch
    assert.equal(
      parseModelSwitchText(
        "<local-command-stdout>Set model to opus</local-command-stdout><local-command-stderr>failed</local-command-stderr>",
      ),
      null,
    );
    assert.deepEqual(
      parseModelSwitchText("<command-name>/reasoning</command-name><command-args>xhigh</command-args>"),
      { thinking: "xhigh" },
    );
    assert.equal(
      matchesOptimisticCommand("/reasoning-effort medium", { kind: "model_switch", summary: "已切换思考等级为 中" }),
      true,
    );
  });

  test("additive wire contract types compile cleanly with backward-compatible optional fields", () => {
    const effect: SlashCommandEffect = {
      kind: "session_cleared",
      command: "/clear",
      boundaryTs: 1700000000000,
      prevSessionKey: "claude:old",
      nextSessionKey: null,
      notice: "已开启新对话",
    };
    const sendRes: TerminalSendResult = {
      ok: true,
      position: 0,
      commandEffect: effect,
    };
    const agent: Pick<Agent, "key" | "sessionKey" | "sessionClearedAt"> = {
      key: "dev1/hc:t1",
      sessionClearedAt: 1700000000000,
    };
    const replaceEv: SessionStreamEvent = {
      kind: "session_replace",
      sessionKey: "claude:new",
      events: [],
      reason: "clear",
      boundaryTs: 1700000000000,
    };
    const clearedEv: SessionStreamEvent = {
      kind: "session_cleared",
      prevSessionKey: "claude:old",
      nextSessionKey: null,
      command: "/clear",
      boundaryTs: 1700000000000,
    };
    const asUnion: StreamEvent[] = [replaceEv, clearedEv];
    const item: SlashCommandItem = {
      name: "/clear",
      description: "clear",
      actionKind: "session_reset",
    };

    assert.equal(sendRes.commandEffect?.kind, "session_cleared");
    assert.equal(agent.sessionClearedAt, 1700000000000);
    assert.equal(asUnion.length, 2);
    assert.equal(item.actionKind, "session_reset");
  });
});
