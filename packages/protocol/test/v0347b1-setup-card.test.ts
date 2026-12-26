import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import {
  PLUGIN_SETUP_CARD_IDS, PLUGIN_SETUP_LOCAL_RUNTIME_IDS, getOfficialAssistantPluginMeta, readPluginSetupCard,
} from "../src/index.ts";

const sealed = {
  kind: "plugin_setup", pluginId: "image-gen", title: "生图插件", summary: "请在独立输入框中保存密钥。",
  action: "sealed_secret", requiresSealedSecret: true, verificationLevel: "unverified", goal: "configure", mayIncurCost: true,
};
const read = (setupCard: unknown, role = "assistant") => readPluginSetupCard({ role, setupCard });

test("setup cards are navigation, not an authority channel, even after reloading a snapshot", () => {
  assert.deepEqual(read(JSON.parse(JSON.stringify(sealed))), sealed);
  for (const role of ["user", "notice", "action", "system", ""]) assert.equal(read(sealed, role), undefined);
  for (const key of Object.keys(sealed)) {
    const partial: Record<string, unknown> = { ...sealed };
    delete partial[key];
    assert.equal(read(partial), undefined, key);
  }
  for (const patch of [
    { pluginId: "unlisted-plugin" }, { pluginId: "../image-gen" }, { kind: "tool" }, { action: "enable" },
    { requiresSealedSecret: false }, { mayIncurCost: "true" }, { title: "" }, { summary: "  " },
    { verificationLevel: "success" }, { goal: "enable" }, { summary: "https://pocket.example.com" },
    { planId: randomUUID() }, { confirmStepIds: [] }, { apiKey: randomUUID() }, { deviceId: randomUUID() },
    { action: "review" }, { action: "open_details" }, { action: "local_runtime", requiresSealedSecret: false },
  ]) assert.equal(read({ ...sealed, ...patch }), undefined);
  assert.equal(read(Object.create(sealed)), undefined);
  assert.equal(read(JSON.stringify(sealed)), undefined);
});

test("each official plugin accepts only action types applicable to its real capabilities", () => {
  for (const pluginId of PLUGIN_SETUP_CARD_IDS) {
    for (const action of ["review", "open_details", "sealed_secret", "local_runtime"]) {
      const card = { ...sealed, pluginId, action, requiresSealedSecret: action === "sealed_secret" };
      const allowed = action === "local_runtime" ? PLUGIN_SETUP_LOCAL_RUNTIME_IDS.some(id => id === pluginId) :
        action !== "sealed_secret" || getOfficialAssistantPluginMeta(pluginId)?.configFields?.some(f => f.type === "secret");
      assert.deepEqual(read(card), allowed ? card : undefined, pluginId + " / " + action);
    }
  }
});
