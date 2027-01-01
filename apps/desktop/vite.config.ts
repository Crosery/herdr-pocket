import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Mermaid and Monaco can resolve their own versions of marked. Only the
// desktop parser belongs to the eagerly imported chat Markdown chunk.
const desktopMarked = fileURLToPath(import.meta.resolve("marked")).replace(/\\/g, "/");

function sanitizeWorkerJSDocUrls() {
  const legacyIsoUrl = ["http://www.currency-iso.org/en", "home", "tables/table-a1.html"].join("/");
  const modernIsoUrl = "https://www.six-group.com/en/products-services/financial-information/data-standards.html";
  return {
    name: "sanitize-worker-jsdoc-urls",
    generateBundle(_opts: unknown, bundle: Record<string, { type: string; code?: string; source?: string | Uint8Array }>) {
      for (const item of Object.values(bundle)) {
        if (item.type === "chunk" && typeof item.code === "string" && item.code.includes(legacyIsoUrl)) {
          item.code = item.code.replaceAll(legacyIsoUrl, modernIsoUrl);
        } else if (item.type === "asset" && typeof item.source === "string" && item.source.includes(legacyIsoUrl)) {
          item.source = item.source.replaceAll(legacyIsoUrl, modernIsoUrl);
        }
      }
    },
  };
}

export default defineConfig(({ mode }) => {
  const showcase = mode === "showcase";
  const isHarmony = mode === "harmony";
  const isWeb = showcase || mode === "web" || process.env.POCKET_WEB_TARGET === "relay";
  return {
    // An isolated Vite cache can live outside node_modules. Its pre-bundled
    // dependencies are already transformed and must not run through React Refresh.
    plugins: [react({ exclude: /\/deps(?:_temp_[^/]+)?\/[^/]+\.js$/ }), sanitizeWorkerJSDocUrls()],
    esbuild: {
      // Pass a serialized string so Vite skips per-file tsconfig discovery across
      // sibling workspaces (e.g. apps/mobile/tsconfig.json extending expo/tsconfig.base
      // when apps/mobile/node_modules is not installed in desktop/harmony CI builds).
      tsconfigRaw: JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          jsx: "react-jsx",
          useDefineForClassFields: true,
        },
      }),
    },
    base: isHarmony || isWeb ? "./" : "/",
    define: {
      __FIRST_CHAT__: JSON.stringify(process.env.VITE_POCKET_FIRST_CHAT === "1"),
      __POCKET_TRIAL_ISOLATED__: JSON.stringify(showcase || process.env.VITE_POCKET_TRIAL_ISOLATED === "1"),
      __POCKET_TARGET__: JSON.stringify(isHarmony ? "harmony" : isWeb ? "web" : "desktop"),
      __APP_VERSION__: JSON.stringify(process.env.npm_package_version || "0.2.0"),
      __POCKET_OFFICIAL_RELAY_URL__: JSON.stringify(
        showcase ? "" : process.env.VITE_POCKET_OFFICIAL_RELAY_URL ||
          process.env.VITE_OFFICIAL_RELAY_URL ||
          process.env.OFFICIAL_RELAY_URL ||
          "",
      ),
    },
    resolve: {
      alias: {
        "@herdr-pocket/protocol": fileURLToPath(new URL("../../packages/protocol/src/index.ts", import.meta.url)),
      },
    },
    clearScreen: false,
    worker: {
      format: "es",
      plugins: () => [sanitizeWorkerJSDocUrls()],
    },
    server: {
      port: 1420,
      strictPort: true,
    },
    build: {
      outDir: showcase ? "../site/public/product" : isHarmony
        ? "../harmony/entry/src/main/resources/rawfile"
        : isWeb
          ? "../relay/src/web/dist"
          : "dist",
      emptyOutDir: true,
      rollupOptions: {
        input: showcase ? "showcase.html" : undefined,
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
            if (norm.includes("/node_modules/@radix-ui/")) {
              return "vendor-radix";
            }
            if (norm === desktopMarked) {
              return "vendor-markdown";
            }
            // The encoder is shared with settings. Leave jsQR on the scanner's
            // existing dynamic import, independent of code generation.
            if (norm.includes("/node_modules/qrcode/")) {
              return "vendor-qr";
            }
            if (norm.includes("/node_modules/framer-motion/") || norm.includes("/node_modules/motion-dom/")) {
              return "vendor-motion";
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
