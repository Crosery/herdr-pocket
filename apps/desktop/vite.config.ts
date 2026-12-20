import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(({ mode }) => {
  const isHarmony = mode === "harmony";
  const isWeb = mode === "web" || process.env.POCKET_WEB_TARGET === "relay";
  return {
    plugins: [react()],
    base: isHarmony || isWeb ? "./" : "/",
    define: {
      __POCKET_TARGET__: JSON.stringify(isHarmony ? "harmony" : isWeb ? "web" : "desktop"),
      __APP_VERSION__: JSON.stringify(process.env.npm_package_version || "0.2.0"),
    },
    resolve: {
      alias: {
        "@herdr-pocket/protocol": path.resolve(__dirname, "../../packages/protocol/src/index.ts"),
      },
    },
    clearScreen: false,
    worker: {
      format: "es",
    },
    server: {
      port: 1420,
      strictPort: true,
    },
    build: {
      outDir: isHarmony
        ? "../harmony/entry/src/main/resources/rawfile"
        : isWeb
          ? "../relay/src/web/dist"
          : "dist",
      emptyOutDir: true,
      rollupOptions: {
        output: {
          manualChunks(id) {
            const norm = id.replace(/\\/g, "/");
            if (
              norm.includes("/node_modules/react/") ||
              norm.includes("/node_modules/react-dom/") ||
              norm.includes("/node_modules/scheduler/") ||
              norm.includes("vite/preload-helper") ||
              norm.includes("commonjsHelpers")
            ) {
              return "vendor-react";
            }
            if (norm.includes("/node_modules/@xterm/")) {
              return "vendor-xterm";
            }
            if (norm.includes("/node_modules/monaco-editor/")) {
              return "vendor-monaco";
            }
            if (norm.includes("/node_modules/lucide-react/")) {
              return "vendor-icons";
            }
            if (
              norm.includes("/packages/protocol/src/themePresets.") ||
              norm.includes("/packages/protocol/src/modelIcons.") ||
              norm.includes("/packages/protocol/src/modelsMeta.") ||
              norm.includes("/packages/protocol/src/fileIconThemes.") ||
              norm.includes("/apps/desktop/src/lib/fileIconThemes.") ||
              norm.includes("/apps/desktop/src/lib/themePresets.")
            ) {
              return "protocol-data";
            }
            return undefined;
          },
        },
      },
    },
  };
});
