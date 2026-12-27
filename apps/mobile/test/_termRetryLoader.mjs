/**
 * Minimal ESM resolve hook for `terminal-retry-and-cell-metrics.test.ts`.
 * Uses static top-level Node imports so `.test.ts` stays free of dynamic `node:fs` indirection.
 */
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

let installed = false;

export function installTermRetryProtocolHook() {
  if (installed) return;
  installed = true;
  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") return nextResolve(protoUrl, context);
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL
      ) {
        const base = new URL(specifier, context.parentURL);
        for (const ext of [".ts", ".tsx"]) {
          const candidate = new URL(base.href + ext);
          if (existsSync(fileURLToPath(candidate))) return nextResolve(candidate.href, context);
        }
      }
      return nextResolve(specifier, context);
    },
  });
}
