import assert from "node:assert/strict";
import test from "node:test";
import {
  getOfficialAssistantPluginMeta, resolveAssistantPluginReadiness,
  type AssistantPluginConfigView, type OfficialAssistantPluginCatalogEntry,
} from "../src/index.ts";

const image = getOfficialAssistantPluginMeta("image-gen")!;
const requiredMedia: OfficialAssistantPluginCatalogEntry = {
  ...image, configFields: image.configFields!.map(field => field.key === "model" ? { ...field, required: true } : field),
};
const empty: AssistantPluginConfigView = { values: {}, secrets: {} };
const inherited: AssistantPluginConfigView = { ...empty, inheritedFromAssistant: true };
const ready = { ok: true, state: "ready" as const, message: "就绪", inheritedFromAssistant: true };
const state = (config: AssistantPluginConfigView, entry = requiredMedia) =>
  resolveAssistantPluginReadiness(entry, true, config, {}).state;

test("credential inheritance is an ephemeral overlay, never a stored field or a blanket readiness override", () => {
  assert.equal(state(empty), "needs_config");
  assert.equal(state(inherited), "ready");
  assert.equal(state({ ...empty, health: ready }), "ready");
  assert.equal(state({ ...empty, health: ready, inheritedFromAssistant: false }), "needs_config");
  for (const type of ["string", "secret", "url"] as const) {
    assert.equal(state(inherited, {
      ...image, configFields: [...image.configFields!, { key: "workspace", label: "工作区", type, required: true }],
    }), "needs_config");
  }
  assert.deepEqual(inherited, { values: {}, secrets: {}, inheritedFromAssistant: true });
});

test("inherited credentials never bypass enablement, health errors or dependencies", () => {
  assert.equal(resolveAssistantPluginReadiness(image, false, inherited, {}).state, "disabled");
  assert.equal(state(inherited, { ...image, requires: ["video-gen"] }), "needs_dep");
  assert.equal(state(inherited, { ...image, requires: ["video-gen"], supportsLocalFallback: true }), "fallback");
  for (const healthState of ["error", "needs_config"] as const) {
    assert.equal(state({ ...inherited, health: { ...ready, ok: false, state: healthState } }), "needs_config");
  }
});
