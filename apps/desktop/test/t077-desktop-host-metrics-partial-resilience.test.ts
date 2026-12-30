import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { Device, HostMetrics } from "@herdr-pocket/protocol";
import {
  collectText,
  createDesktopInteractiveHost,
  createVirtualDesktopJsxRuntimeSource,
  createVirtualDesktopReactSource,
  createVirtualDesktopUiStubs,
  findNodes,
  installDesktopTsxHooks,
} from "./_t077InteractiveTsxHelper.mjs";

const INTERACTIVE_HOST_KEY = "__T077_HOST_METRICS_PANEL_REACT_HOST__";
const interactiveHost = createDesktopInteractiveHost();
(globalThis as Record<string, unknown>)[INTERACTIVE_HOST_KEY] = interactiveHost;

const mockRpcState: {
  nextPayload: unknown;
  calls: Array<{ hostId: string; method: string }>;
} = {
  nextPayload: { updatedAt: 1_797_220_000_000 },
  calls: [],
};
(globalThis as Record<string, unknown>).__T077_HOST_METRICS_RPC__ = mockRpcState;

installDesktopTsxHooks({
  namespace: "t077-host-metrics",
  resolveOverride(specifier: string, context: { parentURL?: string }) {
    if (specifier === "../lib/relay" && context.parentURL?.endsWith("/HostMetricsPanel.tsx")) {
      return { url: "virtual-t077-host-metrics:__metrics_relay__", shortCircuit: true };
    }
    if (specifier === "../lib/energyClock" && context.parentURL?.endsWith("/HostMetricsPanel.tsx")) {
      return { url: "virtual-t077-host-metrics:__energy_clock__", shortCircuit: true };
    }
    return null;
  },
  stubs: {
    react: createVirtualDesktopReactSource(INTERACTIVE_HOST_KEY),
    "react/jsx-runtime": createVirtualDesktopJsxRuntimeSource(),
    ...createVirtualDesktopUiStubs(),
    __metrics_relay__: `
      export async function rpcCall(hostId, method) {
        globalThis.__T077_HOST_METRICS_RPC__.calls.push({ hostId, method });
        return globalThis.__T077_HOST_METRICS_RPC__.nextPayload;
      }
    `,
    __energy_clock__: `
      export function isWindowEffectivelyHidden() { return false; }
    `,
    "lucide-react": `
      import { createElement } from "react";
      const mk = (name) => function Icon(props) { return createElement("svg", { "data-icon": name, ...props }); };
      export const AlertCircle = mk("AlertCircle");
      export const BatteryCharging = mk("BatteryCharging");
      export const Check = mk("Check");
      export const CheckCircle2 = mk("CheckCircle2");
      export const ChevronDown = mk("ChevronDown");
      export const Clock = mk("Clock");
      export const Cpu = mk("Cpu");
      export const HardDrive = mk("HardDrive");
      export const Info = mk("Info");
      export const MemoryStick = mk("MemoryStick");
      export const Monitor = mk("Monitor");
      export const PhoneOff = mk("PhoneOff");
      export const RefreshCw = mk("RefreshCw");
      export const Thermometer = mk("Thermometer");
      export const X = mk("X");
    `,
  },
});

const {
  computeMemoryUsagePct,
  computeSwapUsagePct,
  evaluateMetricSeverity,
  formatMetricsSummaryLine,
  hasAnyHostTelemetry,
  hasHostCpuTelemetry,
  hasHostMemoryTelemetry,
  sanitizeHostMetrics,
} = await import("../src/lib/hostMetricsFormat.ts");
const {
  HostMetricsDetailPanel,
  HostMetricsSummaryStrip,
  useHostMetricsPoller,
} = await import("../src/components/HostMetricsPanel.tsx");

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

function makeFullMetrics(): HostMetrics {
  return {
    sampledAt: 1_797_220_000_000,
    uptimeSec: 3 * 86_400 + 5 * 3_600,
    cpu: { cores: 12, model: "Apple M3 Pro", usagePct: 24, loadAvg: [1.8, 1.5, 1.2] },
    memory: {
      totalBytes: 36 * GIB,
      usedBytes: 18 * GIB,
      availableBytes: 18 * GIB,
      swapTotalBytes: 2 * GIB,
      swapUsedBytes: 256 * MIB,
    },
    disks: [
      { mount: "/", totalBytes: 1000 * GIB, usedBytes: 620 * GIB, availableBytes: 380 * GIB, usagePct: 62 },
    ],
    temperatures: [{ label: "CPU Package", celsius: 52.4 }],
    gpus: [
      {
        name: "Apple M3 Pro GPU",
        usagePct: 22,
        memoryUsedBytes: 4 * GIB,
        memoryTotalBytes: 24 * GIB,
        temperatureC: 48,
      },
    ],
    batteryPct: 84,
    thermalState: "nominal",
  };
}

describe("T-38 Desktop host.metrics partial-payload resilience & real component degradation", () => {
  test("real HostMetricsSummaryStrip & HostMetricsDetailPanel degrade gracefully on { updatedAt } minimal payload", () => {
    const partial = { updatedAt: 1_797_220_000_000 } as unknown as HostMetrics;
    const entry = { metrics: partial, loading: false, unsupported: false, error: null };

    interactiveHost.reset();
    const stripNodes = interactiveHost.render(HostMetricsSummaryStrip, { entry });
    assert.equal(stripNodes.length, 0, "empty partial payload omits summary strip without throwing");

    let refreshCount = 0;
    interactiveHost.reset();
    const detailNodes = interactiveHost.render(HostMetricsDetailPanel, {
      entry,
      onRefresh: () => {
        refreshCount += 1;
      },
    });
    const text = collectText(detailNodes);
    assert.match(text, /暂无硬件指标/);
    assert.doesNotMatch(text, /运行正常/);
    assert.match(text, /部分状态信息/);
    assert.match(text, /处理器/);
    assert.match(text, /内存/);
    assert.match(text, /—/);
    assert.match(text, /暂缺/);
    assert.doesNotMatch(text, /NaN|undefined|0 核/);

    const refreshBtn = findNodes(
      detailNodes,
      (n: { tag?: string; children?: unknown[] }) =>
        n.tag === "button" && collectText(n.children ?? []).includes("刷新"),
    )[0] as { props?: { onClick?: () => void } } | undefined;
    assert.ok(refreshBtn?.props?.onClick, "refresh button must stay interactive under partial metrics");
    refreshBtn.props.onClick();
    assert.equal(refreshCount, 1);
  });

  test("real HostMetricsSummaryStrip & HostMetricsDetailPanel handle missing cpu only and missing memory only", () => {
    const full = makeFullMetrics();

    // Missing cpu only
    const noCpu = {
      sampledAt: full.sampledAt,
      uptimeSec: full.uptimeSec,
      memory: full.memory,
      disks: full.disks,
      temperatures: full.temperatures,
      gpus: [],
    } as unknown as HostMetrics;

    interactiveHost.reset();
    const stripNoCpu = interactiveHost.render(HostMetricsSummaryStrip, {
      entry: { metrics: noCpu, loading: false, unsupported: false, error: null },
    });
    assert.equal(collectText(stripNoCpu), "内存 18.0/36 GB · 磁盘 62% · 52°C");

    interactiveHost.reset();
    const detailNoCpu = interactiveHost.render(HostMetricsDetailPanel, {
      entry: { metrics: noCpu, loading: false, unsupported: false, error: null },
      onRefresh: () => {},
    });
    const noCpuText = collectText(detailNoCpu);
    assert.match(noCpuText, /50%/);
    assert.match(noCpuText, /18\.0\/36 GB/);
    assert.match(noCpuText, /暂缺/);
    assert.doesNotMatch(noCpuText, /NaN|undefined|0 核/);

    // Missing memory only
    const noMem = {
      sampledAt: full.sampledAt,
      uptimeSec: full.uptimeSec,
      cpu: full.cpu,
      disks: full.disks,
      temperatures: [],
      gpus: [],
    } as unknown as HostMetrics;

    interactiveHost.reset();
    const stripNoMem = interactiveHost.render(HostMetricsSummaryStrip, {
      entry: { metrics: noMem, loading: false, unsupported: false, error: null },
    });
    assert.equal(collectText(stripNoMem), "CPU 24% · 磁盘 62%");

    interactiveHost.reset();
    const detailNoMem = interactiveHost.render(HostMetricsDetailPanel, {
      entry: { metrics: noMem, loading: false, unsupported: false, error: null },
      onRefresh: () => {},
    });
    const noMemText = collectText(detailNoMem);
    assert.match(noMemText, /24%/);
    assert.match(noMemText, /Apple M3 Pro · 12 核/);
    assert.match(noMemText, /暂缺/);
    assert.doesNotMatch(noMemText, /NaN|undefined/);
  });

  test("handles NaN/Infinity/corrupt arrays and preserves exact full-payload positive control", () => {
    const dirty = {
      sampledAt: Number.NaN,
      updatedAt: 1_797_220_000_000,
      uptimeSec: Number.NEGATIVE_INFINITY,
      cpu: { cores: -4, usagePct: Number.NaN, loadAvg: [Number.POSITIVE_INFINITY, 0, 0] },
      memory: { totalBytes: Number.NaN, usedBytes: Number.NaN, availableBytes: Number.NaN },
      disks: [null, { mount: "/", totalBytes: 100 * GIB, usedBytes: 50 * GIB, usagePct: Number.NaN }],
      temperatures: [{ label: "Bad", celsius: Number.NaN }],
      gpus: [null],
    } as unknown as HostMetrics;

    const sanitizedDirty = sanitizeHostMetrics(dirty);
    assert.ok(sanitizedDirty);
    assert.equal(hasHostCpuTelemetry(sanitizedDirty), false);
    assert.equal(hasHostMemoryTelemetry(sanitizedDirty), false);
    assert.equal(hasAnyHostTelemetry(sanitizedDirty), true);
    assert.equal(computeMemoryUsagePct(sanitizedDirty.memory), 0);
    assert.equal(computeSwapUsagePct(sanitizedDirty.memory), null);
    assert.equal(formatMetricsSummaryLine(dirty), "磁盘 50%");
    assert.equal(evaluateMetricSeverity(dirty), "normal");

    interactiveHost.reset();
    const dirtyDetail = interactiveHost.render(HostMetricsDetailPanel, {
      entry: { metrics: dirty, loading: false, unsupported: false, error: null },
      onRefresh: () => {},
    });
    assert.doesNotMatch(collectText(dirtyDetail), /NaN|Infinity|undefined/);

    // Positive control: full normal payload renders identically with all subsystems intact
    const full = makeFullMetrics();
    interactiveHost.reset();
    const fullStrip = interactiveHost.render(HostMetricsSummaryStrip, {
      entry: { metrics: full, loading: false, unsupported: false, error: null },
    });
    assert.equal(collectText(fullStrip), "CPU 24% · 内存 18.0/36 GB · 磁盘 62% · 52°C");

    interactiveHost.reset();
    const fullDetail = interactiveHost.render(HostMetricsDetailPanel, {
      entry: { metrics: full, loading: false, unsupported: false, error: null },
      onRefresh: () => {},
    });
    const fullText = collectText(fullDetail);
    assert.match(fullText, /运行正常/);
    assert.match(fullText, /运行 3d 5h/);
    assert.match(fullText, /24%/);
    assert.match(fullText, /Apple M3 Pro · 12 核/);
    assert.match(fullText, /50%/);
    assert.match(fullText, /18\.0\/36 GB/);
    assert.match(fullText, /52\.4°C/);
    assert.match(fullText, /Apple M3 Pro GPU/);
    assert.doesNotMatch(fullText, /暂缺|部分状态信息/);
  });

  test("useHostMetricsPoller sanitizes partial { updatedAt } RPC responses end-to-end without throwing", async () => {
    const host: Device = {
      id: "host-partial",
      name: "Partial Mac",
      kind: "host",
      online: true,
      version: "0.3.46",
      createdAt: 1_700_000_000_000,
      lastSeenAt: 1_700_000_000_000,
    };

    mockRpcState.calls.length = 0;
    mockRpcState.nextPayload = { updatedAt: 1_797_220_888_000 };
    interactiveHost.reset();

    let latestEntry: { metrics: HostMetrics | null; loading: boolean; unsupported: boolean; error: string | null } | undefined;
    function Harness() {
      const { byHost, refreshHost } = useHostMetricsPoller([host], { enabled: true });
      latestEntry = byHost[host.id];
      return HostMetricsDetailPanel({ entry: latestEntry, onRefresh: () => refreshHost(host.id) });
    }

    interactiveHost.render(Harness, {});
    interactiveHost.flushEffects();
    await new Promise((r) => setTimeout(r, 30));
    const rendered = interactiveHost.render(Harness, {});
    // Cleanup polling interval so node:test exits cleanly
    interactiveHost.reset();

    assert.ok(mockRpcState.calls.some((c) => c.hostId === "host-partial" && c.method === "host.metrics"));
    assert.ok(latestEntry?.metrics, "poller must store sanitized HostMetrics for partial object");
    assert.equal(latestEntry?.metrics?.sampledAt, 1_797_220_888_000);
    assert.equal(latestEntry?.error, null);
    assert.match(collectText(rendered), /暂无硬件指标/);
    assert.doesNotMatch(collectText(rendered), /运行正常/);
    assert.match(collectText(rendered), /部分状态信息/);
    assert.doesNotMatch(collectText(rendered), /NaN|undefined/);
  });

  test("partial high temperature keeps hot alert, cached metrics still display refresh/disconnect error, and poller recovers cleanly on reconnect", async () => {
    // 1) Partial high-temperature payload must still display "高负载告警" (never "暂无硬件指标" or "运行正常").
    const partialHot = {
      updatedAt: 1_797_220_000_000,
      temperatures: [{ label: "SoC", celsius: 86 }],
    } as unknown as HostMetrics;
    interactiveHost.reset();
    const hotNodes = interactiveHost.render(HostMetricsDetailPanel, {
      entry: { metrics: partialHot, loading: false, unsupported: false, error: null },
      onRefresh: () => {},
    });
    const hotText = collectText(hotNodes);
    assert.match(hotText, /高负载告警/);
    assert.match(hotText, /86\.0°C/);
    assert.doesNotMatch(hotText, /暂无硬件指标|运行正常/);

    // 2) Cached metrics + refresh error MUST still render the error banner above the cached tiles.
    const full = makeFullMetrics();
    interactiveHost.reset();
    const errWithCache = interactiveHost.render(HostMetricsDetailPanel, {
      entry: { metrics: full, loading: false, unsupported: false, error: "还没连上服务器" },
      onRefresh: () => {},
    });
    const errText = collectText(errWithCache);
    assert.match(errText, /刷新失败：还没连上服务器/);
    assert.match(errText, /上次缓存数据/);
    assert.match(errText, /24%/);

    // 3) Disconnected panel with cached metrics shows disconnect banner; without cache shows honest disconnect copy.
    interactiveHost.reset();
    const disconnectedCached = interactiveHost.render(HostMetricsDetailPanel, {
      entry: { metrics: full, loading: false, unsupported: false, error: null },
      disconnected: true,
      onRefresh: () => {},
    });
    assert.match(collectText(disconnectedCached), /与服务器连接已断开，以下为上次缓存数据/);

    interactiveHost.reset();
    const disconnectedEmpty = interactiveHost.render(HostMetricsDetailPanel, {
      entry: { metrics: null, loading: false, unsupported: false, error: null },
      disconnected: true,
      onRefresh: () => {},
    });
    assert.match(collectText(disconnectedEmpty), /与服务器连接已断开，暂时无法读取实时硬件状态/);

    // 4) Poller preserves cached metrics on relay disconnect, surfaces error on manual refresh, and recovers on reconnect.
    const host: Device = {
      id: "host-reconn",
      name: "Reconnect Mac",
      kind: "host",
      online: true,
      version: "0.3.46",
      createdAt: 1_700_000_000_000,
      lastSeenAt: 1_700_000_000_000,
    };
    mockRpcState.calls.length = 0;
    mockRpcState.nextPayload = full;
    interactiveHost.reset();

    let latestEntry: { metrics: HostMetrics | null; loading: boolean; unsupported: boolean; error: string | null } | undefined;
    let triggerRefresh: (() => void) | null = null;
    function Harness({ relayOnline }: { relayOnline: boolean }) {
      const { byHost, refreshHost } = useHostMetricsPoller([host], { enabled: true, relayOnline });
      latestEntry = byHost[host.id];
      triggerRefresh = () => refreshHost(host.id);
      return HostMetricsDetailPanel({
        entry: latestEntry,
        disconnected: !relayOnline,
        onRefresh: () => refreshHost(host.id),
      });
    }

    interactiveHost.render(Harness, { relayOnline: true });
    interactiveHost.flushEffects();
    await new Promise((r) => setTimeout(r, 30));
    interactiveHost.render(Harness, { relayOnline: true });
    assert.ok(latestEntry?.metrics, "initial poll populates cached metrics");
    const callsWhileOnline = mockRpcState.calls.length;

    // Relay drops -> cached metrics preserved, no extra RPC fired, manual refresh surfaces explicit error.
    interactiveHost.render(Harness, { relayOnline: false });
    interactiveHost.flushEffects();
    const duringDrop = interactiveHost.render(Harness, { relayOnline: false });
    assert.ok(latestEntry?.metrics, "cached metrics preserved on relay disconnect");
    assert.match(collectText(duringDrop), /与服务器连接已断开/);
    triggerRefresh?.();
    const afterManualRefresh = interactiveHost.render(Harness, { relayOnline: false });
    assert.equal(mockRpcState.calls.length, callsWhileOnline, "disconnected refresh must not hang waiting on dead relay");
    assert.match(collectText(afterManualRefresh), /与服务器连接已断开，暂时无法刷新/);

    // Relay reconnects -> stale error clears and fresh poll succeeds automatically.
    interactiveHost.render(Harness, { relayOnline: true });
    interactiveHost.flushEffects();
    await new Promise((r) => setTimeout(r, 30));
    const afterReconnect = interactiveHost.render(Harness, { relayOnline: true });
    interactiveHost.reset();
    assert.ok(mockRpcState.calls.length > callsWhileOnline, "reconnecting relay must resume polling");
    assert.equal(latestEntry?.error, null);
    assert.doesNotMatch(collectText(afterReconnect), /与服务器连接已断开|刷新失败/);
  });
});
