import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const RELAY_PATH = resolve(import.meta.dirname, "../src/lib/relay.ts");

function loadRelaySlice() {
  const src = readFileSync(RELAY_PATH, "utf8");
  const sf = ts.createSourceFile(RELAY_PATH, src, ts.ScriptTarget.Latest, true);
  const want = new Set([
    "RelayError", "normalizeServer", "pairDevice", "setLink", "startRelayLink", "stopRelayLink",
    "signOut", "applyAuthenticatedPairResponse", "completePairing", "cancelPendingLocalHostPairing",
    "pairWithLocalHost", "pairWithLocalHostWithin", "applyServerTutorialStatus", "pushTutorialStatusToServer", "setTutorialStatus",
  ]);
  const extracted: string[] = [];
  sf.forEachChild((node) => {
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name && want.has(node.name.text)) {
      extracted.push(node.getText(sf).replace(/^export /, ""));
    }
  });
  const combined = `let activeClient=null,currentToken=null,currentServer=null;\n${extracted.join("\n")}\nObject.assign(exports,{${[...want].join(",")}});`;
  const js = ts.transpileModule(combined, {
    fileName: "relay-slice.ts",
    compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS },
  }).outputText;

  let settings = { server: null as string | null, deviceId: null as string | null, lastServer: null as string | null, tutorialStatus: 0, hostFilter: null as string | null };
  let live = { link: "idle", lifecycle: null as unknown, tutorialServerSynced: false };
  const writes: Array<{ server: string; status: number }> = [];
  const pairCalls: string[] = [];
  let pendingLocalResolve: ((v: { server: string; code: string }) => void) | null = null;

  const settingsStore = {
    get: () => settings,
    set: (patch: Partial<typeof settings>) => { settings = { ...settings, ...patch }; },
  };
  const liveStore = {
    get: () => live,
    set: (patch: Partial<typeof live>) => { live = { ...live, ...patch }; },
  };
  const exports: Record<string, (...args: unknown[]) => unknown> = {};
  const isMockServer = (s?: string | null) => typeof s === "string" && s.startsWith("demo://");

  runInNewContext(js, {
    exports,
    URL,
    setTimeout,
    clearTimeout,
    isMockServer,
    mockApi: {
      pair: async () => ({ device: { id: "demo-1", name: "demo" }, token: "demo-tok", tutorialStatus: 0 }),
      connect: () => { liveStore.set({ link: "online" }); },
      getLifecycle: () => ({ demo: true }),
    },
    normalizeTutorialStatus: (n: number) => (n === 1 || n === 2 ? n : 0),
    mergeTutorialStatus: (a: number, b: number) => Math.max(a, b),
    logger: { info: () => {}, warn: () => {} },
    settingsStore,
    updateSettings: settingsStore.set,
    liveStore,
    defaultDeviceName: () => "test",
    detectPlatform: () => "desktop",
    createIdentityProof: async () => null,
    getLocalPairCode: () => new Promise<{ server: string; code: string }>((r) => { pendingLocalResolve = r; }),
    saveSession: async () => {},
    clearSession: async () => {},
    revokeDevice: async () => {},
    clearAssistantAttachmentBlobCache: () => {},
    registerWebLogUploader: () => {},
    resetLocalHostCoUpgradeDedup: () => {},
    resetUiStateSyncSession: () => {},
    clearSoundEventGateScope: () => {},
    normalizeSoundGateScope: () => "",
    applyServerLifecycleState: (s: unknown) => liveStore.set({ lifecycle: s }),
    SocketClient: class { close() {} retryNow() {} },
    restRequest: async (s: string, url: string, opts: { body?: string }) => {
      if (url === "/v1/tutorial") {
        writes.push({ server: s, status: JSON.parse(opts.body ?? "{}").status });
        return {};
      }
      pairCalls.push(s);
      return { device: { id: "real-1", name: "test" }, token: "real-tok", tutorialStatus: 0, lifecycle: { demo: false } };
    },
  });

  return {
    api: exports,
    getSettings: () => settings,
    writes,
    pairCalls,
    resolveLocal: (server: string, code: string) => pendingLocalResolve?.({ server, code }),
  };
}

describe("t079 relay demo isolation and late local-pair cancellation", () => {
  it("drops late getLocalPairCode resolution after timeout or manual pairing without overwriting active session", async () => {
    // 1. Timeout then enter demo -> late local pair must be ignored
    const x1 = loadRelaySlice();
    await assert.rejects(() => x1.api.pairWithLocalHostWithin(15) as Promise<void>, (e: unknown) => (e as { code?: string }).code === "timeout");
    await (x1.api.completePairing("demo://local", "DEMO-0000") as Promise<unknown>);
    assert.equal(x1.getSettings().server, "demo://local");
    x1.resolveLocal("https://backup.example.com", "TEST-0001");
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(x1.getSettings().server, "demo://local");
    assert.equal(x1.pairCalls.length, 0);

    // 2. Manual pair before local resolves -> late local pair must be ignored
    const x2 = loadRelaySlice();
    const pending = x2.api.pairWithLocalHostWithin(500) as Promise<void>;
    pending.catch(() => {});
    await (x2.api.completePairing("https://pocket.example.com", "TEST-0000") as Promise<unknown>);
    assert.equal(x2.getSettings().server, "https://pocket.example.com");
    x2.resolveLocal("https://backup.example.com", "TEST-0001");
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(x2.getSettings().server, "https://pocket.example.com");
    assert.equal(x2.pairCalls.length, 1);
  });

  it("resets demo tutorialStatus and scrubs demo://local from lastServer on signOut so real accounts stay unpolluted", async () => {
    const x = loadRelaySlice();
    await (x.api.completePairing("demo://local", "DEMO-0000") as Promise<unknown>);
    x.getSettings().lastServer = "demo://local";
    await (x.api.setTutorialStatus(2) as Promise<void>);
    assert.equal(x.getSettings().tutorialStatus, 2);

    await (x.api.signOut() as Promise<void>);
    assert.equal(x.getSettings().tutorialStatus, 0);
    assert.equal(x.getSettings().lastServer, null);

    await (x.api.completePairing("https://pocket.example.com", "TEST-0000") as Promise<unknown>);
    x.api.applyServerTutorialStatus(0);
    assert.equal(x.writes.length, 0);
    assert.equal(x.getSettings().tutorialStatus, 0);
  });
});
