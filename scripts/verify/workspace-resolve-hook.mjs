/**
 * Workspace ESM resolution fallback for root-level tests (`tests/bugs`, `tests/contracts`,
 * `tests/guardrails`, `tests/e2e`, `tests/simulation`) running on strict pnpm workspaces
 * where packages like `ws`, `react`, `react-dom`, or `typescript` live under package-local
 * `node_modules` (`apps/hostd`, `apps/relay`, `apps/desktop`, `apps/mobile`) rather than
 * the repository root `node_modules`.
 */
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const WORKSPACE_PACKAGE_ENTRYPOINTS = new Map(
  [
    ["@herdr-pocket/protocol", "packages/protocol/src/index.ts"],
    ["@herdr-pocket/update", "packages/update/src/index.ts"],
  ]
    .map(([pkg, rel]) => [pkg, resolve(REPO_ROOT, rel)])
    .filter(([, abs]) => existsSync(abs))
    .map(([pkg, abs]) => [pkg, pathToFileURL(abs).href]),
);

const FALLBACK_PARENT_URLS = [
  "apps/hostd/package.json",
  "apps/relay/package.json",
  "packages/protocol/package.json",
  "packages/update/package.json",
  "apps/desktop/package.json",
  "apps/mobile/package.json",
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
      if (code === "ERR_MODULE_NOT_FOUND") {
        const directUrl = WORKSPACE_PACKAGE_ENTRYPOINTS.get(specifier);
        if (directUrl) {
          return { url: directUrl, shortCircuit: true };
        }
        if (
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
      }
      throw err;
    }
  },
});
