import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyMobileRoute,
  createMobilePageTracker,
  normalizeMobilePagePath,
} from "../src/lib/pageTelemetry.ts";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface LoadHookResult {
  format: string;
  source: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
    load: (
      url: string,
      context: Record<string, unknown>,
      nextLoad: (u: string, ctx: Record<string, unknown>) => LoadHookResult,
    ) => LoadHookResult;
  }) => void;
}

function makeSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

test("classifyMobileRoute maps all Expo Router L1/L2/L3 routes deterministically and redacts dynamic IDs & secrets", () => {
  // Primary tabs
  assert.deepEqual(classifyMobileRoute("/"), { l1: "tabs", l2: "assistant", pagePath: "tabs/assistant" });
  assert.deepEqual(classifyMobileRoute(""), { l1: "tabs", l2: "assistant", pagePath: "tabs/assistant" });
  assert.deepEqual(classifyMobileRoute("/(tabs)"), { l1: "tabs", l2: "assistant", pagePath: "tabs/assistant" });
  assert.deepEqual(classifyMobileRoute("/(tabs)/index", ["(tabs)", "index"]), {
    l1: "tabs",
    l2: "assistant",
    pagePath: "tabs/assistant",
  });
  assert.deepEqual(classifyMobileRoute("/agents"), { l1: "tabs", l2: "agents", pagePath: "tabs/agents" });
  assert.deepEqual(classifyMobileRoute("/(tabs)/agents", ["(tabs)", "agents"]), {
    l1: "tabs",
    l2: "agents",
    pagePath: "tabs/agents",
  });
  assert.deepEqual(classifyMobileRoute("/devices"), { l1: "tabs", l2: "devices", pagePath: "tabs/devices" });
  assert.deepEqual(classifyMobileRoute("/settings"), { l1: "tabs", l2: "settings", pagePath: "tabs/settings" });

  // Agent detail & sub-views (dynamic key ALWAYS redacted)
  assert.deepEqual(classifyMobileRoute("/agent/[key]"), { l1: "agent", l2: "detail", pagePath: "agent/detail" });
  assert.deepEqual(classifyMobileRoute("/agent/macbook-pro%2Fhc%3A9f8e7d6c", ["agent", "[key]"]), {
    l1: "agent",
    l2: "detail",
    pagePath: "agent/detail",
  });
  assert.deepEqual(classifyMobileRoute("/agent/host-123/hc:secret999"), {
    l1: "agent",
    l2: "detail",
    pagePath: "agent/detail",
  });
  assert.deepEqual(classifyMobileRoute("/agent/host-123/files"), {
    l1: "agent",
    l2: "detail",
    l3: "files",
    pagePath: "agent/detail/files",
  });
  assert.deepEqual(classifyMobileRoute("/agent/host-123/terminal"), {
    l1: "agent",
    l2: "detail",
    l3: "terminal",
    pagePath: "agent/detail/terminal",
  });
  assert.deepEqual(classifyMobileRoute("/files"), {
    l1: "agent",
    l2: "detail",
    l3: "files",
    pagePath: "agent/detail/files",
  });
  assert.deepEqual(classifyMobileRoute("/files/Users/alice/private/.env"), {
    l1: "agent",
    l2: "detail",
    l3: "files",
    pagePath: "agent/detail/files",
  });

  // Settings & assistant-config routes
  assert.deepEqual(classifyMobileRoute("/settings/appearance"), {
    l1: "settings",
    l2: "appearance",
    pagePath: "settings/appearance",
  });
  assert.deepEqual(classifyMobileRoute("/display-settings"), {
    l1: "settings",
    l2: "display",
    pagePath: "settings/display",
  });
  assert.deepEqual(classifyMobileRoute("/voiceprint"), {
    l1: "settings",
    l2: "voiceprint",
    pagePath: "settings/voiceprint",
  });
  for (const sub of ["models", "plugins", "prompt", "prompts", "provider", "voice"]) {
    assert.deepEqual(classifyMobileRoute(`/assistant-config/${sub}`, ["assistant-config", sub]), {
      l1: "settings",
      l2: "assistant",
      l3: sub,
      pagePath: `settings/assistant/${sub}`,
    });
  }

  // Pairing & onboarding (never leaks pair codes or join tokens!)
  assert.deepEqual(classifyMobileRoute("/pair"), { l1: "pair", l2: "scan", pagePath: "pair/scan" });
  assert.deepEqual(classifyMobileRoute("/pair/MEOW-4821?token=hp_secret99999999"), {
    l1: "pair",
    l2: "scan",
    pagePath: "pair/scan",
  });
  assert.deepEqual(classifyMobileRoute("/scan"), { l1: "pair", l2: "scan", pagePath: "pair/scan" });
  assert.deepEqual(classifyMobileRoute("/pair-new"), { l1: "pair", l2: "invite", pagePath: "pair/invite" });
  assert.deepEqual(classifyMobileRoute("/join/secretJoinToken999?code=MEOW-4821"), {
    l1: "pair",
    l2: "join",
    pagePath: "pair/join",
  });
  assert.deepEqual(classifyMobileRoute("/connect"), {
    l1: "onboarding",
    l2: "connect",
    pagePath: "onboarding/connect",
  });
  assert.deepEqual(classifyMobileRoute("/assistant"), {
    l1: "assistant",
    l2: "chat",
    pagePath: "assistant/chat",
  });

  // Generic dynamic routes redact UUIDs, hex IDs, tokens, filenames, and template params into :id
  const devRoute = classifyMobileRoute("/devices/550e8400-e29b-41d4-a716-446655440000", ["devices", "[id]"]);
  assert.deepEqual(devRoute, { l1: "devices", l2: ":id", pagePath: "devices/:id" });

  const hexRoute = classifyMobileRoute("/settings/deadbeefcafebabe/sk-test-secretkey123456");
  assert.deepEqual(hexRoute, { l1: "settings", l2: ":id", l3: ":id", pagePath: "settings/:id/:id" });

  // Path normalization strips credentials & query params
  const norm = normalizeMobilePagePath(
    "agent",
    "detail",
    "modal:/Users/alice/secret https://u:p@pocket.example.com/p/XYZ999?token=hp_abc123456789",
  );
  assert.equal(norm.includes("alice"), false);
  assert.equal(norm.includes("hp_abc123456789"), false);
  assert.equal(norm.includes("XYZ999"), false);
  assert.equal(norm.split("/").length, 3);
});

test("createMobilePageTracker tracks page.enter/page.leave with dwellMs, L3 stack, and trackAction enrichment", () => {
  const events: Array<{ kind: string; msg: string; data?: Record<string, unknown> }> = [];
  let now = 20_000;
  const tracker = createMobilePageTracker((kind, msg, data) => {
    events.push({ kind, msg, data });
  }, () => now);

  assert.deepEqual(tracker.getCurrent(), { l1: "unknown", pagePath: "unknown" });

  // Initial route emits only page.enter
  tracker.onRoute("/(tabs)", ["(tabs)"]);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.kind, "ui.page");
  assert.equal(events[0]!.msg, "page.enter");
  assert.equal(events[0]!.data?.pagePath, "tabs/assistant");

  // Consecutive duplicate route deduplicates cleanly
  now += 500;
  tracker.onRoute("/", ["(tabs)", "index"]);
  assert.equal(events.length, 1);

  // Navigate to agent detail
  now += 1_000;
  tracker.onRoute("/agent/host-1%2Fhc%3A9a8b", ["agent", "[key]"]);
  assert.equal(events.length, 3);
  assert.equal(events[1]!.msg, "page.leave");
  assert.equal(events[1]!.data?.pagePath, "tabs/assistant");
  assert.equal(events[1]!.data?.dwellMs, 1_500);
  assert.equal(events[2]!.msg, "page.enter");
  assert.equal(events[2]!.data?.pagePath, "agent/detail");
  assert.equal(events[2]!.data?.prevPagePath, "tabs/assistant");

  // Push & pop L3 modal surface
  now += 250;
  tracker.pushL3("modal:file-viewer");
  assert.equal(tracker.getCurrent().pagePath, "agent/detail/modal:file-viewer");

  // trackAction enriches with current L1/L2/L3 + pagePath and shields pagePath from caller override
  tracker.trackAction("tap.download", { sizeBytes: 1024, pagePath: "evil" });
  const act = events[events.length - 1]!;
  assert.equal(act.kind, "ui.action");
  assert.equal(act.msg, "tap.download");
  assert.equal(act.data?.l1, "agent");
  assert.equal(act.data?.l2, "detail");
  assert.equal(act.data?.l3, "modal:file-viewer");
  assert.equal(act.data?.pagePath, "agent/detail/modal:file-viewer");
  assert.equal(act.data?.sizeBytes, 1024);

  now += 400;
  tracker.popL3("modal:file-viewer");
  assert.equal(tracker.getCurrent().pagePath, "agent/detail");
  const leaves = events.filter((e) => e.msg === "page.leave");
  const leaveModal = leaves[leaves.length - 1];
  assert.equal(leaveModal?.data?.pagePath, "agent/detail/modal:file-viewer");
  assert.equal(leaveModal?.data?.dwellMs, 400);

  // Bounded L3 stack stress: 2,000 pushes without popping never blows up
  for (let i = 0; i < 2_000; i += 1) {
    now += 1;
    tracker.pushL3(`sheet:s-${i}`);
  }
  assert.equal(tracker.getCurrent().l3, "sheet:s-1999");
  for (let i = 1999; i >= 1984; i -= 1) {
    tracker.popL3(`sheet:s-${i}`);
  }
  assert.equal(tracker.getCurrent().pagePath, "agent/detail");
});

test("mobile applog uses 15s cadence, 1000-entry ring buffer, and debounced urgent upload on warn/error", async () => {
  const fsSpec = "node:fs";
  const { readFileSync } = (await import(fsSpec)) as {
    readFileSync: (path: URL, enc: string) => string;
  };
  const applogSrc = readFileSync(new URL("../src/lib/applog.ts", import.meta.url), "utf8");
  assert.equal(/const\s+(?:DISPLAY_)?MAX\s*=\s*1_?000\b/.test(applogSrc), true);
  assert.equal(/const\s+EVERY_MS\s*=\s*15_000\b/.test(applogSrc), true);
  assert.equal(/level\s*===\s*"warn"\s*\|\|\s*level\s*===\s*"error"/.test(applogSrc), true);
  assert.equal(/scheduleUrgentUpload/.test(applogSrc), true);

  const layoutSrc = readFileSync(new URL("../src/app/_layout.tsx", import.meta.url), "utf8");
  assert.equal(/usePathname/.test(layoutSrc), true);
  assert.equal(/useSegments/.test(layoutSrc), true);
  assert.equal(/createMobilePageTracker/.test(layoutSrc), true);
  assert.equal(/onRoute\(/.test(layoutSrc), true);
});

test("mobile applog runtime: debounces burst warn/error into immediate upload and retains up to 1000 ring entries", async () => {
  const modSpec = "node:module";
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
  const { existsSync } = (await import(fsSpec)) as { existsSync: (p: string) => boolean };
  const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
  const g = globalThis as Record<string, unknown>;
  const asyncMap = new Map<string, string>();
  const secureMap = new Map<string, string>();
  g.__hpPTAsyncStorage = asyncMap;
  g.__hpPTSecureStore = secureMap;

  if (!g.__hpPTMobileShimsInstalled) {
    g.__hpPTMobileShimsInstalled = true;
    const virtualModules = new Map<string, string>([
      [
        "@react-native-async-storage/async-storage",
        `export default {
          async getItem(k) { const m = globalThis.__hpPTAsyncStorage; return m.has(k) ? m.get(k) : null; },
          async setItem(k, v) { globalThis.__hpPTAsyncStorage.set(k, String(v)); },
          async removeItem(k) { globalThis.__hpPTAsyncStorage.delete(k); },
        };`,
      ],
      [
        "expo-secure-store",
        `export async function getItemAsync(k) { const m = globalThis.__hpPTSecureStore; return m.has(k) ? m.get(k) : null; }
         export async function setItemAsync(k, v) { globalThis.__hpPTSecureStore.set(k, String(v)); }
         export async function deleteItemAsync(k) { globalThis.__hpPTSecureStore.delete(k); }`,
      ],
      [
        "react-native",
        `export const Platform = { OS: "ios", Version: "18.0", constants: {} };
         export const AppState = { currentState: "active", addEventListener() { return { remove() {} }; } };`,
      ],
    ]);
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (virtualModules.has(specifier)) return { url: `virtual-pt:${specifier}`, shortCircuit: true };
        if (specifier === "@herdr-pocket/protocol") return nextResolve(protoUrl, context);
        if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.[a-z0-9]+$/i.test(specifier) && context.parentURL) {
          const base = new URL(specifier, context.parentURL);
          for (const ext of [".ts", ".tsx"]) {
            const cand = new URL(base.href + ext);
            if (existsSync(fileURLToPath(cand))) return nextResolve(cand.href, context);
          }
        }
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (url.startsWith("virtual-pt:")) {
          return { format: "module", source: virtualModules.get(url.slice("virtual-pt:".length))!, shortCircuit: true };
        }
        return nextLoad(url, context);
      },
    });
  }

  const { applog, uploadAppLog } = (await import("../src/lib/applog.ts")) as typeof import("../src/lib/applog.ts");
  const { clearToken, saveToken } = (await import("../src/lib/auth.ts")) as typeof import("../src/lib/auth.ts");
  const { useSettings } = (await import("../src/lib/store.ts")) as typeof import("../src/lib/store.ts");

  const origFetch = globalThis.fetch;
  const batches: Array<Array<{ level: string; kind: string; msg: string }>> = [];
  let resolveRingDone!: () => void;
  const ringDrained = new Promise<void>((r) => {
    resolveRingDone = r;
  });
  let resolveUrgent!: () => void;
  const urgentUploaded = new Promise<void>((r) => {
    resolveUrgent = r;
  });

  try {
    useSettings.getState().set({ server: "https://pocket.example.com" });
    await saveToken("hp_test_token_telemetry_12345");
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        entries: Array<{ level: string; kind: string; msg: string }>;
      };
      batches.push(body.entries);
      if (body.entries.some((e) => e.msg === "ring-entry-1199")) resolveRingDone();
      if (body.entries.some((e) => e.msg === "urgent-err-4")) resolveUrgent();
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    // Drain any prior buffered lines first
    await uploadAppLog();
    batches.length = 0;

    // 1. Lossless upload drains all 1200 entries (display ring stays capped at 1000, drained in 200-entry batches)
    for (let i = 0; i < 1200; i += 1) {
      applog("info", "ui.page", `ring-entry-${i}`);
    }
    void uploadAppLog();
    await Promise.race([
      ringDrained,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("ring drain timed out")), 2_000)),
    ]);
    const drainedMsgs = batches.flat().map((e) => e.msg);
    assert.ok(drainedMsgs.length >= 1000, `expected >= 1000 drained entries, got ${drainedMsgs.length}`);
    assert.equal(drainedMsgs[drainedMsgs.length - 1], "ring-entry-1199");
    assert.ok(batches.length >= 5, "1000+ entries drain in 200-entry batches");

    // 2. Burst of 5 warn/error events triggers ONE debounced urgent upload automatically
    batches.length = 0;
    for (let i = 0; i < 5; i += 1) {
      applog(i === 4 ? "error" : "warn", "ui.page", `urgent-err-${i}`);
    }
    await Promise.race([
      urgentUploaded,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("urgent upload did not trigger within 2s")), 2_000)),
    ]);
    assert.equal(batches.length, 1, "burst warnings must coalesce into a single debounced POST");
    assert.equal(batches[0]!.length, 5);
  } finally {
    globalThis.fetch = origFetch;
    await clearToken();
  }
});

test("chaos fuzz: 2,000 random mobile route & action transitions maintain exact enter/leave invariants and zero secret leaks", () => {
  const events: Array<{ kind: string; msg: string; data?: Record<string, unknown> }> = [];
  let now = 5_000;
  const rng = makeSeededRng(0xcafe1234);
  const tracker = createMobilePageTracker((kind, msg, data) => {
    events.push({ kind, msg, data });
  }, () => now);

  const sampleRoutes: Array<[string, string[] | undefined]> = [
    ["/", ["(tabs)"]],
    ["/agents", ["(tabs)", "agents"]],
    ["/devices", ["(tabs)", "devices"]],
    ["/settings", ["(tabs)", "settings"]],
    ["/agent/host-alice%2Fhc%3A9f8e7d6c?token=hp_secret12345678", ["agent", "[key]"]],
    ["/agent/host-bob/files/Users/alice/secret.env", undefined],
    ["/files/Users/alice/id_rsa", undefined],
    ["/settings/appearance", ["settings", "appearance"]],
    ["/display-settings", ["display-settings"]],
    ["/assistant-config/models", ["assistant-config", "models"]],
    ["/assistant-config/voice", ["assistant-config", "voice"]],
    ["/pair/MEOW-4821?secret=topsecret", ["pair"]],
    ["/join/joinSecretToken12345", ["join"]],
    ["/connect", ["connect"]],
  ];
  const modals = ["modal:preview", "sheet:share", "popover:actions"];

  for (let i = 0; i < 2_000; i += 1) {
    now += Math.floor(rng() * 300);
    const r = rng();
    if (r < 0.5) {
      const [path, segs] = sampleRoutes[Math.floor(rng() * sampleRoutes.length)]!;
      tracker.onRoute(path, segs);
    } else if (r < 0.7) {
      tracker.pushL3(modals[Math.floor(rng() * modals.length)]!);
    } else if (r < 0.85) {
      tracker.popL3(modals[Math.floor(rng() * modals.length)]!);
    } else {
      tracker.trackAction("tap.control", { idx: i });
    }
  }

  const serialized = JSON.stringify(events);
  assert.equal(serialized.includes("hp_secret12345678"), false);
  assert.equal(serialized.includes("MEOW-4821"), false);
  assert.equal(serialized.includes("joinSecretToken12345"), false);
  assert.equal(serialized.includes("id_rsa"), false);
  assert.equal(serialized.includes("secret.env"), false);
  assert.equal(serialized.includes("host-alice"), false);

  let lastPath: string | null = null;
  for (const ev of events) {
    if (ev.kind === "ui.page" && ev.msg === "page.leave") {
      assert.equal(ev.data?.pagePath, lastPath);
      assert.ok(typeof ev.data?.dwellMs === "number" && ev.data.dwellMs >= 0);
    } else if (ev.kind === "ui.page" && ev.msg === "page.enter") {
      if (lastPath !== null) assert.equal(ev.data?.prevPagePath, lastPath);
      assert.equal(ev.data?.pagePath !== lastPath, true);
      lastPath = String(ev.data?.pagePath);
    } else if (ev.kind === "ui.action") {
      assert.equal(ev.data?.pagePath, lastPath ?? "unknown");
    }
  }
});
