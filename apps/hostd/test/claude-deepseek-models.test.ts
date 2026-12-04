import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { clearModelsCacheForTest, getAgentModels } from "../src/models.ts";

beforeEach(() => {
  clearModelsCacheForTest();
});

const claudeAgent: Agent = {
  key: "dev-1/hc:t-ds",
  deviceId: "dev-1",
  source: "hc",
  localId: "t-ds",
  harness: "claude-code",
  title: "Claude + DeepSeek",
  cwd: "/tmp/demo",
  status: "idle",
  isShell: false,
  updatedAt: 1_700_000_000_000,
};

test("BUG-5 (hostd): reads ANTHROPIC_SMALL_FAST_MODEL, ANTHROPIC_DEFAULT_FABLE_MODEL, and modelPicker.options from ~/.claude/settings.json without leaking secrets", async () => {
  const home = mkdtempSync(join(tmpdir(), "hp-cc-ds-"));
  try {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(
      join(home, ".claude", "settings.json"),
      JSON.stringify({
        model: "deepseek-reasoner",
        effortLevel: "high",
        env: {
          ANTHROPIC_BASE_URL: "https://api.deepseek.example/anthropic",
          ANTHROPIC_API_KEY: "sk-never-leak-this-key",
          ANTHROPIC_MODEL: "deepseek-reasoner",
          ANTHROPIC_SMALL_FAST_MODEL: "deepseek-chat",
          ANTHROPIC_DEFAULT_FABLE_MODEL: "auto/deepseek-v4-pro",
          CLAUDE_CODE_MODEL_CAPABILITIES:
            "auto/deepseek-v4.1-flash=effort,xhigh_effort,max_effort;auto/deepseek-v4-pro=effort",
        },
        modelPicker: {
          options: [
            { model: "auto/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash" },
            { model: "deepseek-chat", label: "Duplicate should dedupe" },
            "https://should-be-ignored.example",
            "sk-should-be-ignored",
          ],
        },
      }),
      "utf8",
    );

    const res = await getAgentModels(
      { ...claudeAgent, model: "deepseek-reasoner" },
      {
        homeDir: home,
        uniflo: { recentModels: async () => [] },
        readCatalog: async () => [],
      },
    );

    const ids = res.models.map((m) => m.id);
    assert.ok(ids.includes("deepseek-reasoner"));
    assert.ok(ids.includes("deepseek-chat"), "must include ANTHROPIC_SMALL_FAST_MODEL");
    assert.ok(ids.includes("auto/deepseek-v4-pro"), "must include ANTHROPIC_DEFAULT_FABLE_MODEL");
    assert.ok(ids.includes("auto/deepseek-v4.1-flash"), "must include modelPicker.options entry");
    assert.equal(ids.filter((id) => id === "deepseek-chat").length, 1, "must deduplicate configured models");
    assert.ok(!ids.some((id) => id.startsWith("sk-") || id.startsWith("https://")));

    const pickerOpt = res.models.find((m) => m.id === "auto/deepseek-v4.1-flash");
    assert.equal(pickerOpt?.label, "DeepSeek V4.1 Flash");
    assert.deepEqual(pickerOpt?.thinkingLevels, ["low", "medium", "high", "xhigh", "max"]);

    // deepseek-reasoner has no declared xhigh/max -> stays strictly 3-level!
    assert.deepEqual(res.thinkingLevels, ["low", "medium", "high"]);
    assert.equal(res.currentThinking, "high");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("BUG-5 (hostd): CLAUDE_CODE_MODEL_CAPABILITIES falls back to unambiguous leaf match and rejects ambiguous conflicts", async () => {
  const home = mkdtempSync(join(tmpdir(), "hp-cc-ds-leaf-"));
  try {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(
      join(home, ".claude", "settings.json"),
      JSON.stringify({
        env: {
          CLAUDE_CODE_MODEL_CAPABILITIES: [
            "auto/deepseek-v4.1-flash=effort,xhigh_effort,max_effort",
            "gw-a/deepseek-ambig=effort",
            "gw-b/deepseek-ambig=effort,max_effort",
          ].join(";"),
        },
      }),
      "utf8",
    );

    // Uniflo reports leaf `deepseek-v4.1-flash` while settings declared `auto/deepseek-v4.1-flash`
    const leafHit = await getAgentModels(
      { ...claudeAgent, model: "deepseek-v4.1-flash" },
      {
        homeDir: home,
        uniflo: { recentModels: async () => [] },
        readCatalog: async () => [],
      },
    );
    assert.deepEqual(leafHit.thinkingLevels, ["low", "medium", "high", "xhigh", "max"]);

    // Conflicting capability declarations for the same leaf must NOT guess `max`
    const conflict = await getAgentModels(
      { ...claudeAgent, model: "deepseek-ambig" },
      {
        homeDir: home,
        uniflo: { recentModels: async () => [] },
        readCatalog: async () => [],
      },
    );
    assert.ok(conflict.thinkingLevels && conflict.thinkingLevels.includes("high"));
    // Without exact key match and with conflicting leaves, falls back to standard claude/model resolution without merging gw-b's conflicting override.
    const exactB = await getAgentModels(
      { ...claudeAgent, model: "gw-b/deepseek-ambig" },
      {
        homeDir: home,
        uniflo: { recentModels: async () => [] },
        readCatalog: async () => [],
      },
    );
    assert.ok(exactB.thinkingLevels?.includes("max"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
