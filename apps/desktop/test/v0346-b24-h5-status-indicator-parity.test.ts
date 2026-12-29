/**
 * Permanent sibling-parity regression test for T-059 (H5 Web & HarmonyOS Experimental UI):
 * Ensures `ExperimentalSessionsHubWeb` renders the active 6-skin `StatusIndicatorGlyph` on
 * every session row (matching Android & iOS `MobileSessionRow`) and `StatusIndicatorSkinPicker`
 * exposes all 6 selectable skins cleanly.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { STATUS_INDICATOR_SKINS, type Agent, type Device, type StatusIndicatorSkin } from "@herdr-pocket/protocol";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@xterm/")) return { url: `virtual-b24-xterm:${specifier}`, shortCircuit: true };
    if (specifier === "monaco-editor" || specifier.startsWith("monaco-editor/")) return { url: `virtual-b24-monaco:${specifier}`, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("virtual-b24-xterm:")) return { format: "module", shortCircuit: true, source: "export class Terminal {} export class FitAddon {} export class ImageAddon {} export class Unicode11Addon {} export class WebglAddon {} export default {};" };
    if (url.startsWith("virtual-b24-monaco:")) return { format: "module", shortCircuit: true, source: "export default {}; export const editor = {};" };
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) return { format: "module", shortCircuit: true, source: "export default '';" };
    if (url.endsWith(".tsx")) {
      const out = ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"), {
        fileName: fileURLToPath(url),
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

import * as Tooltip from "@radix-ui/react-tooltip";
const { liveStore, settingsStore, updateSettings } = await import("../src/lib/store");
const { ExperimentalSessionsHubWeb } = await import("../src/mobile/ExperimentalSessionsHubWeb");
const { StatusIndicatorSkinPicker } = await import("../src/components/StatusIndicator");

function makeDevice(id: string, name: string): Device {
  return { id, name, kind: "host", online: true, createdAt: 1, lastSeenAt: 1 };
}

function makeAgent(key: string, status: Agent["status"], title: string): Agent {
  return {
    key,
    deviceId: "h1",
    name: key,
    title,
    harness: "claude",
    source: "hc",
    status,
    cwd: "/workspace/demo",
    where: "demo",
    preview: "正在运行",
    updatedAt: 1_700_000_000_000,
    statusSince: 1_700_000_000_000,
  } as Agent;
}

describe("T-059 H5/Harmony sibling parity: ExperimentalSessionsHubWeb + StatusIndicatorSkinPicker", () => {
  test("ExperimentalSessionsHubWeb renders distinct active 6-skin StatusIndicatorGlyphs across all 6 skins", () => {
    const prevSkin = settingsStore.get().statusIndicatorSkin;
    const prevLive = liveStore.get();
    try {
      liveStore.set({
        ...prevLive,
        link: "online",
        devices: { h1: makeDevice("h1", "MacBook") },
        agents: {
          h1: [
            makeAgent("h1/a1", "working", "构建验证中"),
            makeAgent("h1/a2", "done", "已完成迁移"),
            makeAgent("h1/a3", "blocked", "待确认权限"),
            makeAgent("h1/a4", "idle", "空闲待命"),
          ],
        },
      });

      const skinMarkups = new Set<string>();
      for (const skin of STATUS_INDICATOR_SKINS) {
        updateSettings({ statusIndicatorSkin: skin as StatusIndicatorSkin });
        const html = renderToStaticMarkup(
          React.createElement(
            Tooltip.Provider,
            null,
            React.createElement(ExperimentalSessionsHubWeb, {
              dark: false,
              onOpenAgent: () => {},
              onOpenDevices: () => {},
              onOpenSettings: () => {},
              onOpenAssistant: () => {},
            }),
          ),
        );
        const glyphCount = (html.match(/data-testid="mp-exp-row-status-glyph"/g) ?? []).length;
        assert.equal(glyphCount, 4, `ExperimentalSessionsHubWeb must render StatusIndicatorGlyph on all 4 rows for skin=${skin}`);
        assert.ok(html.includes(`data-status-skin="${skin}"`), `rendered glyphs must reflect active skin=${skin}`);
        skinMarkups.add(html);
      }
      assert.equal(skinMarkups.size, STATUS_INDICATOR_SKINS.length, "all 6 statusIndicatorSkin options must render distinct H5 session rows");

      const pickerHtml = renderToStaticMarkup(React.createElement(StatusIndicatorSkinPicker));
      for (const skin of STATUS_INDICATOR_SKINS) {
        assert.ok(pickerHtml.includes(`data-status-skin-option="${skin}"`), `StatusIndicatorSkinPicker must expose option ${skin}`);
      }
    } finally {
      updateSettings({ statusIndicatorSkin: prevSkin });
      liveStore.set(prevLive);
    }
  });
});
