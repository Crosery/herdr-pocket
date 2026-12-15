import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ASSISTANT_CU_AGENT_KEY } from "../src/assistant/assistant.ts";

test("Relay assistant computer_act exposes real @z10/opencu v0.9.2 MCP tools, treats get_app_state as read-only, and tags agentKey='__assistant__'", () => {
  assert.equal(ASSISTANT_CU_AGENT_KEY, "__assistant__");
  const src = readFileSync(new URL("../src/assistant/assistant.ts", import.meta.url), "utf8");

  // Read-only set includes get_app_state and list_apps
  const roMatch = /const OPENCU_READ_ONLY_TOOLS = new Set\(\[([\s\S]*?)\]\);/.exec(src);
  assert.ok(roMatch, "OPENCU_READ_ONLY_TOOLS must exist");
  assert.match(roMatch[1]!, /"get_app_state"/);
  assert.match(roMatch[1]!, /"list_apps"/);

  // cu.act passes agentKey: ASSISTANT_CU_AGENT_KEY so Assistant PiP stays strictly scoped
  assert.match(src, /agentKey:\s*ASSISTANT_CU_AGENT_KEY/);

  // LLM schema documents real @z10/opencu v0.9.2 tools (not fake launch_app/list_windows)
  const schemaIdx = src.indexOf('name: "computer_act"');
  assert.ok(schemaIdx > 0);
  const schemaSlice = src.slice(schemaIdx, schemaIdx + 1200);
  assert.match(schemaSlice, /get_app_state/);
  assert.match(schemaSlice, /list_apps/);
  assert.match(schemaSlice, /press_key/);
  assert.match(schemaSlice, /type_text/);
  assert.match(schemaSlice, /run_actions/);
  assert.doesNotMatch(schemaSlice, /launch_app|list_windows|ui_tree/);

  // Surfaces consentPending & errorCode explicitly
  assert.match(src, /consentPending=等待用户在电脑弹窗中点击同意授权应用/);
});
