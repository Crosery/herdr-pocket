/**
 * Permanent P0 regression suite for Assistant Plugin SDK v1 contracts,
 * 15-plugin registry sync, _template runnability, readiness matrix,
 * and strict brand purity across all official assistant plugins.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ALL_ASSISTANT_PLUGIN_IDS,
  ASSISTANT_PLUGIN_CATEGORY_GROUPS,
  CORE_ASSISTANT_PLUGIN_IDS,
  MAX_PLUGIN_CALL_DEPTH,
  OFFICIAL_ASSISTANT_PLUGIN_CATALOG,
  PLUGIN_SDK_VERSION,
  SDK_ASSISTANT_PLUGIN_IDS,
  defineAssistantPlugin,
  resolveAssistantPluginReadiness,
  validateAssistantPluginDefinition,
  validateAssistantPluginManifestV1,
  type AssistantPluginContext,
  type AssistantPluginDefinition,
} from "../src/index.ts";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

describe("Assistant Plugin SDK v1 schema, 15-plugin registry sync & brand purity", () => {
  test("all 15 official assistant plugins match registry.ts, protocol catalog, and unique tool names", async () => {
    const registryMod = (await import(
      pathToFileURL(join(REPO_ROOT, "plugins/registry.ts")).href
    )) as {
      ASSISTANT_PLUGINS: ReadonlyArray<{
        id: string;
        scope: string;
        category: string;
        name: string;
        nameZh?: string;
        summary: string;
        summaryZh?: string;
        defaultEnabled: boolean;
        tools?: string[];
        requires?: string[];
        configFields?: Array<{ key: string; type: string; required?: boolean }>;
        sdkVersion?: number;
      }>;
      ASSISTANT_SDK_PLUGINS: readonly AssistantPluginDefinition[];
      ASSISTANT_PLUGIN_IDS: readonly string[];
      validatePluginManifest: (raw: unknown) => boolean;
    };

    assert.equal(ALL_ASSISTANT_PLUGIN_IDS.length, 15);
    assert.equal(CORE_ASSISTANT_PLUGIN_IDS.length, 6);
    assert.equal(SDK_ASSISTANT_PLUGIN_IDS.length, 9);
    assert.equal(registryMod.ASSISTANT_PLUGINS.length, 15);
    assert.equal(registryMod.ASSISTANT_SDK_PLUGINS.length, 9);
    assert.equal(OFFICIAL_ASSISTANT_PLUGIN_CATALOG.length, 15);

    assert.deepEqual(
      [...registryMod.ASSISTANT_PLUGIN_IDS].sort(),
      [...ALL_ASSISTANT_PLUGIN_IDS].sort(),
    );
    assert.deepEqual(
      OFFICIAL_ASSISTANT_PLUGIN_CATALOG.map((p) => p.id).sort(),
      [...ALL_ASSISTANT_PLUGIN_IDS].sort(),
    );

    const seenToolNames = new Set<string>();
    for (const manifest of registryMod.ASSISTANT_PLUGINS) {
      assert.equal(
        registryMod.validatePluginManifest(manifest),
        true,
        `manifest ${manifest.id} failed validatePluginManifest`,
      );
      const catalogEntry = OFFICIAL_ASSISTANT_PLUGIN_CATALOG.find((c) => c.id === manifest.id);
      assert.ok(catalogEntry, `missing OFFICIAL_ASSISTANT_PLUGIN_CATALOG entry for ${manifest.id}`);
      assert.deepEqual(manifest.tools ?? [], [...catalogEntry.tools], `tools mismatch for ${manifest.id}`);
      assert.equal(manifest.defaultEnabled, catalogEntry.defaultEnabled, `defaultEnabled mismatch for ${manifest.id}`);
      for (const tool of manifest.tools ?? []) {
        assert.equal(seenToolNames.has(tool), false, `duplicate tool name across plugins: ${tool}`);
        seenToolNames.add(tool);
      }
    }

    for (const sdkDef of registryMod.ASSISTANT_SDK_PLUGINS) {
      const checked = validateAssistantPluginDefinition(sdkDef);
      assert.equal(
        checked.ok,
        true,
        `SDK plugin ${sdkDef.manifest.id} failed validation: ${checked.ok ? "" : checked.errors.join("; ")}`,
      );
      assert.equal(sdkDef.manifest.sdkVersion, PLUGIN_SDK_VERSION);
      const catalogEntry = OFFICIAL_ASSISTANT_PLUGIN_CATALOG.find((c) => c.id === sdkDef.manifest.id)!;
      assert.equal(catalogEntry.isSdkPlugin, true);
      assert.deepEqual(
        (sdkDef.manifest.configFields ?? []).map((f) => ({ key: f.key, type: f.type, required: Boolean(f.required) })),
        (catalogEntry.configFields ?? []).map((f) => ({ key: f.key, type: f.type, required: Boolean(f.required) })),
        `configFields mismatch between manifest.json and protocol catalog for ${sdkDef.manifest.id}`,
      );
      assert.deepEqual(sdkDef.manifest.requires ?? [], [...(catalogEntry.requires ?? [])]);
    }

    // Every category group has at least one official plugin and total covers all 15
    const groupedTotal = ASSISTANT_PLUGIN_CATEGORY_GROUPS.reduce(
      (sum, g) => sum + OFFICIAL_ASSISTANT_PLUGIN_CATALOG.filter((p) => p.group === g.id).length,
      0,
    );
    assert.equal(groupedTotal, 15);
    assert.equal(MAX_PLUGIN_CALL_DEPTH, 4);
  });

  test("plugins/_template/ is a complete runnable SDK v1 starter passing strict validation", async () => {
    const templateMod = (await import(
      pathToFileURL(join(REPO_ROOT, "plugins/_template/index.ts")).href
    )) as {
      manifest: unknown;
      plugin: AssistantPluginDefinition;
    };

    const mCheck = validateAssistantPluginManifestV1(templateMod.manifest);
    assert.equal(mCheck.ok, true, mCheck.ok ? "" : mCheck.errors.join("; "));
    const dCheck = validateAssistantPluginDefinition(templateMod.plugin);
    assert.equal(dCheck.ok, true, dCheck.ok ? "" : dCheck.errors.join("; "));

    const fakeCtx: AssistantPluginContext = {
      pluginId: "example-plugin",
      callDepth: 0,
      getConfig: (k) => (k === "greetingPrefix" ? "Hi" : undefined),
      getSecret: () => undefined,
      isPluginEnabled: () => false,
      invokePluginTool: async () => {
        throw new Error("unexpected");
      },
      saveMediaAsset: async () => {
        throw new Error("unexpected");
      },
      listMediaAssets: async () => [],
      getMediaAsset: async () => null,
      fetchSafe: async () => {
        throw new Error("unexpected");
      },
    };
    const res = await templateMod.plugin.tools[0]!.execute({ message: "Herdr Pocket" }, fakeCtx);
    const parsed = JSON.parse(res.out) as { ok: boolean; output: string };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.output, "Hi: Herdr Pocket");
    const health = await templateMod.plugin.healthCheck?.(fakeCtx);
    assert.equal(health?.ok, true);
    assert.equal(health?.state, "ready");
  });

  test("validateAssistantPluginDefinition & defineAssistantPlugin reject malformed specs", () => {
    assert.equal(validateAssistantPluginManifestV1(null).ok, false);
    assert.equal(
      validateAssistantPluginManifestV1({
        sdkVersion: 2,
        id: "Bad_ID",
        scope: "pocket",
        category: "unknown",
        name: "",
        nameZh: "",
        version: "bad",
        summary: "",
        summaryZh: "",
        icon: "",
        defaultEnabled: "no",
        tools: [],
      }).ok,
      false,
    );

    assert.throws(() =>
      defineAssistantPlugin({
        manifest: {
          sdkVersion: 1,
          id: "self-cycle",
          scope: "assistant",
          category: "automation",
          name: "Cycle",
          nameZh: "循环",
          version: "1.0.0",
          summary: "bad self dependency",
          summaryZh: "非法自依赖",
          icon: "blocks",
          defaultEnabled: false,
          requires: ["self-cycle"],
          tools: ["cycle_tool"],
        },
        tools: [
          {
            name: "cycle_tool",
            description: "test",
            input_schema: { type: "object", properties: {} },
            execute: async () => ({ out: "ok" }),
          },
        ],
      }),
    );

    // Tool list mismatch between manifest.tools and definition.tools must fail
    const mismatch = validateAssistantPluginDefinition({
      manifest: {
        sdkVersion: 1,
        id: "mismatch-demo",
        scope: "assistant",
        category: "productivity",
        name: "Mismatch",
        nameZh: "不匹配",
        version: "1.0.0",
        summary: "test",
        summaryZh: "测试",
        icon: "blocks",
        defaultEnabled: false,
        tools: ["declared_tool"],
      },
      tools: [
        {
          name: "other_tool",
          description: "test",
          input_schema: { type: "object", properties: {} },
          execute: async () => ({ out: "ok" }),
        },
      ],
    });
    assert.equal(mismatch.ok, false);
  });

  test("resolveAssistantPluginReadiness accurately classifies disabled, fallback, needs_config, and ready states", () => {
    const stickerMeta = OFFICIAL_ASSISTANT_PLUGIN_CATALOG.find((p) => p.id === "sticker-studio")!;
    const imageMeta = OFFICIAL_ASSISTANT_PLUGIN_CATALOG.find((p) => p.id === "image-gen")!;

    assert.equal(resolveAssistantPluginReadiness(stickerMeta, false, undefined, {}).state, "disabled");
    assert.equal(resolveAssistantPluginReadiness(stickerMeta, true, undefined, {}).state, "fallback");
    assert.equal(resolveAssistantPluginReadiness(stickerMeta, true, undefined, { "image-gen": true }).state, "ready");

    assert.equal(resolveAssistantPluginReadiness(imageMeta, true, undefined, {}).state, "needs_config");
    assert.equal(
      resolveAssistantPluginReadiness(
        imageMeta,
        true,
        {
          values: { baseUrl: "https://api.example.com/v1" },
          secrets: { apiKey: { set: true, hint: "1234" } },
        },
        {},
      ).state,
      "ready",
    );
  });

  test("all 15 plugins, _template, SDK spec doc, and pluginSdk.ts maintain 0 brand-hygiene violations", async () => {
    const watchdog = (await import(
      pathToFileURL(join(REPO_ROOT, "scripts/verify/brand-hygiene-watchdog.mjs")).href
    )) as {
      scanBrandText: (file: string, source: string) => Array<{ file: string; line: number; ruleId: string; match: string }>;
    };

    const filesToScan = [
      "packages/protocol/src/pluginSdk.ts",
      "docs/plugins/SDK-v1.md",
      "plugins/registry.ts",
      "plugins/sdkRegistry.ts",
      "plugins/_template/manifest.json",
      "plugins/_template/index.ts",
      "plugins/_template/README.md",
      ...ALL_ASSISTANT_PLUGIN_IDS.flatMap((id) => [
        `plugins/assistant/${id}/manifest.json`,
        `plugins/assistant/${id}/index.ts`,
        `plugins/assistant/${id}/README.md`,
      ]),
    ];

    const violations: Array<{ file: string; line: number; ruleId: string; match: string }> = [];
    for (const rel of filesToScan) {
      const content = readFileSync(join(REPO_ROOT, rel), "utf8");
      violations.push(...watchdog.scanBrandText(rel, content));
    }
    assert.deepEqual(
      violations,
      [],
      `Expected 0 brand hygiene violations across plugin SDK & 15 plugins, got: ${JSON.stringify(violations)}`,
    );
  });
});
