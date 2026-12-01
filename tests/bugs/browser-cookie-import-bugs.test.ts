/**
 * Executable Failing-First TDD Suite for Full Cookie Import ("每次导入是全量导入").
 *
 * Every test in this file asserts the EXPECTED CORRECT behavior for full-profile
 * cookie import across Desktop Bridge (`apps/desktop/src/lib/bridge.ts`),
 * Desktop UI (`apps/desktop/src/components/CookieImport.tsx`),
 * Hostd Loopback Bridge & Engine (`apps/hostd/src/browserPlugin.ts`,
 * `apps/hostd/src/aiBrowserEngine.ts`, `apps/hostd/src/portal/cdpBrowser.ts`),
 * Protocol (`packages/protocol/src/index.ts`), and Native Rust / CEF Importers
 * (`apps/desktop/src-tauri/src/cookies/mod.rs`, `apps/desktop/src-tauri/src/cef_host.rs`,
 * `plugins/pocket/ai-browser/cef/engine/src/engine.rs`, `.../ipc.rs`).
 *
 * Paired ledger: `tests/bugs/browser-cookie-import-bugs.md`.
 *
 * Run directly from repository root (zero external loader required):
 *   node --test tests/bugs/browser-cookie-import-bugs.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const protoUrl = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;
const updateUrl = new URL("../../packages/update/src/index.ts", import.meta.url).href;

// ---------------------------------------------------------------------------
// Self-contained module loader hooks (works with or without node_modules)
// ---------------------------------------------------------------------------

type TauriInvokeFn = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

const g = globalThis as unknown as {
  __hpCookieTestInvoke?: TauriInvokeFn;
  window?: Record<string, unknown>;
  localStorage?: Storage;
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return nextResolve(protoUrl, context);
    }
    if (specifier === "@herdr-pocket/update") {
      return nextResolve(updateUrl, context);
    }
    if (specifier === "@tauri-apps/api/core") {
      return { url: "herdr-cookie-stub:tauri-core", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/event" || specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-cookie-stub:tauri-noop", shortCircuit: true };
    }
    if (
      specifier === "react" ||
      specifier === "lucide-react" ||
      specifier.endsWith(".css")
    ) {
      return { url: `herdr-cookie-stub:ui:${specifier}`, shortCircuit: true };
    }
    if (specifier === "./PocketUI" || specifier === "./PocketUI.tsx") {
      return { url: "herdr-cookie-stub:ui:PocketUI", shortCircuit: true };
    }
    if (specifier === "../lib/config" || specifier === "../lib/relay" || specifier === "../lib/native") {
      if (context.parentURL?.endsWith("/CookieImport.tsx")) {
        return { url: `herdr-cookie-stub:ui:${specifier}`, shortCircuit: true };
      }
    }
    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ERR_MODULE_NOT_FOUND" && specifier === "ws") {
        return { url: "herdr-cookie-stub:ws", shortCircuit: true };
      }
      if (
        code === "ERR_MODULE_NOT_FOUND" &&
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z]+$/i.test(specifier)
      ) {
        for (const ext of [".ts", ".tsx"]) {
          try {
            return nextResolve(specifier + ext, context);
          } catch {
            // try next extension
          }
        }
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url === "herdr-cookie-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function invoke(cmd, args) {
            const fn = globalThis.__hpCookieTestInvoke;
            if (!fn) throw new Error("No mock Tauri invoke handler registered");
            return fn(cmd, args);
          }
        `,
      };
    }
    if (url === "herdr-cookie-stub:tauri-noop") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export async function listen() { return () => {}; } export default {};`,
      };
    }
    if (url === "herdr-cookie-stub:ws") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export class WebSocket {
            static OPEN = 1;
            readyState = 3;
            on() {}
            send() {}
            close() {}
          }
          export default WebSocket;
        `,
      };
    }
    if (url.startsWith("herdr-cookie-stub:ui:")) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const noop = () => null;
          export const useEffect = noop;
          export const useLayoutEffect = noop;
          export const useMemo = (fn) => fn();
          export const useCallback = (fn) => fn;
          export const useRef = (v) => ({ current: v });
          export const useState = (v) => [typeof v === "function" ? v() : v, noop];
          export const useSyncExternalStore = (_sub, getSnap) => getSnap();
          export const useContext = () => undefined;
          export const createContext = () => ({ Provider: noop, Consumer: noop });
          export const Fragment = Symbol("Fragment");
          export const createElement = noop;
          export const ChevronLeft = noop;
          export const Cookie = noop;
          export const Search = noop;
          export const ShieldCheck = noop;
          export const PocketButton = noop;
          export const PocketCheckbox = noop;
          export const PocketInput = noop;
          export const PocketModal = noop;
          export const useToast = () => noop;
          export const useClientConfig = () => ({ browser: { cookieImport: "ask" } });
          export const rpcCall = async () => ({});
          export const native = {};
          export default {};
        `,
      };
    }
    if (url.endsWith("/apps/desktop/src/components/CookieImport.tsx")) {
      // Load pure-TS helpers (`describeImport`) cleanly without requiring a JSX compiler.
      const src = readFileSync(fileURLToPath(url), "utf8");
      const cut = src.indexOf("export function CookieImportDialog(");
      if (cut <= 0) {
        throw new Error("Unexpected CookieImport.tsx structure: CookieImportDialog export not found");
      }
      return {
        format: "module",
        shortCircuit: true,
        source: stripTypeScriptTypes(src.slice(0, cut)),
      };
    }
    return nextLoad(url, context);
  },
});

const bridge = await import("../../apps/desktop/src/lib/bridge.ts");
const { describeImport } = await import("../../apps/desktop/src/components/CookieImport.tsx");
const { CdpSession } = await import("../../apps/hostd/src/portal/cdpBrowser.ts");
const { AiBrowserEngine } = await import("../../apps/hostd/src/aiBrowserEngine.ts");
const { startResidentBrowserBridge, stopResidentBrowserBridge } = await import(
  "../../apps/hostd/src/browserPlugin.ts"
);

// ---------------------------------------------------------------------------
// Test Helpers & Stateful Chromium-Accurate CDP Cookie Jar Simulator
// ---------------------------------------------------------------------------

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  await stopResidentBrowserBridge().catch(() => {});
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function withTauriMock<T>(
  handler: TauriInvokeFn,
  run: (calls: Array<{ cmd: string; args?: Record<string, unknown> }>) => Promise<T>,
): Promise<T> {
  const prevWindow = g.window;
  const prevInvoke = g.__hpCookieTestInvoke;
  const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
  g.window = { __TAURI_INTERNALS__: {} };
  g.__hpCookieTestInvoke = async (cmd, args) => {
    calls.push({ cmd, args });
    return handler(cmd, args);
  };
  return run(calls).finally(() => {
    g.window = prevWindow;
    g.__hpCookieTestInvoke = prevInvoke;
  });
}

interface SimulatedCookie {
  name: string;
  value: string;
  domain?: string;
  url?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: string;
  expires?: number;
  partitionKey?: { topLevelSite: string; hasCrossSiteAncestor: boolean };
}

interface CdpCallRecord {
  method: string;
  params: Record<string, unknown>;
}

/**
 * Simulates real Chromium DevTools Protocol cookie validation & storage:
 * - Keyed by `(contextId, name, hostKey, hostOnly, path, partitionKey)` per RFC 6265 + CHIPS.
 * - `Storage.setCookies` respects `browserContextId` and rejects the entire batch if ANY
 *   cookie violates Chromium's `CanonicalCookie::CreateSanitizedCookie` rules.
 * - `Network.setCookies` mirrors real Chromium's `NetworkHandler::SetCookies`: it returns `{}`
 *   WITHOUT throwing even when invalid cookies are silently dropped, and ignores `browserContextId`.
 * - `Network.setCookie` returns `{ success: boolean }`.
 */
class FakeChromiumCookieBackend {
  readonly calls: CdpCallRecord[] = [];
  readonly jarByContext = new Map<string, Map<string, SimulatedCookie>>();
  readonly nowUnixSec: number;
  private forceErrorOnCanaryValue?: string;

  constructor(opts?: { nowUnixSec?: number; forceErrorOnCanaryValue?: string }) {
    this.nowUnixSec = opts?.nowUnixSec ?? Math.floor(Date.now() / 1000);
    this.forceErrorOnCanaryValue = opts?.forceErrorOnCanaryValue;
  }

  private getJar(contextId: string): Map<string, SimulatedCookie> {
    let jar = this.jarByContext.get(contextId);
    if (!jar) {
      jar = new Map();
      this.jarByContext.set(contextId, jar);
    }
    return jar;
  }

  validateCookie(c: SimulatedCookie): { ok: true; key: string; normalized: SimulatedCookie } | { ok: false; reason: string } {
    if (!c || typeof c.name !== "string" || !c.name.trim()) {
      return { ok: false, reason: "missing cookie name" };
    }
    if (typeof c.value !== "string") {
      return { ok: false, reason: "non-string cookie value" };
    }
    // Control chars (NUL, CR, LF, etc.) are rejected by Chromium CanonicalCookie.
    if (/[\x00-\x1f\x7f]/.test(c.value)) {
      return { ok: false, reason: `invalid control character in cookie value: ${c.value}` };
    }
    if (this.forceErrorOnCanaryValue && c.value.includes(this.forceErrorOnCanaryValue)) {
      return { ok: false, reason: `CDP Storage.setCookies rejected value=${c.value}` };
    }
    const hasDomain = typeof c.domain === "string" && c.domain.trim().length > 0;
    const hasUrl = typeof c.url === "string" && c.url.trim().length > 0;
    if (!hasDomain && !hasUrl) {
      return { ok: false, reason: "cookie requires domain or url" };
    }
    let host = "";
    let hostOnly = false;
    if (hasDomain) {
      host = c.domain!.trim().toLowerCase();
      hostOnly = !host.startsWith(".");
    } else {
      try {
        const parsed = new URL(c.url!);
        host = parsed.hostname.toLowerCase();
        hostOnly = true;
      } catch {
        return { ok: false, reason: "invalid cookie url" };
      }
    }
    if (!host) return { ok: false, reason: "empty cookie host" };

    const path = typeof c.path === "string" && c.path.length > 0 ? c.path : "/";
    const secure = Boolean(c.secure);

    // RFC 6265bis `__Host-` prefix: MUST be secure, path === "/", and host-only (no `domain`).
    if (c.name.startsWith("__Host-")) {
      if (!secure || path !== "/" || hasDomain) {
        return { ok: false, reason: "__Host- cookie must be secure, path='/', and omit domain" };
      }
    }
    // RFC 6265bis `__Secure-` prefix: MUST be secure.
    if (c.name.startsWith("__Secure-") && !secure) {
      return { ok: false, reason: "__Secure- cookie must be secure" };
    }
    // Chromium rejects SameSite=None without Secure.
    if (c.sameSite === "None" && !secure) {
      return { ok: false, reason: "SameSite=None requires Secure" };
    }

    const partKey = c.partitionKey
      ? `${c.partitionKey.topLevelSite}|${c.partitionKey.hasCrossSiteAncestor ? "1" : "0"}`
      : "";
    const key = `${c.name}\0${host}\0${hostOnly ? "H" : "D"}\0${path}\0${partKey}`;
    return { ok: true, key, normalized: { ...c, path } };
  }

  async handleCdp(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.calls.push({ method, params });

    if (method === "Storage.setCookies") {
      const ctx = typeof params.browserContextId === "string" ? params.browserContextId : "default";
      const list = Array.isArray(params.cookies) ? (params.cookies as SimulatedCookie[]) : [];
      const validated: Array<{ key: string; cookie: SimulatedCookie }> = [];
      for (const item of list) {
        const res = this.validateCookie(item);
        if (!res.ok) {
          throw new Error(`Storage.setCookies failed: ${res.reason}`);
        }
        validated.push({ key: res.key, cookie: res.normalized });
      }
      const jar = this.getJar(ctx);
      for (const { key, cookie } of validated) {
        if (typeof cookie.expires === "number" && cookie.expires > 0 && cookie.expires <= this.nowUnixSec) {
          jar.delete(key);
        } else {
          jar.set(key, cookie);
        }
      }
      return {};
    }

    if (method === "Network.setCookies") {
      // Mirrors Chromium NetworkHandler::SetCookies: ignores browserContextId and silently drops invalid cookies.
      const list = Array.isArray(params.cookies) ? (params.cookies as SimulatedCookie[]) : [];
      const jar = this.getJar("default");
      for (const item of list) {
        const res = this.validateCookie(item);
        if (!res.ok) continue;
        if (typeof res.normalized.expires === "number" && res.normalized.expires > 0 && res.normalized.expires <= this.nowUnixSec) {
          jar.delete(res.key);
        } else {
          jar.set(res.key, res.normalized);
        }
      }
      return {};
    }

    if (method === "Network.setCookie") {
      const item = params as unknown as SimulatedCookie;
      const res = this.validateCookie(item);
      if (!res.ok) return { success: false };
      const jar = this.getJar("default");
      if (typeof res.normalized.expires === "number" && res.normalized.expires > 0 && res.normalized.expires <= this.nowUnixSec) {
        jar.delete(res.key);
      } else {
        jar.set(res.key, res.normalized);
      }
      return { success: true };
    }

    return {};
  }
}

function makeBackedCdpSession(
  portalId: string,
  targetId: string,
  url: string,
  backend: FakeChromiumCookieBackend,
  browserContextId?: string,
): InstanceType<typeof CdpSession> {
  const sess = new CdpSession(portalId, targetId, url, browserContextId);
  (sess as unknown as { cdp: (m: string, p: Record<string, unknown>, t?: number) => Promise<Record<string, unknown>> }).cdp =
    (method, params) => backend.handleCdp(method, params);
  return sess;
}

function makeFakePoolWithBackend(backend: FakeChromiumCookieBackend) {
  const sessions = new Map<string, InstanceType<typeof CdpSession>>();
  let nextTarget = 1;
  let nextCtx = 1;
  return {
    sessions,
    onBrowserEvent: () => () => {},
    onPopupCreated: () => () => {},
    onTargetDestroyed: () => () => {},
    resolveBinaryInfo: async () => ({
      bin: "/fake/chrome-headless-shell",
      isHeadlessShell: true,
      profileDir: "/fake/profile",
    }),
    get(portalId: string) {
      const s = sessions.get(portalId);
      return s && !s.closed ? s : undefined;
    },
    async createBrowserContext() {
      return `ctx-${nextCtx++}`;
    },
    async disposeBrowserContext() {},
    async open(portalId: string, url: string, opts?: { browserContextId?: string }) {
      const existing = sessions.get(portalId);
      if (existing && !existing.closed) {
        existing.url = url;
        return { url, title: url, targetId: existing.targetId };
      }
      const targetId = `target-${nextTarget++}`;
      const sess = makeBackedCdpSession(portalId, targetId, url, backend, opts?.browserContextId);
      sessions.set(portalId, sess);
      return { url, title: url, targetId };
    },
    async browserCdp() {
      return { ok: true };
    },
    async popoutUrl() {
      return { launched: true, note: "popped" };
    },
    close(portalId: string) {
      const s = sessions.get(portalId);
      if (s) {
        s.closed = true;
        sessions.delete(portalId);
      }
    },
    closeAll() {
      for (const k of [...sessions.keys()]) this.close(k);
    },
  };
}

const NOW_SEC = Math.floor(Date.now() / 1000);
const FUTURE_EXPIRES = NOW_SEC + 86_400 * 365;
const FUTURE_EXPIRES_V2 = NOW_SEC + 86_400 * 730;
const PAST_EXPIRES = 1_000_000_000; // 2001-09-09T01:46:40Z (always in the past)

function readRepoFile(relPath: string): string {
  return readFileSync(join(REPO_ROOT, relPath), "utf8");
}

/**
 * Extracts the exact brace-balanced Rust function source (signature + `{ ... }` body)
 * without spilling into adjacent functions. Skips line/block comments, normal/raw
 * string literals, and char literals (while preserving Rust lifetimes like `'static`).
 */
function extractRustFnBody(src: string, fnSignaturePrefix: string): string {
  const start = src.indexOf(fnSignaturePrefix);
  assert.ok(start >= 0, `expected Rust function signature "${fnSignaturePrefix}"`);

  let i = start;
  let parenDepth = 0;
  let braceDepth = 0;
  let bodyStarted = false;

  const isIdentChar = (ch: string | undefined) => !!ch && /[A-Za-z0-9_]/.test(ch);

  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1];

    // Line comment
    if (ch === "/" && next === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl === -1 ? src.length : nl + 1;
      continue;
    }

    // Nested block comment
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < src.length && depth > 0) {
        if (src[i] === "/" && src[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (src[i] === "*" && src[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      continue;
    }

    // Raw string literal: r"...", r#"..."#, br#"..."#
    if (ch === "r" && (i === 0 || !isIdentChar(src[i - 1]) || (src[i - 1] === "b" && (i === 1 || !isIdentChar(src[i - 2]))))) {
      let j = i + 1;
      let hashes = 0;
      while (src[j] === "#") {
        hashes += 1;
        j += 1;
      }
      if (src[j] === '"') {
        const closing = '"' + "#".repeat(hashes);
        const endQuote = src.indexOf(closing, j + 1);
        i = endQuote === -1 ? src.length : endQuote + closing.length;
        continue;
      }
    }

    // Standard string literal
    if (ch === '"') {
      i += 1;
      while (i < src.length) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    // Char literal (`'a'`, `'\''`, `'\n'`, `'\x7f'`, `'\u{...}'`) — skip without tripping on `'static` lifetimes
    if (ch === "'") {
      if (next === "\\") {
        const endChar = src.indexOf("'", i + 2);
        if (endChar !== -1 && endChar - i <= 12) {
          i = endChar + 1;
          continue;
        }
      } else if (next && next !== "'" && src[i + 2] === "'") {
        i += 3;
        continue;
      }
    }

    if (!bodyStarted) {
      if (ch === "(") parenDepth += 1;
      else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
      else if (ch === "{" && parenDepth === 0) {
        bodyStarted = true;
        braceDepth = 1;
      }
    } else {
      if (ch === "{") braceDepth += 1;
      else if (ch === "}") {
        braceDepth -= 1;
        if (braceDepth === 0) {
          return src.slice(start, i + 1);
        }
      }
    }

    i += 1;
  }

  assert.fail(`unterminated Rust function body for "${fnSignaturePrefix}"`);
}

function postJsonLoopback(
  port: number,
  path: string,
  token: string,
  rawBody: string,
): Promise<{ status: number; text: string; transportError?: string }> {
  return new Promise((resolve) => {
    const buf = Buffer.from(rawBody, "utf8");
    let settled = false;
    let gotResponse = false;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (out: { status: number; text: string; transportError?: string }) => {
      if (settled) return;
      settled = true;
      if (fallbackTimer) clearTimeout(fallbackTimer);
      resolve(out);
    };
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "POST",
        agent: false,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "Content-Length": buf.byteLength,
          Connection: "close",
        },
      },
      (res) => {
        gotResponse = true;
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          finish({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", (err) => {
          finish({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
            transportError: err.message,
          });
        });
      },
    );
    req.on("error", (err: NodeJS.ErrnoException) => {
      // Server may send HTTP 400 and close the socket as soon as the 4 MB cap is hit while
      // the client is still flushing the remaining bytes (EPIPE / ECONNRESET). Let an in-flight
      // HTTP response finish first; otherwise surface the early server abort cleanly.
      if (gotResponse) return;
      if (err.code === "EPIPE" || err.code === "ECONNRESET") {
        fallbackTimer = setTimeout(() => {
          if (!gotResponse) {
            finish({ status: 0, text: "", transportError: `${err.code}: ${err.message}` });
          }
        }, 25);
        return;
      }
      finish({ status: 0, text: "", transportError: `${err.code ?? "ERR"}: ${err.message}` });
    });
    req.end(buf);
  });
}

// ---------------------------------------------------------------------------
// Failing-First Full Cookie Import TDD Suite
// ---------------------------------------------------------------------------

describe("Full Cookie Import Failing-First TDD Suite (expected RED until implemented)", () => {
  test("BUG-COOKIE-01: desktop bridge importCookies() defaults to full multi-domain import (['*'] + includeSession: true) even when no panel is open or only one tab is active", async () => {
    // Case A: No browser panels currently open — full import must NOT fail asking the user to open a tab first.
    await withTauriMock(
      async (cmd) => {
        if (cmd === "browser_list") return [];
        if (cmd === "cookie_import") {
          return { imported: 840, expired: 12, session: 0, appBound: 0, failed: 0, domains: 215 };
        }
        throw new Error(`Unexpected command: ${cmd}`);
      },
      async (calls) => {
        let res: Awaited<ReturnType<typeof bridge.importCookies>> | undefined;
        let caught: unknown = null;
        try {
          res = await bridge.importCookies({ sourceId: "chrome:Default" });
        } catch (err) {
          caught = err;
        }
        assert.equal(
          caught,
          null,
          `importCookies() must run full import without requiring an open tab, but threw: ${String(caught)}`,
        );
        const importCall = calls.find((c) => c.cmd === "cookie_import");
        assert.ok(importCall, "expected cookie_import command to be invoked");
        assert.deepEqual(importCall.args?.domains, ["*"], "full import must pass wildcard ['*'] domains");
        assert.equal(importCall.args?.includeSession, true, "full import must include session cookies by default");
        assert.equal(res?.imported, 840);
      },
    );

    // Case B: One tab open on active.example.test — full import must NOT filter down to only active.example.test.
    await withTauriMock(
      async (cmd) => {
        if (cmd === "browser_list") {
          return [{ id: "panel-1", url: "https://active.example.test/dashboard" }];
        }
        if (cmd === "cookie_import") {
          return { imported: 1240, expired: 5, session: 0, appBound: 0, failed: 0, domains: 310 };
        }
        throw new Error(`Unexpected command: ${cmd}`);
      },
      async (calls) => {
        await bridge.importCookies({ sourceId: "chrome:Default" });
        const importCall = calls.find((c) => c.cmd === "cookie_import");
        assert.ok(importCall, "expected cookie_import command to be invoked");
        assert.deepEqual(
          importCall.args?.domains,
          ["*"],
          `expected full multi-domain wildcard ['*'], got ${JSON.stringify(importCall.args?.domains)}`,
        );
        assert.equal(
          importCall.args?.includeSession,
          true,
          "full import must include session cookies by default",
        );
      },
    );
  });

  test("BUG-COOKIE-02: CEF and local CDP bridge cookie importers default to full import (['*']) and report accurate distinct imported domain counts", async () => {
    await withTauriMock(
      async (cmd) => {
        if (cmd === "cef_cookies_import" || cmd === "cookie_inject_cdp" || cmd === "cookie_import") {
          return {
            imported: 3250,
            expired: 18,
            session: 0,
            appBound: 4,
            failed: 2,
            domains: 1180,
          };
        }
        throw new Error(`Unexpected command: ${cmd}`);
      },
      async (calls) => {
        let cefRes: Awaited<ReturnType<typeof bridge.importCookiesToCef>> | undefined;
        let cefErr: unknown = null;
        try {
          cefRes = await bridge.importCookiesToCef({ sourceId: "chrome:Default" });
        } catch (err) {
          cefErr = err;
        }
        assert.equal(
          cefErr,
          null,
          `importCookiesToCef() must default to full import when domains omitted, but threw: ${String(cefErr)}`,
        );

        let cdpRes: Awaited<ReturnType<typeof bridge.injectCookiesToLocalCdpSpace>> | undefined;
        let cdpErr: unknown = null;
        try {
          cdpRes = await bridge.injectCookiesToLocalCdpSpace({
            sourceId: "chrome:Default",
            spaceId: "sp-full",
            sourceLabel: "Google Chrome",
          });
        } catch (err) {
          cdpErr = err;
        }
        assert.equal(
          cdpErr,
          null,
          `injectCookiesToLocalCdpSpace() must default to full import when domains omitted, but threw: ${String(cdpErr)}`,
        );

        const cefCall = calls.find((c) => c.cmd === "cef_cookies_import");
        const cdpCall = calls.find((c) => c.cmd === "cookie_inject_cdp");
        assert.deepEqual(cefCall?.args?.domains, ["*"]);
        assert.deepEqual(cdpCall?.args?.domains, ["*"]);

        // Summary must show actual 1180 imported sites, NEVER "1 个站点" from ["*"].length === 1.
        const cefDesc = describeImport(cefRes!, "Google Chrome");
        const cdpDesc = describeImport(cdpRes!, "Google Chrome");
        assert.match(
          cefDesc.summary,
          /1180\s*个站点/,
          `expected CEF import summary to show 1180 sites, got: ${cefDesc.summary}`,
        );
        assert.match(
          cdpDesc.summary,
          /1180\s*个站点/,
          `expected CDP import summary to show 1180 sites, got: ${cdpDesc.summary}`,
        );
      },
    );
  });

  test("BUG-COOKIE-03: CookieImport UI defaults to 1-click full multi-domain import (no active-host-only quick import and no 1,000-domain list truncation)", () => {
    const uiSrc = readRepoFile("apps/desktop/src/components/CookieImport.tsx");

    // 1. Quick-import must NOT restrict to only [bare(currentHost)] (single active tab domain).
    assert.doesNotMatch(
      uiSrc,
      /deliverCookies\(\s*s\s*,\s*\[\s*bare\(\s*currentHost\s*\)\s*\]/,
      "CookieImport.tsx quick-import must perform full multi-domain import (['*']), not single-host [bare(currentHost)]",
    );

    // 2. Non-CDP "all" import must pass wildcard ["*"] rather than mapping the 1,000-capped `domains` preview array.
    assert.doesNotMatch(
      uiSrc,
      /\(domains\s*\?\?\s*\[\]\)\.map\(\s*\(\s*d\s*\)\s*=>\s*d\.domain\s*\)/,
      "CookieImport.tsx must pass ['*'] for full import on all backends instead of mapping truncated `domains` list",
    );

    // 3. Selecting a browser source must not require picking individual domains first via a '选网站' gate.
    assert.doesNotMatch(
      uiSrc,
      />\s*选网站\s*</,
      "CookieImport.tsx browser source action must trigger full import directly instead of gating behind per-site selection",
    );
  });

  test("BUG-COOKIE-04: native Rust cookie importer has zero artificial 2,500-cookie or 1,000-domain caps on large multi-domain jars", () => {
    // Build a real synthetic Chromium SQLite database with 3,500 cookies across 1,250 distinct domains
    // (host-only, leading-dot, nested subdomains, localhost, and RFC5737 IP hosts).
    const dir = makeTempDir("hp-cookie-jar-3500-");
    const dbPath = join(dir, "Cookies");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE meta(key TEXT, value TEXT);
        INSERT INTO meta VALUES('version', '24');
        CREATE TABLE cookies(
          host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT,
          expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER,
          top_frame_site_key TEXT, has_cross_site_ancestor INTEGER
        );
      `);
      const futureChromeUs = (FUTURE_EXPIRES + 11_644_473_600) * 1_000_000;
      const insert = db.prepare(
        "INSERT INTO cookies VALUES (?, ?, ?, X'', '/', ?, 1, 1, 1, '', 0)",
      );
      db.exec("BEGIN");
      const specialHosts = [
        "a.example.test",
        ".b.example.test",
        "sub.c.example.test",
        "localhost",
        "192.0.2.10",
      ];
      for (let i = 0; i < 3500; i += 1) {
        const domainIdx = i % 1250;
        const host =
          domainIdx < specialHosts.length
            ? specialHosts[domainIdx]!
            : domainIdx % 2 === 0
              ? `.site-${domainIdx}.example.test`
              : `app-${domainIdx}.example.test`;
        insert.run(host, `ck_${i}`, `val-placeholder-${i}`, i % 5 === 0 ? 0 : futureChromeUs);
      }
      db.exec("COMMIT");

      const rowCount = (db.prepare("SELECT COUNT(*) AS n FROM cookies").get() as { n: number }).n;
      const domainCount = (
        db.prepare("SELECT COUNT(DISTINCT LTRIM(LOWER(host_key), '.')) AS n FROM cookies").get() as {
          n: number;
        }
      ).n;
      assert.equal(rowCount, 3500);
      assert.equal(domainCount, 1250);
    } finally {
      db.close();
    }

    const rustCookiesSrc = readRepoFile("apps/desktop/src-tauri/src/cookies/mod.rs");

    // 1. Must NOT hard-cap CDP/CEF full imports at MAX_CDP_COOKIES (2500).
    assert.doesNotMatch(
      rustCookiesSrc,
      /const\s+MAX_CDP_COOKIES\s*:\s*usize\s*=\s*2500\b/,
      "cookies/mod.rs must not hard-cap full cookie imports at MAX_CDP_COOKIES = 2500",
    );
    assert.doesNotMatch(
      rustCookiesSrc,
      /\.into_iter\(\)\.take\(\s*MAX_CDP_COOKIES\s*\)/,
      "cookies/mod.rs must not drop cookies via .take(MAX_CDP_COOKIES)",
    );

    // 2. Must NOT silently truncate domain listing at 1,000 domains.
    assert.doesNotMatch(
      rustCookiesSrc,
      /out\.truncate\(\s*1000\s*\)/,
      "cookies/mod.rs must not truncate domain enumeration at 1,000 domains",
    );
  });

  test("BUG-COOKIE-05: large full cookie jars (3,500+ cookies, >4 MB JSON) transfer cleanly over loopback bridge and chunked Rust/CEF HTTP transport", async () => {
    const dir = makeTempDir("hp-cookie-large-bridge-");
    const bridgePath = join(dir, "hostd-browser.json");
    const cfgPath = join(dir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ plugins: { aiBrowser: true } }), "utf8");

    const backend = new FakeChromiumCookieBackend();
    const pool = makeFakePoolWithBackend(backend);
    const engine = new AiBrowserEngine({
      profileRoot: join(dir, "profile"),
      pool: pool as unknown as NonNullable<ConstructorParameters<typeof AiBrowserEngine>[0]>["pool"],
    });

    // Open a space so `/v1/browser/local-import-cookies` targets a live CdpSession.
    const opened = await engine.act({
      op: "open",
      actor: "user",
      url: "https://a.example.test/",
    });
    assert.equal(opened.ok, true);

    await stopResidentBrowserBridge().catch(() => {});
    const { port } = await startResidentBrowserBridge(engine, {
      bridgePath,
      configPath: cfgPath,
      enabledOverride: true,
    });
    const bridgeInfo = JSON.parse(readFileSync(bridgePath, "utf8")) as { token: string };

    // Build a realistic 3,600-cookie full jar (~5.1 MB serialized JSON, exceeding the 4 MB readJsonBody cap).
    const pad = "x".repeat(1200);
    const largeCookies = Array.from({ length: 3600 }, (_, i) => ({
      name: `session_cookie_${i}`,
      value: `placeholder-val-${i}-${pad}`,
      domain: i % 2 === 0 ? `.d${i % 600}.example.test` : undefined,
      url: i % 2 === 1 ? `https://h${i % 600}.example.test/` : undefined,
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "Lax" as const,
      expires: FUTURE_EXPIRES,
    }));
    const rawBody = JSON.stringify({
      spaceId: opened.spaceId,
      sourceLabel: "Google Chrome",
      cookies: largeCookies,
    });
    assert.ok(
      Buffer.byteLength(rawBody, "utf8") > 4 * 1024 * 1024,
      "test fixture must exceed the 4 MB legacy body cap",
    );

    try {
      const resp = await postJsonLoopback(port, "/v1/browser/local-import-cookies", bridgeInfo.token, rawBody);
      let json: { ok?: boolean; applied?: number; rejected?: number; error?: string } = {};
      if (resp.text) {
        try {
          json = JSON.parse(resp.text) as typeof json;
        } catch {
          // keep empty json; status assertion below reports raw text
        }
      }
      assert.equal(
        resp.status,
        200,
        `expected HTTP 200 for full 3,600-cookie jar (>4 MB), got HTTP ${resp.status}${resp.transportError ? ` (${resp.transportError})` : ""}${json.error ? `: ${json.error}` : resp.text ? `: ${resp.text}` : ""}`,
      );
      assert.equal(json.applied, 3600);
      assert.equal(json.rejected, 0);

      // Verify Rust->CEF and Rust->hostd cookie importers chunk large payloads instead of sending one giant POST
      // that overflows CEF ipc.rs's 2 MB MAX_REQ_BYTES or times out on 12s/20s single-shot requests.
      const cefHostSrc = readRepoFile("apps/desktop/src-tauri/src/cef_host.rs");
      const cefFnBody = extractRustFnBody(cefHostSrc, "pub async fn cef_cookies_import(");
      assert.match(
        cefFnBody,
        /\.chunks\(|chunk|batch/i,
        "cef_host.rs cef_cookies_import() must chunk large cookie arrays across multiple /v1/cookies/import requests",
      );

      const cookiesRustSrc = readRepoFile("apps/desktop/src-tauri/src/cookies/mod.rs");
      const cdpFnBody = extractRustFnBody(cookiesRustSrc, "pub async fn cookie_inject_cdp(");
      assert.match(
        cdpFnBody,
        /\.chunks\(|chunk|batch/i,
        "cookies/mod.rs cookie_inject_cdp() must chunk large cookie arrays across multiple loopback requests",
      );
    } finally {
      await stopResidentBrowserBridge().catch(() => {});
    }
  });

  test("BUG-COOKIE-06: CdpSession.setCookies() isolates a single malformed cookie inside a 200-cookie batch without silent Network.setCookies miscounting or breaking browserContextId isolation", async () => {
    const backend = new FakeChromiumCookieBackend();
    const sess = makeBackedCdpSession(
      "ptl-batch-1",
      "target-batch-1",
      "https://app.example.test/",
      backend,
      "ctx-isolated-42",
    );

    // 199 valid cookies + 1 malformed cookie (contains NUL control byte) inside one 200-cookie chunk.
    const batch = Array.from({ length: 200 }, (_, i) => ({
      name: `ck_${i}`,
      value: i === 137 ? "bad\x00control-byte" : `ok-placeholder-${i}`,
      domain: `.d${i % 40}.example.test`,
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "Lax" as const,
      expires: FUTURE_EXPIRES,
    }));

    const res = await sess.setCookies(batch);

    // Must accurately report 199 applied + 1 rejected (NEVER falsely report 200/0 via silent Network.setCookies!).
    assert.equal(
      res.applied,
      199,
      `expected exactly 199 valid cookies applied after isolating malformed cookie #137, got applied=${res.applied}, rejected=${res.rejected}`,
    );
    assert.equal(
      res.rejected,
      1,
      `expected exactly 1 malformed cookie rejected, got rejected=${res.rejected}`,
    );

    // Must keep ALL 199 cookies inside the isolated `ctx-isolated-42` browserContextId (zero leakage into "default" context).
    assert.equal(
      backend.jarByContext.get("ctx-isolated-42")?.size ?? 0,
      199,
      "all 199 valid cookies must land in isolated browserContextId ctx-isolated-42",
    );
    assert.equal(
      backend.jarByContext.get("default")?.size ?? 0,
      0,
      "isolated context cookie import must not leak cookies into default context via Network.setCookies",
    );
  });

  test("BUG-COOKIE-07: CdpSession.setCookies() and protocol schema preserve full attributes (httpOnly, secure, sameSite, session vs expires, path, host-only vs .domain, __Host-, __Secure-, partitionKey) and skip expired cookies", async () => {
    const nowSec = NOW_SEC;
    const futureSec = FUTURE_EXPIRES;
    const pastSec = PAST_EXPIRES;

    const backend = new FakeChromiumCookieBackend({ nowUnixSec: nowSec });
    const sess = makeBackedCdpSession("ptl-attr", "target-attr", "https://app.example.test/", backend);

    const inputCookies = [
      // 1. Domain persistent cookie (Strict, httpOnly, secure, custom path)
      {
        name: "persist_strict",
        value: "v-strict",
        domain: ".app.example.test",
        path: "/api/v1",
        secure: true,
        httpOnly: true,
        sameSite: "Strict" as const,
        expires: futureSec,
      },
      // 2. Host-only session cookie (no expires, localhost)
      {
        name: "local_sess",
        value: "v-sess",
        url: "http://localhost:3000/dev",
        path: "/dev",
        secure: false,
        httpOnly: false,
        sameSite: "Lax" as const,
      },
      // 3. __Host- cookie passed with domain/non-root path -> must be normalized to host-only url, secure=true, path='/'
      {
        name: "__Host-csrf",
        value: "v-host-csrf",
        domain: "app.example.test",
        path: "/sub",
        secure: false,
        httpOnly: true,
        sameSite: "Lax" as const,
        expires: futureSec,
      },
      // 4. __Secure- cookie -> must enforce secure=true
      {
        name: "__Secure-auth",
        value: "v-sec-auth",
        domain: ".app.example.test",
        path: "/",
        secure: false,
        httpOnly: true,
        sameSite: "None" as const,
        expires: futureSec,
      },
      // 5. SameSite=None without Secure -> must omit invalid SameSite so Chromium accepts the cookie cleanly
      {
        name: "legacy_none",
        value: "v-legacy",
        domain: ".legacy.example.test",
        path: "/",
        secure: false,
        httpOnly: false,
        sameSite: "None" as const,
        expires: futureSec,
      },
      // 6. CHIPS Partitioned cookie
      {
        name: "chips_embed",
        value: "v-chips",
        domain: "embed.example.test",
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "None" as const,
        expires: futureSec,
        partitionKey: { topLevelSite: "https://top.example.test", hasCrossSiteAncestor: true },
      },
      // 7. Boundary session cookie (`expires: 0` from WebKit epoch zero) -> must be preserved as session, NOT dropped as expired
      {
        name: "webkit_zero_sess",
        value: "v-zero-sess",
        domain: ".app.example.test",
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "Lax" as const,
        expires: 0,
      },
      // 8. Already-expired cookie (Unix timestamp in the past) -> must NOT be counted as applied
      {
        name: "expired_old",
        value: "v-expired",
        domain: ".app.example.test",
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "Lax" as const,
        expires: pastSec,
      },
    ];

    const res = await sess.setCookies(inputCookies as Parameters<typeof sess.setCookies>[0]);
    const jar = [...(backend.jarByContext.get("default")?.values() ?? [])];

    // Expired cookie must NOT be counted as applied; all 7 valid/normalized cookies must land in jar.
    assert.equal(
      res.applied,
      7,
      `expected 7 valid cookies applied and 1 expired cookie skipped, got applied=${res.applied}, rejected=${res.rejected}`,
    );

    const persistStrict = jar.find((c) => c.name === "persist_strict");
    assert.ok(persistStrict, "persist_strict cookie must be stored");
    assert.equal(persistStrict.domain, ".app.example.test");
    assert.equal(persistStrict.path, "/api/v1");
    assert.equal(persistStrict.secure, true);
    assert.equal(persistStrict.httpOnly, true);
    assert.equal(persistStrict.sameSite, "Strict");
    assert.equal(persistStrict.expires, futureSec);

    const localSess = jar.find((c) => c.name === "local_sess");
    assert.ok(localSess, "host-only session cookie must be stored");
    assert.equal(localSess.domain, undefined, "host-only cookie must omit domain");
    assert.equal(localSess.expires, undefined, "session cookie must omit expires");
    assert.equal(localSess.path, "/dev");
    assert.equal(localSess.secure, false);
    assert.equal(localSess.httpOnly, false);
    assert.equal(localSess.sameSite, "Lax");

    const webkitZero = jar.find((c) => c.name === "webkit_zero_sess");
    assert.ok(webkitZero, "expires: 0 session cookie must be preserved, not dropped as expired");

    const hostPrefix = jar.find((c) => c.name === "__Host-csrf");
    assert.ok(hostPrefix, "__Host-csrf cookie must be normalized and stored instead of rejected");
    assert.equal(hostPrefix.domain, undefined, "__Host- cookie must omit domain (host-only)");
    assert.equal(hostPrefix.path, "/", "__Host- cookie must normalize path to '/'");
    assert.equal(hostPrefix.secure, true, "__Host- cookie must enforce secure=true");

    const securePrefix = jar.find((c) => c.name === "__Secure-auth");
    assert.ok(securePrefix, "__Secure-auth cookie must enforce secure=true and succeed");
    assert.equal(securePrefix.secure, true);

    const legacyNone = jar.find((c) => c.name === "legacy_none");
    assert.ok(legacyNone, "SameSite=None without Secure must be sanitized instead of failing batch");
    assert.notEqual(legacyNone.sameSite, "None");

    const chips = jar.find((c) => c.name === "chips_embed");
    assert.deepEqual(chips?.partitionKey, {
      topLevelSite: "https://top.example.test",
      hasCrossSiteAncestor: true,
    });

    assert.equal(
      jar.find((c) => c.name === "expired_old"),
      undefined,
      "expired cookie must not be present in jar",
    );

    // Protocol contract must also expose `partitionKey` on `browser.act` cookie items.
    const protocolSrc = readRepoFile("packages/protocol/src/index.ts");
    const cookieParamIdx = protocolSrc.indexOf("cookies?: Array<{");
    const cookieParamBlock = protocolSrc.slice(cookieParamIdx, cookieParamIdx + 600);
    assert.match(
      cookieParamBlock,
      /\bpartitionKey\??\s*:/,
      "packages/protocol/src/index.ts browser.act cookies[] type must declare optional partitionKey",
    );
  });

  test("BUG-COOKIE-08: native macOS WKHTTPCookieStore, Chromium/Firefox SQLite reader, and CEF CookieManager preserve SameSite, CHIPS partitionKey, and host-only/__Host- rules", () => {
    const cookiesRustSrc = readRepoFile("apps/desktop/src-tauri/src/cookies/mod.rs");

    // 1. macOS WKHTTPCookieStore builder must map SameSite policy (not silently drop p.same_site).
    const nsBody = extractRustFnBody(cookiesRustSrc, "fn build_ns_http_cookie(");
    assert.match(
      nsBody,
      /SameSite|same_site/i,
      "cookies/mod.rs build_ns_http_cookie() must preserve SameSite attribute on macOS WKHTTPCookieStore",
    );

    // 2. Chromium SQLite reader must inspect CHIPS partition column (`top_frame_site_key`) so partitioned
    // cookies are preserved or cleanly tracked instead of colliding with unpartitioned top-level cookies.
    assert.match(
      cookiesRustSrc,
      /top_frame_site_key/,
      "cookies/mod.rs Chromium query must inspect top_frame_site_key for CHIPS partitioned cookies",
    );

    // 3. CEF CookieManager import must preserve host-only / __Host- semantics (empty cef_cookie.domain when host-only)
    // and flush/verify async CookieManager writes (not fire-and-forget None::<&mut SetCookieCallback> without flush_store).
    const cefEngineSrc = readRepoFile("plugins/pocket/ai-browser/cef/engine/src/engine.rs");
    const cefImportBody = extractRustFnBody(cefEngineSrc, "pub fn import_cookies(");
    assert.match(
      cefImportBody,
      /host_only|starts_with\('\.'\)|starts_with\("\."\)|__Host-/,
      "CEF engine.rs import_cookies() must distinguish host-only/__Host- cookies (empty cef_cookie.domain) from leading-dot domain cookies",
    );
    assert.match(
      cefImportBody,
      /flush_store|ImplSetCookieCallback|set_cookie\s*\([^;]*Some\([^;]*Some\([^;]*Some\(/,
      "CEF engine.rs import_cookies() must flush CookieManager (flush_store) or pass a real Some(...) SetCookieCallback",
    );
  });

  test("BUG-COOKIE-09: repeated full imports are idempotent (overwrite updated values/expiries without duplicates, return distinct domain count, and work on newly opened spaces)", async () => {
    const dir = makeTempDir("hp-cookie-idempotent-");
    const backend = new FakeChromiumCookieBackend();
    const pool = makeFakePoolWithBackend(backend);
    const engine = new AiBrowserEngine({
      profileRoot: join(dir, "profile"),
      pool: pool as unknown as NonNullable<ConstructorParameters<typeof AiBrowserEngine>[0]>["pool"],
    });

    const opened = await engine.act({
      op: "open",
      actor: "user",
      url: "https://a.example.test/",
    });
    assert.equal(opened.ok, true);

    // Pass 1: Full import of 120 cookies across 40 distinct domains (including localhost & IP host).
    const firstJar = Array.from({ length: 120 }, (_, i) => {
      const domIdx = i % 40;
      const isHostOnly = domIdx % 3 === 0;
      const host =
        domIdx === 0
          ? "localhost"
          : domIdx === 1
            ? "192.0.2.20"
            : `site-${domIdx}.example.test`;
      return {
        name: `k_${i}`,
        value: `v1-placeholder-${i}`,
        ...(isHostOnly
          ? { url: `https://${host}/` }
          : { domain: `.${host}` }),
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "Lax" as const,
        expires: FUTURE_EXPIRES,
      };
    });

    const r1 = (await engine.act({
      op: "import_cookies",
      actor: "user",
      spaceId: opened.spaceId,
      sourceLabel: "Google Chrome",
      cookies: firstJar,
    })) as { ok: boolean; applied?: number; rejected?: number; domains?: number };

    assert.equal(r1.ok, true);
    assert.equal(r1.applied, 120);
    assert.equal(r1.rejected, 0);
    assert.equal(
      r1.domains,
      40,
      `expected import_cookies to return distinct domain count 40 on Pass 1, got ${JSON.stringify(r1.domains)}`,
    );

    // Pass 2: Full re-import updating 40 values + expiries, keeping 80 unchanged, adding 30 new cookies on 10 new domains.
    const secondJar = [
      ...firstJar.map((c, idx) =>
        idx < 40
          ? { ...c, value: `v2-updated-${idx}`, expires: FUTURE_EXPIRES_V2 }
          : c,
      ),
      ...Array.from({ length: 30 }, (_, j) => ({
        name: `new_${j}`,
        value: `v2-new-${j}`,
        domain: `.fresh-${j % 10}.example.test`,
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "Strict" as const,
        expires: FUTURE_EXPIRES_V2,
      })),
    ];

    const r2 = (await engine.act({
      op: "import_cookies",
      actor: "user",
      spaceId: opened.spaceId,
      sourceLabel: "Google Chrome",
      cookies: secondJar,
    })) as { ok: boolean; applied?: number; rejected?: number; domains?: number };

    assert.equal(r2.ok, true);
    assert.equal(r2.applied, 150);
    assert.equal(r2.rejected, 0);
    assert.equal(
      r2.domains,
      50,
      `expected import_cookies to return distinct domain count 50 on Pass 2, got ${JSON.stringify(r2.domains)}`,
    );

    const stored = [...(backend.jarByContext.get("default")?.values() ?? [])];
    assert.equal(stored.length, 150, "repeated full import must overwrite in place with zero duplicate jar entries");
    for (let idx = 0; idx < 40; idx += 1) {
      const updated = stored.find((c) => c.name === `k_${idx}`);
      assert.equal(updated?.value, `v2-updated-${idx}`, `cookie k_${idx} must have updated v2 value`);
      assert.equal(updated?.expires, FUTURE_EXPIRES_V2, `cookie k_${idx} must have updated expiry`);
    }
  });

  test("BUG-COOKIE-10: security isolation enforces 403 for agent import_cookies and scrubs plaintext cookie values from all errors and responses", async () => {
    const dir = makeTempDir("hp-cookie-sec-");
    const bridgePath = join(dir, "hostd-browser.json");
    const cfgPath = join(dir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ plugins: { aiBrowser: true } }), "utf8");

    const CANARY = "cookie-secret-placeholder-canary-987654";
    const backend = new FakeChromiumCookieBackend({ forceErrorOnCanaryValue: CANARY });
    const pool = makeFakePoolWithBackend(backend);
    const engine = new AiBrowserEngine({
      profileRoot: join(dir, "profile"),
      pool: pool as unknown as NonNullable<ConstructorParameters<typeof AiBrowserEngine>[0]>["pool"],
    });

    // Open as agent so `engine.act({ op: "import_cookies", actor: "agent" })` tests the real `forbidden` check
    // rather than short-circuiting on user-takeover freeze.
    const opened = await engine.act({
      op: "open",
      actor: "agent",
      url: "https://vault.example.test/",
    });

    // Inject a session whose setCookies throws an error containing the raw cookie value (simulating a verbose CDP/driver error).
    const activeSess = engine.getActiveSession(opened.spaceId)!;
    const origSetCookies = activeSess.setCookies.bind(activeSess);
    activeSess.setCookies = async (cookies) => {
      if (cookies.some((c) => c.value.includes(CANARY))) {
        throw new Error(`CDP setCookies protocol failure for value=${CANARY}`);
      }
      return origSetCookies(cookies);
    };

    await stopResidentBrowserBridge().catch(() => {});
    const { port } = await startResidentBrowserBridge(engine, {
      bridgePath,
      configPath: cfgPath,
      enabledOverride: true,
    });
    const bridgeInfo = JSON.parse(readFileSync(bridgePath, "utf8")) as { token: string };

    const capturedLogs: string[] = [];
    const origErr = console.error;
    const origWarn = console.warn;
    const origLog = console.log;
    const capture = (...args: unknown[]) => {
      capturedLogs.push(args.map((a) => String(a)).join(" "));
    };
    console.error = capture;
    console.warn = capture;
    console.log = capture;

    try {
      // 1. Agent HTTP channel `/v1/browser/act` MUST strictly forbid `import_cookies` with 403.
      const agentResp = await postJsonLoopback(
        port,
        "/v1/browser/act",
        bridgeInfo.token,
        JSON.stringify({
          op: "import_cookies",
          actor: "user", // spoofed actor must still be blocked
          spaceId: opened.spaceId,
          cookies: [{ name: "sid", value: CANARY, domain: ".vault.example.test", path: "/", secure: true }],
        }),
      );
      assert.equal(agentResp.status, 403, "POST /v1/browser/act op=import_cookies must remain strictly 403 Forbidden");

      // Direct engine call as agent actor must also reject with forbidden.
      await assert.rejects(
        () =>
          engine.act({
            op: "import_cookies",
            actor: "agent",
            spaceId: opened.spaceId,
            cookies: [{ name: "sid", value: CANARY, domain: ".vault.example.test", path: "/", secure: true }],
          }),
        (err: unknown) => (err as { code?: string })?.code === "forbidden",
      );

      // 2. Trusted local import endpoint error response & logs MUST NEVER echo plaintext cookie values!
      const localResp = await postJsonLoopback(
        port,
        "/v1/browser/local-import-cookies",
        bridgeInfo.token,
        JSON.stringify({
          spaceId: opened.spaceId,
          sourceLabel: "Google Chrome",
          cookies: [{ name: "sid", value: CANARY, domain: ".vault.example.test", path: "/", secure: true }],
        }),
      );
      assert.equal(
        localResp.text.includes(CANARY),
        false,
        `local-import-cookies error response leaked plaintext cookie value canary: ${localResp.text}`,
      );
      assert.equal(
        capturedLogs.some((line) => line.includes(CANARY)),
        false,
        "local-import-cookies leaked plaintext cookie value canary into console logs",
      );
    } finally {
      console.error = origErr;
      console.warn = origWarn;
      console.log = origLog;
      await stopResidentBrowserBridge().catch(() => {});
    }
  });

  test("BUG-COOKIE-11: JSON cookie file import, WAL snapshot consistency retry, and Safari binarycookies import are supported without hard errors", async () => {
    // 1. Desktop bridge `importCookies({ file: true })` must invoke native JSON cookie file import instead of throwing unsupported.
    await withTauriMock(
      async (cmd) => {
        if (cmd === "cookie_import_file" || cmd === "cookie_import") {
          return { imported: 42, expired: 1, session: 0, appBound: 0, failed: 0, domains: 12 };
        }
        throw new Error(`Unexpected command: ${cmd}`);
      },
      async () => {
        let errCaught: unknown = null;
        let res: Awaited<ReturnType<typeof bridge.importCookies>> | undefined;
        try {
          res = await bridge.importCookies({ file: true });
        } catch (err) {
          errCaught = err;
        }
        assert.equal(
          errCaught,
          null,
          `importCookies({ file: true }) must support JSON cookie file import, but threw: ${String(errCaught)}`,
        );
        assert.equal(res?.imported, 42);
      },
    );

    // 2. Native Rust copy_db must retry/verify snapshot stability across live Chromium WAL checkpoints.
    const cookiesRustSrc = readRepoFile("apps/desktop/src-tauri/src/cookies/mod.rs");
    const copyBody = extractRustFnBody(cookiesRustSrc, "pub fn copy_db(");
    assert.match(
      copyBody,
      /modified|metadata|retry|attempt/i,
      "cookies/mod.rs copy_db() must verify before/after file metadata consistency and retry if the browser writes WAL mid-copy",
    );

    // 3. Safari Cookies.binarycookies parser must be implemented (not hardcoded importable: false).
    assert.match(
      cookiesRustSrc,
      /binarycookies|Cookies\.binarycookies/i,
      "cookies/mod.rs must support macOS Safari Cookies.binarycookies full import with graceful Full Disk Access error handling",
    );
  });

  test("BUG-COOKIE-12: multi-profile & Chromium-family source discovery supports all browser families, custom Local State profiles, and accurate macOS Keychain service names", async () => {
    // 1. Verify runtime listCookieSources() handles multi-profile & all browser families cleanly.
    await withTauriMock(
      async (cmd) => {
        if (cmd === "cookie_sources") {
          return [
            {
              id: "chrome",
              name: "Google Chrome",
              profiles: [
                { id: "Default", name: "Personal" },
                { id: "Profile 1", name: "Work" },
              ],
              importable: true,
            },
            {
              id: "firefox",
              name: "Firefox",
              profiles: [{ id: "abc.default-release", name: "default-release" }],
              importable: true,
            },
            {
              id: "helium",
              name: "Helium",
              profiles: [{ id: "Default", name: "Default" }],
              importable: true,
            },
          ];
        }
        throw new Error(`Unexpected command: ${cmd}`);
      },
      async () => {
        const list = await bridge.listCookieSources();
        assert.equal(list.length, 4);
        assert.deepEqual(
          list.map((s) => s.id),
          ["chrome:Default", "chrome:Profile 1", "firefox:abc.default-release", "helium:Default"],
        );
        assert.equal(list[0]?.label, "Google Chrome · Personal");
        assert.equal(list[1]?.label, "Google Chrome · Work");
      },
    );

    // 2. Desktop bridge `CookieBrowser` union type must include `firefox` and all Chromium-family browsers exposed by Rust.
    const bridgeSrc = readRepoFile("apps/desktop/src/lib/bridge.ts");
    const browserTypeMatch = bridgeSrc.match(/export type CookieBrowser\s*=([^;]+);/);
    assert.ok(browserTypeMatch, "expected CookieBrowser type definition in bridge.ts");
    const browserUnion = browserTypeMatch[1]!;
    for (const family of ["chrome", "edge", "brave", "arc", "chromium", "vivaldi", "firefox", "safari", "comet", "helium"]) {
      assert.ok(
        browserUnion.includes(`"${family}"`),
        `bridge.ts CookieBrowser union is missing browser family "${family}": ${browserUnion.trim()}`,
      );
    }

    // 3. Native Rust `cookies/mod.rs` must use accurate Helium Keychain service ("Helium Storage Key")
    // and discover custom named profile folders present in Local State `info_cache`.
    const cookiesRustSrc = readRepoFile("apps/desktop/src-tauri/src/cookies/mod.rs");
    assert.match(
      cookiesRustSrc,
      /keychain:\s*\(\s*"Helium Storage Key"\s*,\s*"Helium"\s*\)/,
      'cookies/mod.rs Helium macOS keychain entry must use "Helium Storage Key"',
    );
    const profilesBody = extractRustFnBody(cookiesRustSrc, "fn profiles(");
    assert.doesNotMatch(
      profilesBody,
      /let\s+is_profile\s*=\s*id\s*==\s*"Default"\s*\|\|\s*id\.starts_with\("Profile "\);/,
      "cookies/mod.rs profiles() must include Local State info_cache profile directories rather than hardcoding only Default / Profile *",
    );
  });
});
