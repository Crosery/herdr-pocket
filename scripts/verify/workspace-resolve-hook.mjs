/**
 * Minimal ESM resolution fallback for root-level tests (`tests/e2e`, `tests/simulation`, etc.)
 * running on strict pnpm workspaces where packages like `ws` live under `apps/hostd/node_modules`
 * or `apps/relay/node_modules` rather than the repository root `node_modules`.
 */
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const FALLBACK_PARENT_URLS = [
  "apps/hostd/package.json",
  "apps/relay/package.json",
  "packages/protocol/package.json",
]
  .map((rel) => resolve(REPO_ROOT, rel))
  .filter((p) => existsSync(p))
  .map((p) => pathToFileURL(p).href);

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
      if (
        code === "ERR_MODULE_NOT_FOUND" &&
        !specifier.startsWith("node:") &&
        !specifier.startsWith("./") &&
        !specifier.startsWith("../") &&
        !specifier.startsWith("/") &&
        !specifier.startsWith("file:")
      ) {
        for (const parentURL of FALLBACK_PARENT_URLS) {
          try {
            return nextResolve(specifier, { ...context, parentURL });
          } catch {
            // Try next workspace package.
          }
        }
      }
      throw err;
    }
  },
});
