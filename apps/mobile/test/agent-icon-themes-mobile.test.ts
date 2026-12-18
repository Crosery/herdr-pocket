import assert from "node:assert/strict";
import test from "node:test";

const HOOK_KEY = "__hp_mobile_agent_icon_themes_hook__";
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve?: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (s: string, c?: { parentURL?: string }) => unknown,
    ) => unknown;
  }) => void;
}

const fsSpec = "node:fs";
const urlSpec = "node:url";
const { existsSync } = (await import(fsSpec)) as { existsSync: (p: string) => boolean };
const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };

async function ensureProtocolHook(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;
  const modSpec = "node:module";
  const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return nextResolve(protoUrl, context);
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL
      ) {
        const base = new URL(specifier, context.parentURL);
        for (const ext of [".ts", ".tsx"]) {
          const candidate = new URL(base.href + ext);
          if (existsSync(fileURLToPath(candidate))) {
            return nextResolve(candidate.href, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

await ensureProtocolHook();

const protocol = (await import("@herdr-pocket/protocol")) as typeof import("@herdr-pocket/protocol");
const { HARNESS_GLYPHS } = await import("../src/lib/harnessIcons.ts");

test("Mobile HARNESS_GLYPHS exposes all 41 promoted protocol glyphs (39 harnesses + shell + unknown)", () => {
  assert.equal(protocol.ALL_AGENT_ICON_IDS.length, 41);
  for (const id of protocol.ALL_AGENT_ICON_IDS) {
    const paths = HARNESS_GLYPHS[id];
    assert.ok(Array.isArray(paths) && paths.length > 0, `missing mobile promoted glyph for ${id}`);
    for (const p of paths) {
      assert.ok(typeof p.d === "string" && p.d.trim().length > 0, `empty SVG path for ${id}`);
    }
  }
});

test("Mobile agent icon resolution covers all 5 built-in themes and defaults to 'default' official vectors", () => {
  assert.equal(protocol.DEFAULT_AGENT_ICON_THEME_ID, "default");
  assert.equal(protocol.normalizeAgentIconThemeId(undefined), "default");
  assert.equal(protocol.normalizeAgentIconThemeId("bad/theme"), "default");

  for (const themeId of protocol.BUILTIN_AGENT_ICON_THEME_IDS) {
    for (const id of protocol.ALL_AGENT_ICON_IDS) {
      const light = protocol.resolveBuiltinAgentIconSpec(themeId, {
        harness: id,
        isShell: id === "shell",
        mode: "light",
      });
      const dark = protocol.resolveBuiltinAgentIconSpec(themeId, {
        harness: id,
        isShell: id === "shell",
        mode: "dark",
      });
      assert.equal(light.themeId, themeId);
      assert.equal(dark.themeId, themeId);
      assert.ok(light.glyphPaths.length > 0);
      assert.ok(dark.glyphPaths.length > 0);
      if (themeId === "default") {
        assert.equal(light.sticker, undefined);
        assert.equal(dark.sticker, undefined);
      }
    }
  }
});
