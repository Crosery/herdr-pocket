import assert from "node:assert/strict";
import test, { describe } from "node:test";

const nodeModule = "node:module";
const { registerHooks } = await import(nodeModule);

const protocolUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const hooks = registerHooks({
  resolve(id: string, ctx: { parentURL?: string }, next: (id: string, ctx: object) => { url: string }) {
    if (id === "@herdr-pocket/protocol") return next(protocolUrl, ctx);
    if (id.startsWith("./") && ctx.parentURL?.includes("/mobile/src/lib/") && !id.endsWith(".ts")) {
      return next(id + ".ts", ctx);
    }
    return next(id, ctx);
  },
});

const {
  computeMemoryUsagePct,
  computeSwapUsagePct,
  evaluateMetricSeverity,
  findPeakTemperature,
  formatMetricsSummaryLine,
  hasAnyHostTelemetry,
  hasHostCpuTelemetry,
  hasHostMemoryTelemetry,
  pickPrimaryDisk,
  sanitizeHostMetrics,
  severityLabel,
} = await import("../src/lib/hostMetricsFormat.ts");
const { resolveMobileDeviceAvailability } = await import("../src/lib/mobileDeviceAvailability.ts");
const {
  buildHostMetricsCachedNotice,
  buildHostMetricsHeroViewModel,
  buildHostMetricsNetworkTile,
  buildHostMetricsUnavailableMessage,
  formatHostMetricsSheetSub,
} = await import("../src/lib/hostMetricsSheetModel.ts");
hooks.deregister();

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

function makeFullMetrics() {
  return {
    sampledAt: 1_797_220_000_000,
    uptimeSec: 86_400 + 3 * 3_600,
    cpu: {
      cores: 12,
      model: "Apple M3 Pro",
      usagePct: 24,
      loadAvg: [1.8, 1.5, 1.2] as [number, number, number],
    },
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
    temperatures: [{ label: "CPU", celsius: 52 }],
    gpus: [{ name: "Apple M3 Pro GPU", usagePct: 20, temperatureC: 48 }],
    batteryPct: 84,
    thermalState: "nominal",
  };
}

describe("T-38 Mobile host.metrics partial-payload & malformed telemetry resilience", () => {
  test("minimal { updatedAt } fault-injection payload never throws and degrades cleanly", () => {
    const partial = { updatedAt: 1_797_220_123_456 };
    const sanitized = sanitizeHostMetrics(partial);
    assert.ok(sanitized, "plain object payload should normalize to a safe HostMetrics shell");
    assert.equal(sanitized.sampledAt, 1_797_220_123_456);
    assert.equal(sanitized.uptimeSec, 0);
    assert.equal(sanitized.cpu.cores, 0);
    assert.equal(sanitized.cpu.usagePct, undefined);
    assert.equal(sanitized.memory.totalBytes, 0);
    assert.deepEqual(sanitized.disks, []);
    assert.deepEqual(sanitized.temperatures, []);
    assert.deepEqual(sanitized.gpus, []);

    assert.equal(hasHostCpuTelemetry(sanitized), false);
    assert.equal(hasHostMemoryTelemetry(sanitized), false);
    assert.equal(hasAnyHostTelemetry(sanitized), false);

    // Both sanitized and raw unsanitized partial payloads must never throw or falsely claim "运行正常".
    assert.equal(formatMetricsSummaryLine(sanitized), "");
    assert.equal(evaluateMetricSeverity(sanitized), "unknown");
    assert.equal(severityLabel(evaluateMetricSeverity(sanitized)), "暂无硬件指标");
    assert.equal(formatMetricsSummaryLine(partial as never), "");
    assert.equal(evaluateMetricSeverity(partial as never), "unknown");

    // Uptime-only payload without any load/memory/disk/temp/gpu/thermal health reading also stays "unknown".
    assert.equal(evaluateMetricSeverity({ updatedAt: 1_797_220_123_456, uptimeSec: 3600 } as never), "unknown");

    // Partial high-temperature and partial high-CPU payloads MUST still preserve "hot" alerting!
    assert.equal(
      evaluateMetricSeverity({ updatedAt: 1_797_220_123_456, temperatures: [{ label: "CPU", celsius: 86 }] } as never),
      "hot",
    );
    assert.equal(
      evaluateMetricSeverity({ updatedAt: 1_797_220_123_456, cpu: { cores: 0, usagePct: 92 } } as never),
      "hot",
    );
    assert.equal(
      evaluateMetricSeverity({ updatedAt: 1_797_220_123_456, thermalState: "critical" } as never),
      "hot",
    );
  });

  test("missing cpu only keeps memory, disk, and temperature telemetry & severity intact", () => {
    const full = makeFullMetrics();
    const withoutCpu = {
      sampledAt: full.sampledAt,
      uptimeSec: full.uptimeSec,
      memory: full.memory,
      disks: full.disks,
      temperatures: full.temperatures,
      gpus: [],
    };
    const sanitized = sanitizeHostMetrics(withoutCpu);
    assert.ok(sanitized);
    assert.equal(hasHostCpuTelemetry(sanitized), false);
    assert.equal(hasHostMemoryTelemetry(sanitized), true);
    assert.equal(hasAnyHostTelemetry(sanitized), true);
    assert.equal(formatMetricsSummaryLine(withoutCpu as never), "内存 18.0/36 GB · 磁盘 62% · 52°C");
    assert.equal(evaluateMetricSeverity(withoutCpu as never), "normal");

    // Hot memory still triggers "hot" even when cpu is absent.
    const hotMemNoCpu = {
      ...withoutCpu,
      memory: { totalBytes: 100 * GIB, usedBytes: 92 * GIB, availableBytes: 8 * GIB },
    };
    assert.equal(evaluateMetricSeverity(hotMemNoCpu as never), "hot");
  });

  test("missing memory only keeps cpu and disk telemetry & severity intact", () => {
    const full = makeFullMetrics();
    const withoutMemory = {
      sampledAt: full.sampledAt,
      uptimeSec: full.uptimeSec,
      cpu: full.cpu,
      disks: full.disks,
      temperatures: [],
      gpus: [],
    };
    const sanitized = sanitizeHostMetrics(withoutMemory);
    assert.ok(sanitized);
    assert.equal(hasHostCpuTelemetry(sanitized), true);
    assert.equal(hasHostMemoryTelemetry(sanitized), false);
    assert.equal(computeMemoryUsagePct(undefined), 0);
    assert.equal(computeSwapUsagePct(undefined), null);
    assert.equal(formatMetricsSummaryLine(withoutMemory as never), "CPU 24% · 磁盘 62%");
    assert.equal(evaluateMetricSeverity(withoutMemory as never), "normal");

    const hotCpuNoMem = {
      ...withoutMemory,
      cpu: { cores: 8, usagePct: 91 },
    };
    assert.equal(evaluateMetricSeverity(hotCpuNoMem as never), "hot");
  });

  test("handles NaN, Infinity, null, empty arrays, and malformed nested entries without throwing", () => {
    assert.equal(sanitizeHostMetrics(null), null);
    assert.equal(sanitizeHostMetrics(undefined), null);
    assert.equal(sanitizeHostMetrics("bad"), null);
    assert.equal(sanitizeHostMetrics([1, 2, 3]), null);
    assert.equal(formatMetricsSummaryLine(null), "");
    assert.equal(evaluateMetricSeverity(undefined), "unknown");
    assert.equal(pickPrimaryDisk(null), null);
    assert.equal(findPeakTemperature(null, null), null);

    const dirty = {
      sampledAt: Number.NaN,
      updatedAt: 1_797_220_555_000,
      uptimeSec: -100,
      cpu: {
        cores: Number.NaN,
        model: "   ",
        usagePct: Number.POSITIVE_INFINITY,
        loadAvg: [Number.NaN, 1, 2],
      },
      memory: {
        totalBytes: Number.NaN,
        usedBytes: Number.NEGATIVE_INFINITY,
        availableBytes: null,
        swapTotalBytes: Number.NaN,
      },
      disks: [
        null,
        { mount: "" },
        { mount: "/", totalBytes: 200 * GIB, usedBytes: 80 * GIB, availableBytes: Number.NaN, usagePct: Number.NaN },
      ],
      temperatures: [null, { label: "Broken", celsius: Number.NaN }, { label: "SoC", celsius: 61.2 }],
      gpus: [null, { name: "", usagePct: 50 }, { name: "Demo GPU", usagePct: Number.NaN, temperatureC: Number.POSITIVE_INFINITY }],
      batteryPct: Number.NaN,
      thermalState: "   ",
    };

    const sanitized = sanitizeHostMetrics(dirty);
    assert.ok(sanitized);
    assert.equal(sanitized.sampledAt, 1_797_220_555_000);
    assert.equal(sanitized.uptimeSec, 0);
    assert.equal(sanitized.cpu.usagePct, undefined);
    assert.equal(sanitized.cpu.loadAvg, undefined);
    assert.equal(sanitized.memory.totalBytes, 0);
    assert.equal(sanitized.disks.length, 1);
    assert.equal(sanitized.disks[0]!.usagePct, 40);
    assert.deepEqual(sanitized.temperatures, [{ label: "SoC", celsius: 61.2 }]);
    assert.deepEqual(sanitized.gpus, [{ name: "Demo GPU" }]);
    assert.equal(sanitized.batteryPct, undefined);
    assert.equal(sanitized.thermalState, undefined);

    const line = formatMetricsSummaryLine(dirty as never);
    assert.equal(line, "磁盘 40% · 61°C");
    assert.doesNotMatch(line, /NaN|Infinity|undefined/);
    assert.equal(evaluateMetricSeverity(dirty as never), "normal");
  });

  test("positive control: full valid payload preserves exact formatting and severity", () => {
    const full = makeFullMetrics();
    const sanitized = sanitizeHostMetrics(full);
    assert.ok(sanitized);
    assert.equal(hasHostCpuTelemetry(sanitized), true);
    assert.equal(hasHostMemoryTelemetry(sanitized), true);
    assert.equal(hasAnyHostTelemetry(sanitized), true);
    assert.equal(formatMetricsSummaryLine(sanitized), "CPU 24% · 内存 18.0/36 GB · 磁盘 62% · 52°C");
    assert.equal(evaluateMetricSeverity(sanitized), "normal");
    assert.equal(computeMemoryUsagePct(sanitized.memory), 50);
    assert.equal(computeSwapUsagePct(sanitized.memory), 12.5);
  });

  test("HostMetricsSheet view-model: relay disconnect clears stale RTT, surfaces cached refresh errors, preserves direct links, and recovers on reconnect", () => {
    const host = { id: "host-1", name: "雾凇试验台", kind: "host" as const, platform: "darwin", online: true };

    // 1) Relay disconnected without direct link: never show "在线", never show stale "2ms", always show error/stale notice.
    const disconnectedAvail = resolveMobileDeviceAvailability(host, { link: "offline", hasDirect: false });
    assert.equal(disconnectedAvail.canInteractHost, false);
    const disconnectedSub = formatHostMetricsSheetSub(host, disconnectedAvail);
    assert.equal(disconnectedSub, "雾凇试验台 · macOS · 连接已断开，状态未知");
    assert.doesNotMatch(disconnectedSub ?? "", /在线|离线/);

    const disconnectedNet = buildHostMetricsNetworkTile({
      availability: disconnectedAvail,
      transportIsDirect: false,
      transportRttMs: null,
      relayRttMs: 2,
      sampleClock: "02:02:20",
    });
    assert.equal(disconnectedNet.value, "—");
    assert.equal(disconnectedNet.sub, "中继已断开 · 上次采样 02:02:20");
    assert.doesNotMatch(`${disconnectedNet.value} ${disconnectedNet.sub}`, /2ms/);

    const disconnectedNotice = buildHostMetricsCachedNotice({
      availability: disconnectedAvail,
      error: "还没连上服务器",
    });
    assert.ok(disconnectedNotice);
    assert.equal(disconnectedNotice.tone, "error");
    assert.match(disconnectedNotice.text, /连接已断开/);
    assert.match(disconnectedNotice.text, /还没连上服务器/);

    const emptyDisconnectedMsg = buildHostMetricsUnavailableMessage(host.name, disconnectedAvail);
    assert.match(emptyDisconnectedMsg, /连接已断开/);
    assert.doesNotMatch(emptyDisconnectedMsg, /当前离线/);

    // 2) Connected relay + cached metrics + transient refresh error: error is surfaced instead of swallowed.
    const onlineAvail = resolveMobileDeviceAvailability(host, { link: "online", hasDirect: false });
    const refreshErrNotice = buildHostMetricsCachedNotice({
      availability: onlineAvail,
      error: "请求超时",
    });
    assert.ok(refreshErrNotice);
    assert.equal(refreshErrNotice.showRetry, true);
    assert.match(refreshErrNotice.text, /刷新失败：请求超时/);

    // 3) Relay disconnected + active healthy direct link: stays reachable, shows direct RTT, no disconnect banner.
    const directAvail = resolveMobileDeviceAvailability(host, { link: "offline", hasDirect: true });
    assert.equal(directAvail.canInteractHost, true);
    assert.equal(formatHostMetricsSheetSub(host, directAvail), "雾凇试验台 · macOS · 直连在线");
    const directNet = buildHostMetricsNetworkTile({
      availability: directAvail,
      transportIsDirect: true,
      transportRttMs: 5,
      relayRttMs: null,
      sampleClock: "02:03:00",
    });
    assert.equal(directNet.value, "5ms");
    assert.match(directNet.sub, /直连（中继已断开）/);
    assert.equal(buildHostMetricsCachedNotice({ availability: directAvail, error: null }), null);

    // 4) Reconnected relay: recovers clean online state and live relay RTT, and partial { updatedAt } hero stays "unknown".
    const recoveredNet = buildHostMetricsNetworkTile({
      availability: onlineAvail,
      transportIsDirect: false,
      transportRttMs: null,
      relayRttMs: 14,
      sampleClock: "02:04:00",
    });
    assert.equal(recoveredNet.value, "14ms");
    assert.equal(recoveredNet.sub, "中继 · 采样 02:04:00");
    assert.equal(buildHostMetricsCachedNotice({ availability: onlineAvail, error: null }), null);

    const partialHero = buildHostMetricsHeroViewModel(sanitizeHostMetrics({ updatedAt: 1_797_220_000_000 })!);
    assert.equal(partialHero.overall, "unknown");
    assert.equal(severityLabel(partialHero.overall), "暂无硬件指标");
  });
});
