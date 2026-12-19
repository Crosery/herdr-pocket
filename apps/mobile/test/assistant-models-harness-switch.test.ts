import assert from "node:assert/strict";
import test from "node:test";

const fsSpec = "node:fs";
const { readFileSync } = (await import(fsSpec)) as {
  readFileSync: (path: URL, encoding: "utf8") => string;
};

const MODELS_SCREEN_URL = new URL("../src/app/assistant-config/models.tsx", import.meta.url);
const src = readFileSync(MODELS_SCREEN_URL, "utf8");

test("Mobile assistant-config/models.tsx: switching ACP harness clears both stale model and stale effort", () => {
  const switchBlock = src.match(/harness:\s*item\.id,[\s\S]{0,220}fallbackToModel:/);
  assert.ok(switchBlock, "expected ACP harness switch config payload");
  assert.match(switchBlock[0], /model:\s*""/, "harness switch must clear model");
  assert.match(switchBlock[0], /effort:\s*""/, "harness switch must clear effort");
});

test("Mobile assistant-config/models.tsx: background organization copy matches Desktop ('后台自动整理') with zero legacy '后台从助理' strings", () => {
  assert.equal(src.includes("后台从助理"), false, "retired term '后台从助理' must not appear in models.tsx");
  assert.ok(src.includes("驱动模式与后台自动整理"));
  assert.ok(src.includes("后台自动整理记忆与日历复盘"));
  assert.ok(src.includes("已暂停：点此重新开启后台自动整理"));
  assert.ok(src.includes("已开启后台自动整理"));
  assert.ok(src.includes("已暂停后台自动整理"));
});
