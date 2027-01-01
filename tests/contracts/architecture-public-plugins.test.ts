import assert from "node:assert/strict";
import { test } from "node:test";
import { defineAssistantPlugin } from "../../packages/protocol/src/public/plugin-sdk.ts";
import { SDK_ASSISTANT_PLUGIN_IDS, validateAssistantPluginDefinition } from "../../packages/protocol/src/index.ts";
import { plugin as template } from "../../plugins/_template/index.ts";
import { plugin as image } from "../../plugins/assistant/image-gen/index.ts";
import { ASSISTANT_SDK_PLUGINS, getSdkAssistantPlugin } from "../../plugins/sdkRegistry.ts";

test("the authoring template and every shipped SDK plugin load through the public facade", () => {
  assert.deepEqual(ASSISTANT_SDK_PLUGINS.map(p => p.manifest.id).sort(), [...SDK_ASSISTANT_PLUGIN_IDS].sort());
  assert.equal(getSdkAssistantPlugin(image.manifest.id), image);
  for (const spec of [template, ...ASSISTANT_SDK_PLUGINS]) {
    const result = validateAssistantPluginDefinition(defineAssistantPlugin(spec));
    assert.ok(result.ok, spec.manifest.id);
    assert.throws(() => defineAssistantPlugin({ ...spec, manifest: { ...spec.manifest, id: "" } }));
  }
});
