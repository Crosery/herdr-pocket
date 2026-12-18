import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, test } from "node:test";
import ts from "typescript";
import {
  ALL_AGENT_ICON_IDS,
  BUILTIN_AGENT_ICON_THEME_IDS,
  DEFAULT_AGENT_ICON_THEME_ID,
  validateAgentIconThemePack,
  type AgentIconThemePackV1,
} from "@herdr-pocket/protocol";
import {
  agentIconThemeStore,
  availableAgentIconThemes,
  buildAgentIconThemeGallery,
  buildInstalledAgentIconThemeOptions,
  exportAgentIconThemeTemplate,
  importAgentIconThemeJson,
  resolveActiveAgentIcon,
  setActiveAgentIconTheme,
  uninstallAgentIconTheme,
} from "../src/lib/agentIconThemes.ts";
import { onAssistantFrame } from "../src/lib/assistant.ts";
import { flushSettingsPersistenceNow, settingsStore, updateSettings } from "../src/lib/store.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { VendorAvatar, VendorIcon } = await import("../src/components/MascotAndVendor.tsx");

const ORIGINAL_FETCH = globalThis.fetch;

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(k: string) {
      return map.has(k) ? map.get(k)! : null;
    },
    key(i: number) {
      return [...map.keys()][i] ?? null;
    },
    removeItem(k: string) {
      map.delete(k);
    },
    setItem(k: string, v: string) {
      map.set(k, String(v));
    },
  };
}

async function withFreshStorage<T>(fn: () => T | Promise<T>): Promise<T> {
  const prevStorage = globalThis.localStorage;
  const prevFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "localStorage", { value: makeMemoryStorage(), configurable: true });
  settingsStore.set({ server: null });
  updateSettings({ agentIconTheme: DEFAULT_AGENT_ICON_THEME_ID }, { fromRemote: true });
  flushSettingsPersistenceNow();
  agentIconThemeStore.reloadFromStorage();
  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
    settingsStore.set({ server: null });
    updateSettings({ agentIconTheme: DEFAULT_AGENT_ICON_THEME_ID }, { fromRemote: true });
    if (prevStorage === undefined) {
      delete (globalThis as Record<string, unknown>).localStorage;
    } else {
      Object.defineProperty(globalThis, "localStorage", { value: prevStorage, configurable: true });
    }
    agentIconThemeStore.reloadFromStorage();
  }
}

function makeCustomPack(id = "my-custom-agents"): AgentIconThemePackV1 {
  return {
    schemaVersion: 1,
    kind: "agent-icon-theme",
    id,
    name: "My Custom Agents",
    nameZh: "我的自定义图标",
    version: "1.0.0",
    author: { name: "Herdr Tester", url: "https://example.com" },
    license: "MIT",
    description: "Custom agent icon pack with declarative safe vector shapes.",
    descriptionZh: "带安全声明式矢量图元的自定义智能体图标包。",
    tags: ["custom", "vector"],
    renderMode: "official-color",
    container: "none",
    extends: "default",
    previewHarnesses: ["claude", "codex", "gemini", "opencode", "cursor", "shell"],
    overrides: {
      claude: {
        lightColor: "#E11D48",
        darkColor: "#FB7185",
        shapes: [
          { tag: "rect", x: 3, y: 3, width: 18, height: 18, rx: 5, fill: "#E11D48" },
          { tag: "circle", cx: 12, cy: 12, r: 4, fill: "#FFFFFF" },
        ],
      },
    },
  };
}

describe("Desktop Agent Icon Themes: store, XSS import guard, VendorIcon/VendorAvatar rendering & sync", () => {
  test("defaults to 'default' (Official), switches live across all 5 built-in themes, and persists across reload", () =>
    withFreshStorage(() => {
      assert.equal(agentIconThemeStore.get().activeId, DEFAULT_AGENT_ICON_THEME_ID);
      assert.equal(settingsStore.get().agentIconTheme, DEFAULT_AGENT_ICON_THEME_ID);
      assert.equal(availableAgentIconThemes().length, 5);
      assert.equal(buildInstalledAgentIconThemeOptions().length, 5);
      assert.equal(buildAgentIconThemeGallery("").length, 5);

      for (const themeId of BUILTIN_AGENT_ICON_THEME_IDS) {
        assert.equal(setActiveAgentIconTheme(themeId), true);
        assert.equal(agentIconThemeStore.get().activeId, themeId);
        assert.equal(settingsStore.get().agentIconTheme, themeId);

        // Reload from storage verifies persistence
        agentIconThemeStore.reloadFromStorage();
        assert.equal(agentIconThemeStore.get().activeId, themeId);

        // Every one of the 41 harnesses resolves cleanly
        for (const id of ALL_AGENT_ICON_IDS) {
          const spec = resolveActiveAgentIcon({ harness: id, isShell: id === "shell", mode: "dark" });
          assert.equal(spec.themeId, themeId);
          assert.ok(spec.glyphPaths.length > 0);
        }
      }
    }));

  test("importAgentIconThemeJson validates, persists, exports templates cleanly, and rejects malicious XSS payloads", () =>
    withFreshStorage(() => {
      const exported = exportAgentIconThemeTemplate("default");
      const parsedExport = validateAgentIconThemePack(JSON.parse(exported));
      assert.equal(parsedExport.ok, true);

      // Cannot shadow built-in default
      const shadowRes = importAgentIconThemeJson(exported);
      assert.equal(shadowRes.ok, false);

      // Reject XSS payloads
      const xssPack = makeCustomPack("evil-xss-pack");
      (xssPack.overrides!.claude as Record<string, unknown>).shapes = [
        { tag: "path", d: "M0 0h24v24H0z", onload: "alert(1)" },
      ];
      assert.equal(importAgentIconThemeJson(JSON.stringify(xssPack)).ok, false);

      const scriptPack = makeCustomPack("evil-script-pack");
      scriptPack.nameZh = "<script>alert(1)</script>";
      assert.equal(importAgentIconThemeJson(JSON.stringify(scriptPack)).ok, false);

      // Valid custom pack imports, activates, persists, renders custom shapes, and uninstalls cleanly
      const valid = makeCustomPack("neon-studio-icons");
      const okRes = importAgentIconThemeJson(JSON.stringify(valid));
      assert.equal(okRes.ok, true);
      assert.equal(agentIconThemeStore.get().activeId, "neon-studio-icons");

      agentIconThemeStore.reloadFromStorage();
      assert.equal(agentIconThemeStore.get().activeId, "neon-studio-icons");
      const customClaude = resolveActiveAgentIcon({ harness: "claude", mode: "light" });
      assert.equal(customClaude.customShapes?.length, 2);

      const html = renderToStaticMarkup(createElement(VendorIcon, { harness: "claude", isShell: false, size: 18 }));
      assert.ok(html.includes("<rect"), "custom SafeSvgShapeV1 rect must render in VendorIcon");
      assert.ok(html.includes("<circle"), "custom SafeSvgShapeV1 circle must render in VendorIcon");
      assert.ok(!html.includes("<script"), "never emit script tags");

      uninstallAgentIconTheme("neon-studio-icons");
      assert.equal(agentIconThemeStore.get().activeId, DEFAULT_AGENT_ICON_THEME_ID);
    }));

  test("VendorIcon and VendorAvatar render all 5 themes with exact locked dimensions and light/dark contrast", () =>
    withFreshStorage(() => {
      const sampleHarnesses = [
        "claude",
        "codex",
        "gemini",
        "cursor",
        "opencode",
        "grok",
        "antigravity",
        "amp",
        "crush",
        "goose",
        "aider",
        "iflow",
        "shell",
        "unknown",
      ] as const;

      for (const themeId of BUILTIN_AGENT_ICON_THEME_IDS) {
        setActiveAgentIconTheme(themeId);
        for (const h of sampleHarnesses) {
          const isShell = h === "shell";
          const iconHtmlLight = renderToStaticMarkup(
            createElement(VendorIcon, { harness: h, isShell, size: 16, modeOverride: "light" }),
          );
          const iconHtmlDark = renderToStaticMarkup(
            createElement(VendorIcon, { harness: h, isShell, size: 16, modeOverride: "dark" }),
          );
          const avatarHtmlDark = renderToStaticMarkup(
            createElement(VendorAvatar, { harness: h, isShell, dark: true, size: 40 }),
          );

          assert.ok(iconHtmlLight.includes('width:16px;height:16px'), `locked 16px box for ${themeId}/${h}`);
          assert.ok(iconHtmlDark.includes(`data-agent-icon-theme="${themeId}"`));
          assert.ok(avatarHtmlDark.includes('width:40px;height:40px'), `locked 40px avatar for ${themeId}/${h}`);

          if (themeId === "default") {
            assert.ok(iconHtmlLight.includes("<svg"), `default theme must render SVG for ${h}`);
            assert.ok(!iconHtmlLight.includes(".webp"), `default theme must never render .webp sticker for ${h}`);
          } else if (themeId === "uniflo-mono") {
            assert.ok(iconHtmlLight.includes("<svg") && iconHtmlLight.includes('fill="currentColor"'));
            assert.ok(!iconHtmlLight.includes(".webp"));
          } else if (themeId === "pocket-cute") {
            assert.ok(iconHtmlLight.includes("<img") && iconHtmlLight.includes(".webp"));
          } else if (themeId === "soft-badge") {
            assert.ok(iconHtmlLight.includes("<svg") && iconHtmlLight.includes("background:#"));
            assert.ok(!iconHtmlLight.includes(".webp"));
          } else if (themeId === "terminal-mono") {
            assert.ok(iconHtmlLight.includes('class="mono"') && !iconHtmlLight.includes(".webp"));
          }
        }
      }

      // Dark mode contrast check on monochrome official marks
      setActiveAgentIconTheme("default");
      for (const h of ["cursor", "opencode", "grok", "shell"] as const) {
        const darkHtml = renderToStaticMarkup(
          createElement(VendorIcon, { harness: h, isShell: h === "shell", size: 16, modeOverride: "dark" }),
        );
        assert.ok(darkHtml.includes("#F4F4F5"), `dark mode must flip ${h} to high-contrast #F4F4F5`);
      }
    }));

  test("local agentIconTheme switch pushes outbound POST and inbound WS frame applies with ZERO echo loop", () =>
    withFreshStorage(async () => {
      const requests: Array<{ url: string; body: Record<string, unknown> | null }> = [];
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const body =
          typeof init?.body === "string" && init.body
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : null;
        requests.push({ url, body });
        return new Response(JSON.stringify({ confirm: "never", ...(body ?? {}) }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;

      settingsStore.set({ server: "https://sync.example.test" });

      setActiveAgentIconTheme("soft-badge");
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(requests.length, 1);
      assert.ok(requests[0]?.url.endsWith("/v1/assistant/settings"));
      assert.deepEqual(requests[0]?.body, { agentIconTheme: "soft-badge" });

      // Inbound WS frame updates both stores WITHOUT sending another POST
      const before = requests.length;
      onAssistantFrame({
        type: "assistant_settings",
        settings: { confirm: "never", agentIconTheme: "terminal-mono" },
        by: "iPhone",
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(settingsStore.get().agentIconTheme, "terminal-mono");
      assert.equal(agentIconThemeStore.get().activeId, "terminal-mono");
      assert.equal(requests.length, before, "remote assistant_settings frame must never trigger outbound echo POST");

      globalThis.fetch = ORIGINAL_FETCH;
    }));
});
