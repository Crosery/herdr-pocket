import EditorWorker from "monaco-editor/editor/editor.worker.js?worker";
import CssWorker from "monaco-editor/language/css/css.worker.js?worker";
import HtmlWorker from "monaco-editor/language/html/html.worker.js?worker";
import JsonWorker from "monaco-editor/language/json/json.worker.js?worker";
import TsWorker from "monaco-editor/language/typescript/ts.worker.js?worker";
import type * as MonacoNs from "monaco-editor";
import {
  buildPocketMonacoThemeData,
  MONACO_POCKET_THEME_DARK,
  MONACO_POCKET_THEME_LIGHT,
  readPocketThemeCssVars,
} from "./monacoSetup";

type MonacoModule = typeof MonacoNs;

interface MonacoGlobalScope {
  MonacoEnvironment?: {
    getWorker?: (workerId: string, label: string) => Worker;
  };
}

let cachedMonacoPromise: Promise<MonacoModule> | null = null;
let environmentConfigured = false;
let workerFallbackTriggered = false;

function createInertMainThreadFallbackWorker(): Worker {
  const noop = () => {};
  const stub = {
    onmessage: null,
    onmessageerror: null,
    onerror: null,
    postMessage: noop,
    terminate: noop,
    addEventListener: noop,
    removeEventListener: noop,
    dispatchEvent: () => false,
  };
  return stub as unknown as Worker;
}

function createLocalBundledWorker(label: string): Worker {
  if (typeof Worker === "undefined") {
    workerFallbackTriggered = true;
    return createInertMainThreadFallbackWorker();
  }
  try {
    if (label === "json") return new JsonWorker();
    if (label === "css" || label === "scss" || label === "less") return new CssWorker();
    if (label === "html" || label === "handlebars" || label === "razor") return new HtmlWorker();
    if (label === "typescript" || label === "javascript") return new TsWorker();
    return new EditorWorker();
  } catch {
    // Restricted WebViews (e.g. strict CSP or sandboxed embedded engines) gracefully fall back
    // to main-thread tokenization and editing without throwing unhandled worker errors.
    workerFallbackTriggered = true;
    return createInertMainThreadFallbackWorker();
  }
}

export function isMonacoWorkerFallbackActive(): boolean {
  return workerFallbackTriggered;
}

function ensureMonacoEnvironment(): void {
  if (environmentConfigured) return;
  environmentConfigured = true;
  const g = globalThis as unknown as MonacoGlobalScope;
  if (!g.MonacoEnvironment || typeof g.MonacoEnvironment.getWorker !== "function") {
    g.MonacoEnvironment = {
      ...(g.MonacoEnvironment ?? {}),
      getWorker(_workerId: string, label: string): Worker {
        return createLocalBundledWorker(label);
      },
    };
  }
}

/** Registers or refreshes `pocket-light` and `pocket-dark` Monaco themes from current CSS variables. */
export function syncPocketMonacoThemes(monaco: MonacoModule, activeScheme: "light" | "dark"): string {
  const liveVars = readPocketThemeCssVars();
  // Read live vars for the active scheme and neutral Pocket defaults for the sibling scheme,
  // re-defining on every theme toggle so both themes stay pixel-accurate with custom presets.
  monaco.editor.defineTheme(
    MONACO_POCKET_THEME_LIGHT,
    buildPocketMonacoThemeData("light", activeScheme === "light" ? liveVars : {}),
  );
  monaco.editor.defineTheme(
    MONACO_POCKET_THEME_DARK,
    buildPocketMonacoThemeData("dark", activeScheme === "dark" ? liveVars : {}),
  );
  const themeName = activeScheme === "dark" ? MONACO_POCKET_THEME_DARK : MONACO_POCKET_THEME_LIGHT;
  monaco.editor.setTheme(themeName);
  return themeName;
}

/**
 * Lazily loads `monaco-editor` on demand (single-flight).
 * Must only be invoked via dynamic `import("./monacoLoader")` so the main app bundle never pulls Monaco.
 */
export function loadMonacoEngine(): Promise<MonacoModule> {
  if (!cachedMonacoPromise) {
    ensureMonacoEnvironment();
    cachedMonacoPromise = import("monaco-editor")
      .then((mod) => {
        // Keep TS/JS semantic/syntax diagnostics lightweight for standalone workspace files
        // that may not have a full project tsconfig graph loaded in the browser worker.
        try {
          const tsLang = (mod.languages as unknown as {
            typescript?: {
              typescriptDefaults?: { setDiagnosticsOptions?: (o: Record<string, unknown>) => void };
              javascriptDefaults?: { setDiagnosticsOptions?: (o: Record<string, unknown>) => void };
            };
          }).typescript;
          tsLang?.typescriptDefaults?.setDiagnosticsOptions?.({
            noSemanticValidation: true,
            noSyntaxValidation: false,
            noSuggestionDiagnostics: true,
          });
          tsLang?.javascriptDefaults?.setDiagnosticsOptions?.({
            noSemanticValidation: true,
            noSyntaxValidation: false,
            noSuggestionDiagnostics: true,
          });
        } catch {
          // ignore if language worker API shape varies
        }
        return mod;
      })
      .catch((err) => {
        cachedMonacoPromise = null;
        throw err;
      });
  }
  return cachedMonacoPromise;
}
