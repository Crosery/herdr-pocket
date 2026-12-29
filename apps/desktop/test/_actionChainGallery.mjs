import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import react from "@vitejs/plugin-react";
import { createServer } from "vite";
import { reserveLoopbackPort } from "./_headlessBrowserHelper.mjs";

// Real SettingsFrame + stores; private loopback origin with no host, agent or cloud services.
const entry = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import * as Tooltip from "@radix-ui/react-tooltip";
  import "./src/styles/tokens.css";
  import "./src/styles/app.css";
  import "./src/styles/settings-frame.css";
  import "./src/styles/theme-store.css";
  import "./src/styles/plugin-media.css";
  import { ToastProvider } from "./src/components/PocketUI";
  import { SettingsFrame } from "./src/views/settings/SettingsFrame";
  import { openSettingsFrame } from "./src/shell/shellStore";
  import { assistantStore, onAssistantFrame } from "./src/lib/assistant";
  import { setConfig } from "./src/lib/config";
  import { settingsStore } from "./src/lib/store";
  import { installBuiltInPluginPack } from "./src/lib/extensions";
  import { ACTION_CHAIN_PLUGIN_PACK, ACTION_CHAIN_QUICK_TIMEOUT_HINT } from "@herdr-pocket/protocol";
  window.errors = [];
  window.probes = [];
  window.addEventListener("error", event => window.errors.push(event.message));
  window.addEventListener("unhandledrejection", event => window.errors.push(String(event.reason)));
  const local = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(String(input), location.href);
    if (url.pathname === "/v1/assistant/action-chain/probe") {
      window.probes.push(JSON.parse(init.body));
      if (window.slowDecision && !window.probes.at(-1).timeoutMs) {
        return Response.json({ ok: false, provider: "openai_json", quickTimeout: true, error: ACTION_CHAIN_QUICK_TIMEOUT_HINT });
      }
      return Response.json({ ok: true, provider: "openai_json", model: "demo-vision", latencyMs: 0 });
    }
    if (url.pathname === "/v1/assistant/settings") {
      return Response.json({ ...assistantStore.get().settings, ...JSON.parse(init?.body || "{}") });
    }
    if (url.pathname === "/v1/assistant/plugins/configs") return Response.json({ configs: {}, health: {} });
    if (url.origin === location.origin) return local(input, init);
    return Response.json({});
  };
  window.WebSocket = class { readyState = 1; send() {} close() {} addEventListener() {} removeEventListener() {} };
  settingsStore.set({ server: "https://pocket.example.com" });
  await setConfig("plugins.aiBrowser", true);
  await setConfig("plugins.computerUse", true);
  installBuiltInPluginPack(ACTION_CHAIN_PLUGIN_PACK, true);
  window.setDecision = (independent = false) => {
    onAssistantFrame({ type: "assistant_settings", by: "test", settings: {
      confirm: "never", actionChainEnabled: true,
      plugins: { herdr: true, uniflo: true, workspace: true, browser: true, webfetch: true },
      ...(independent ? { actionChainBackend: { provider: "openai_json", model: "demo-vision",
        baseUrl: "https://decision.example.com/v1", supportsImages: true } }
        : { actionChainInheritedFromAssistant: true, actionChainEffectiveProviderLabel: "示例服务" }),
    }});
  };
  window.setDecision();
  openSettingsFrame("plugins");
  createRoot(document.getElementById("root")).render(
    <Tooltip.Provider><ToastProvider><SettingsFrame onPairPhone={() => {}} onConnectRelay={() => {}}
      onAddComputer={() => {}} onReopenGuide={() => {}} /></ToastProvider></Tooltip.Provider>
  );
`;

export async function actionChainGallery() {
  const root = path.resolve(import.meta.dirname, "..");
  const file = path.join(root, "decision-gallery.tsx");
  const cacheDir = mkdtempSync(path.join(os.tmpdir(), "decision-gallery-"));
  const port = await reserveLoopbackPort();
  const server = await createServer({
    root, cacheDir, configFile: false, logLevel: "error",
    server: { host: "127.0.0.1", port, strictPort: true, hmr: false },
    resolve: { dedupe: ["react", "react-dom"], alias: {
      "@herdr-pocket/protocol": path.resolve(root, "../../packages/protocol/src/index.ts"),
    } },
    plugins: [react(), {
      name: "action-chain-gallery",
      resolveId(id) { if (id === "/decision-gallery.tsx" || id === file) return file; },
      load(id) { if (id === file) return entry; },
      configureServer(vite) {
        vite.middlewares.use(async (req, res, next) => {
          if (req.url !== "/gallery") return next();
          const html = await vite.transformIndexHtml("/gallery", '<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><link rel="icon" href="data:,"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/decision-gallery.tsx"></script></body></html>');
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(html);
        });
      },
    }],
  });
  await server.listen();
  return {
    url: "http://127.0.0.1:" + port + "/gallery",
    async close() {
      server.httpServer?.closeAllConnections?.();
      await server.close();
      rmSync(cacheDir, { recursive: true, force: true });
    },
  };
}
