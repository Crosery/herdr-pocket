import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Device } from "@herdr-pocket/protocol";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(THIS_DIR, "..");
const PROTO_URL = pathToFileURL(path.resolve(DESKTOP_ROOT, "../../packages/protocol/src/index.ts")).href;
const req = createRequire(path.resolve(DESKTOP_ROOT, "package.json"));
const ts = req("typescript") as typeof import("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") return nextResolve(PROTO_URL, context);
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.[a-z0-9]+$/i.test(specifier) && context.parentURL?.startsWith("file://")) {
      const base = new URL(specifier, context.parentURL);
      for (const ext of [".ts", ".tsx"]) {
        const candidate = new URL(base.href + ext);
        if (existsSync(fileURLToPath(candidate))) return nextResolve(candidate.href, context);
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file://") && url.endsWith(".tsx")) {
      const src = readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(src, {
        fileName: fileURLToPath(url),
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "export default '';" };
    return nextLoad(url, context);
  },
});

const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { partitionDevices } = await import("../src/lib/deviceRole.ts");
const { localHostIdStore } = await import("../src/lib/fonts.ts");
const { liveStore, settingsStore } = await import("../src/lib/store.ts");
const { DevicesView } = await import("../src/views/DevicesView.tsx");
const { MachinesPane } = await import("../src/views/settings/FramePanes.tsx");

function makeDevice(overrides: Partial<Device>): Device {
  return {
    id: "home",
    name: "Studio",
    kind: "host",
    platform: "macos",
    online: true,
    createdAt: 1_700_000_000_000,
    lastSeenAt: 1_700_000_000_000,
    ...overrides,
  };
}

function renderWithStores(
  el: React.ReactElement,
  state: {
    devices: Record<string, Device>;
    direct?: Record<string, string>;
    directMeta?: Record<string, { rttMs?: number | null }>;
    link?: "idle" | "connecting" | "online" | "offline" | "unauthorized";
    rttMs?: number | null;
    myId: string;
    localHostId: string;
  },
): string {
  const prevLive = liveStore.get();
  const prevSettings = settingsStore.get();
  const prevLocalHostId = localHostIdStore.get();
  try {
    settingsStore.set({ ...prevSettings, deviceId: state.myId, server: "https://pocket.example.com" });
    localHostIdStore.set(state.localHostId);
    liveStore.set({
      ...prevLive,
      link: state.link ?? "online",
      rttMs: state.rttMs ?? null,
      devices: state.devices,
      agents: {},
      direct: state.direct ?? {},
      directMeta: (state.directMeta ?? {}) as typeof prevLive.directMeta,
    });
    return renderToStaticMarkup(React.createElement(ToastProvider, null, el));
  } finally {
    liveStore.set(prevLive);
    settingsStore.set(prevSettings);
    localHostIdStore.set(prevLocalHostId);
  }
}

test("T-077 Desktop Availability 1: real MachinesPane & DevicesView render accurate online summary and offline indicator for viewer-only local computer, and recover when local host comes online", () => {
  const viewerOnlyDevices: Record<string, Device> = {
    viewer: makeDevice({ id: "viewer", name: "LocalMac", kind: "viewer", online: true }),
    local: makeDevice({ id: "local", name: "LocalMac", kind: "host", online: false }),
    home: makeDevice({ id: "home", name: "HomeMac", kind: "host", online: true }),
  };

  const partitioned = partitionDevices(viewerOnlyDevices, { myId: "viewer", localHostId: "local" });
  assert.equal(partitioned.desktop.length, 2);
  assert.equal(partitioned.desktopOnlineCount, 1, "Offline local host merged with online viewer must NOT inflate desktopOnlineCount to 2");

  // 1) Real <MachinesPane /> render in viewer-only state
  const machinesHtml = renderWithStores(
    React.createElement(MachinesPane, { onConnectRelay: () => {}, onPairPhone: () => {}, onAddComputer: () => {} }),
    { devices: viewerOnlyDevices, myId: "viewer", localHostId: "local" },
  );
  assert.match(machinesHtml, /电脑\s*(?:<!-- -->)?1(?:<!-- -->)?\/(?:<!-- -->)?2/, "MachinesPane summary must report 1/2 online computers");
  assert.match(machinesHtml, /aria-label="离线"/, "Offline local host indicator dot must render 离线, not 在线");
  assert.equal((machinesHtml.match(/远程桌面/g) ?? []).length, 1, "Only the genuinely online remote host may render 远程桌面 button");

  // 2) Real <DevicesView /> render in viewer-only state
  const devicesHtml = renderWithStores(
    React.createElement(DevicesView, { onShowHostAgents: () => {} }),
    { devices: viewerOnlyDevices, myId: "viewer", localHostId: "local" },
  );
  assert.match(devicesHtml, /桌面运行载体\s*(?:<!-- -->)?1(?:<!-- -->)?\/(?:<!-- -->)?2/);
  assert.equal((devicesHtml.match(/远程桌面/g) ?? []).length, 1, "DevicesView must not offer 远程桌面 on offline local host");

  // 3) Local host recovers online -> online summary becomes 2/2 and both hosts enable 远程桌面
  const recoveredDevices: Record<string, Device> = {
    ...viewerOnlyDevices,
    local: makeDevice({ id: "local", name: "LocalMac", kind: "host", online: true }),
  };
  const recoveredPartition = partitionDevices(recoveredDevices, { myId: "viewer", localHostId: "local" });
  assert.equal(recoveredPartition.desktopOnlineCount, 2);
  const recoveredMachinesHtml = renderWithStores(
    React.createElement(MachinesPane, { onConnectRelay: () => {}, onPairPhone: () => {}, onAddComputer: () => {} }),
    { devices: recoveredDevices, myId: "viewer", localHostId: "local" },
  );
  assert.match(recoveredMachinesHtml, /电脑\s*(?:<!-- -->)?2(?:<!-- -->)?\/(?:<!-- -->)?2/);
  assert.equal((recoveredMachinesHtml.match(/远程桌面/g) ?? []).length, 2, "Recovered local host must restore 远程桌面 entry");
});

test("T-077 Desktop Availability 2: real DevicesView keeps remote desktop & hardware controls available for a relay-offline host with a healthy direct link", () => {
  const directSurvivingDevices: Record<string, Device> = {
    viewer: makeDevice({ id: "viewer", name: "ViewerMac", kind: "viewer", online: true }),
    home: makeDevice({ id: "home", name: "HomeMac", kind: "host", online: false }),
  };

  const withDirectHtml = renderWithStores(
    React.createElement(DevicesView, { onShowHostAgents: () => {} }),
    { devices: directSurvivingDevices, direct: { home: "lan-p2p" }, myId: "viewer", localHostId: "" },
  );
  assert.match(withDirectHtml, /远程桌面/, "Direct-reachable host must expose 远程桌面 button even when relay flag is false");
  assert.match(withDirectHtml, /实时硬件状态/, "Direct-reachable host must expose 实时硬件状态 button");

  const withoutDirectHtml = renderWithStores(
    React.createElement(DevicesView, { onShowHostAgents: () => {} }),
    { devices: directSurvivingDevices, direct: {}, myId: "viewer", localHostId: "" },
  );
  assert.doesNotMatch(withoutDirectHtml, /远程桌面/, "Truly unreachable offline host must hide 远程桌面 button");
});

test("T-077 Desktop Availability 3: relay disconnect without direct link hides stale relay RTT, online badges, and dead remote controls while preserving direct-only hosts and recovering on reconnect", () => {
  const devices: Record<string, Device> = {
    viewer: makeDevice({ id: "viewer", name: "ViewerMac", kind: "viewer", online: true }),
    home: makeDevice({ id: "home", name: "HomeMac", kind: "host", online: true }),
    phone: makeDevice({ id: "phone", name: "Phone", kind: "viewer", platform: "android", online: true }),
  };

  // 1) Relay disconnected + stale rttMs=2 + zero direct links
  const disconnectedHtml = renderWithStores(
    React.createElement(DevicesView, { onShowHostAgents: () => {} }),
    { devices, direct: {}, link: "offline", rttMs: 2, myId: "viewer", localHostId: "" },
  );
  assert.match(disconnectedHtml, /与服务器连接已断开，状态未知/);
  assert.match(disconnectedHtml, /连接已断开 · 状态未知/);
  assert.doesNotMatch(disconnectedHtml, /中继\s*2\s*ms|2ms/, "Stale relay RTT must never appear when relay is disconnected");
  assert.doesNotMatch(disconnectedHtml, /远程桌面/, "Dead Remote Desktop action must stay hidden without an active route");
  assert.doesNotMatch(disconnectedHtml, />在线</, "Disconnected cards must not render false 在线 badge");

  // 2) Relay disconnected + active healthy direct link on HomeMac -> HomeMac stays reachable via direct!
  const directSurvivingHtml = renderWithStores(
    React.createElement(DevicesView, { onShowHostAgents: () => {} }),
    {
      devices,
      direct: { home: "192.168.1.20:7777" },
      directMeta: { home: { rttMs: 5 } },
      link: "offline",
      rttMs: 2,
      myId: "viewer",
      localHostId: "",
    },
  );
  assert.match(directSurvivingHtml, /1(?:<!-- -->)?\/(?:<!-- -->)?2\s*直连在线/);
  assert.match(directSurvivingHtml, /远程桌面/, "Direct-connected host must keep 远程桌面 available even while relay is down");
  assert.match(directSurvivingHtml, /5ms/, "Direct-connected host must show its direct RTT");
  assert.doesNotMatch(directSurvivingHtml, /中继\s*2\s*ms/, "Stale relay RTT must stay hidden when relay is down");

  // 3) Reconnected relay -> restores online summary, live relay RTT, and Remote Desktop button
  const reconnectedHtml = renderWithStores(
    React.createElement(DevicesView, { onShowHostAgents: () => {} }),
    { devices, direct: {}, link: "online", rttMs: 12, myId: "viewer", localHostId: "" },
  );
  assert.match(reconnectedHtml, /桌面运行载体\s*(?:<!-- -->)?2(?:<!-- -->)?\/(?:<!-- -->)?2/);
  assert.match(reconnectedHtml, /中继\s*(?:<!-- -->)?12\s*ms/);
  assert.match(reconnectedHtml, /远程桌面/);
});
