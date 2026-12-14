import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import type { HostMetrics } from "@herdr-pocket/protocol";
import {
  DIRECT_REMOTE_DESKTOP_WINDOW_ID,
  HOST_METRIC_THRESHOLDS,
  HOST_METRICS_POLL_INTERVAL_MS,
  HostMetricsRequestFence,
  LEGACY_HOST_METRICS_NOTICE,
  buildDirectRemoteDesktopOpenParams,
  computeMemoryUsagePct,
  computeSwapUsagePct,
  evaluateMetricSeverity,
  formatBytesCompact,
  formatBytesPairCompact,
  formatMetricsSummaryLine,
  formatUptimeCompact,
  isUnsupportedMetricsError,
  shouldPollHostMetrics,
} from "../src/lib/hostMetricsFormat.ts";
import { mockApi } from "../src/lib/mock.ts";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

function makeMetrics(overrides: Partial<HostMetrics> = {}): HostMetrics {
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
    ...overrides,
  };
}

describe("Issue #57: Desktop hostMetricsFormat pure helpers", () => {
  test("formatBytesCompact & formatBytesPairCompact handle normal, zero, and extreme values", () => {
    assert.equal(formatBytesCompact(0), "0 B");
    assert.equal(formatBytesCompact(-10), "0 B");
    assert.equal(formatBytesCompact(Number.NaN), "0 B");
    assert.equal(formatBytesCompact(512 * MIB), "512 MB");
    assert.equal(formatBytesCompact(18 * GIB), "18 GB");
    assert.equal(formatBytesCompact(1.5 * 1024 ** 4), "1.5 TB");
    assert.equal(formatBytesPairCompact(18 * GIB, 36 * GIB), "18.0/36 GB");
    assert.equal(formatBytesPairCompact(256 * MIB, 2 * GIB), "0.3/2 GB");
  });

  test("formatUptimeCompact formats seconds, minutes, hours, and days concisely", () => {
    assert.equal(formatUptimeCompact(0), "<1m");
    assert.equal(formatUptimeCompact(-5), "<1m");
    assert.equal(formatUptimeCompact(45), "45s");
    assert.equal(formatUptimeCompact(18 * 60 + 20), "18m");
    assert.equal(formatUptimeCompact(3 * 3_600 + 12 * 60), "3h 12m");
    assert.equal(formatUptimeCompact(4 * 86_400 + 6 * 3_600), "4d 6h");
    assert.equal(formatUptimeCompact(2 * 86_400), "2d");
  });

  test("formatMetricsSummaryLine formats concise telemetry line with graceful fallbacks", () => {
    const line = formatMetricsSummaryLine(makeMetrics());
    assert.equal(line, "CPU 24% · 内存 18.0/36 GB · 磁盘 62% · 52°C");

    const loadOnly = formatMetricsSummaryLine(
      makeMetrics({
        cpu: { cores: 8, loadAvg: [2.35, 1.9, 1.4] },
        disks: [],
        temperatures: [],
        gpus: [],
      }),
    );
    assert.equal(loadOnly, "负载 2.35 · 内存 18.0/36 GB");
  });

  test("evaluateMetricSeverity classifies normal, warn, and hot across all subsystems", () => {
    assert.equal(evaluateMetricSeverity(makeMetrics()), "normal");
    assert.equal(computeMemoryUsagePct(makeMetrics().memory), 50);
    assert.equal(computeSwapUsagePct(makeMetrics().memory), 12.5);

    // Warn band
    assert.equal(
      evaluateMetricSeverity(makeMetrics({ cpu: { cores: 8, usagePct: HOST_METRIC_THRESHOLDS.cpuWarnPct } })),
      "warn",
    );
    assert.equal(
      evaluateMetricSeverity(
        makeMetrics({
          memory: { totalBytes: 100 * GIB, usedBytes: 82 * GIB, availableBytes: 18 * GIB },
        }),
      ),
      "warn",
    );
    assert.equal(
      evaluateMetricSeverity(
        makeMetrics({
          disks: [{ mount: "/", totalBytes: 100 * GIB, usedBytes: 84 * GIB, availableBytes: 16 * GIB, usagePct: 84 }],
        }),
      ),
      "warn",
    );
    assert.equal(
      evaluateMetricSeverity(makeMetrics({ temperatures: [{ label: "CPU", celsius: 75 }] })),
      "warn",
    );
    assert.equal(evaluateMetricSeverity(makeMetrics({ thermalState: "serious" })), "warn");

    // Hot band
    assert.equal(evaluateMetricSeverity(makeMetrics({ cpu: { cores: 8, usagePct: 85 } })), "hot");
    assert.equal(
      evaluateMetricSeverity(
        makeMetrics({
          memory: { totalBytes: 100 * GIB, usedBytes: 88 * GIB, availableBytes: 12 * GIB },
        }),
      ),
      "hot",
    );
    assert.equal(
      evaluateMetricSeverity(
        makeMetrics({
          disks: [{ mount: "/", totalBytes: 100 * GIB, usedBytes: 90 * GIB, availableBytes: 10 * GIB, usagePct: 90 }],
        }),
      ),
      "hot",
    );
    assert.equal(
      evaluateMetricSeverity(makeMetrics({ temperatures: [{ label: "CPU", celsius: 80 }] })),
      "hot",
    );
    assert.equal(evaluateMetricSeverity(makeMetrics({ thermalState: "critical" })), "hot");
  });

  test("isUnsupportedMetricsError detects legacy hostd while ignoring transient network errors", () => {
    assert.equal(isUnsupportedMetricsError({ code: "unsupported", message: "unsupported" }), true);
    assert.equal(isUnsupportedMetricsError({ code: "not_found", message: "unknown method host.metrics" }), true);
    assert.equal(isUnsupportedMetricsError(new Error("unknown method host.metrics")), true);
    assert.equal(isUnsupportedMetricsError(new Error("RPC method not found")), true);
    assert.equal(isUnsupportedMetricsError("unsupported rpc"), true);

    assert.equal(isUnsupportedMetricsError({ code: "offline", message: "device not found" }), false);
    assert.equal(isUnsupportedMetricsError({ code: "timeout", message: "request timed out" }), false);
    assert.equal(isUnsupportedMetricsError({ code: "unauthorized", message: "invalid token" }), false);
    assert.equal(isUnsupportedMetricsError(null), false);
  });

  test("shouldPollHostMetrics enforces zero idle polling overhead", () => {
    assert.equal(HOST_METRICS_POLL_INTERVAL_MS, 2_500);
    assert.equal(
      shouldPollHostMetrics({ visible: true, hostOnline: true, unsupported: false }),
      true,
    );
    assert.equal(
      shouldPollHostMetrics({ visible: false, hostOnline: true, unsupported: false }),
      false,
    );
    assert.equal(
      shouldPollHostMetrics({ visible: true, hostOnline: false, unsupported: false }),
      false,
    );
    assert.equal(
      shouldPollHostMetrics({ visible: true, hostOnline: true, unsupported: true }),
      false,
    );
    assert.equal(
      shouldPollHostMetrics({ visible: true, hostOnline: true, unsupported: false, paused: true }),
      false,
    );
  });
});

describe("Issues #56 & #57: Desktop mocks & direct Remote Desktop contract", () => {
  test("mockApi handles host.metrics with realistic fluctuating telemetry per host", async () => {
    const mac1 = (await mockApi.call("dev-mac", "host.metrics", {})) as HostMetrics;
    const mac2 = (await mockApi.call("dev-mac", "host.metrics", {})) as HostMetrics;
    const linux = (await mockApi.call("dev-linux", "host.metrics", {})) as HostMetrics;

    assert.equal(mac1.cpu.cores, 12);
    assert.equal(mac1.cpu.model, "Apple M3 Pro");
    assert.ok(mac1.memory.totalBytes > 0 && mac1.memory.usedBytes > 0);
    assert.ok(mac1.disks.length >= 1);
    assert.ok(mac1.temperatures.length >= 1);
    assert.ok(mac1.gpus.length >= 1);
    assert.equal(typeof mac1.batteryPct, "number");
    assert.notEqual(mac1.cpu.usagePct, mac2.cpu.usagePct, "subsequent refresh fluctuates realistically");

    assert.equal(linux.cpu.cores, 16);
    assert.match(linux.gpus[0]?.name ?? "", /RTX/i);
    assert.equal(linux.batteryPct, undefined);
  });

  test("direct Remote Desktop opens host screen:0 without requiring any active Agent", async () => {
    const params = buildDirectRemoteDesktopOpenParams({ id: "dev-mac", name: "workstation" });
    assert.deepEqual(params, {
      kind: "window",
      windowId: DIRECT_REMOTE_DESKTOP_WINDOW_ID,
      title: "workstation · 主屏幕",
    });
    assert.equal("agent" in params, false);

    const opened = await mockApi.call("dev-mac", "portal.open", params);
    assert.equal(opened.item.hostId, "dev-mac");
    assert.equal(opened.item.kind, "window");
    assert.equal(opened.item.windowId, "screen:0");
    assert.equal(opened.item.agentKey, undefined);
    assert.equal(opened.item.canInteract, true);
  });
});

describe("Issues #56 & #57: Desktop UI & CSS guardrails", () => {
  test("new & updated desktop UI/CSS files satisfy ui-component-rules.md and wiring contracts", () => {
    const devicesSrc = readFileSync(new URL("../src/views/DevicesView.tsx", import.meta.url), "utf8");
    const panelSrc = readFileSync(new URL("../src/components/HostMetricsPanel.tsx", import.meta.url), "utf8");
    const framePanesSrc = readFileSync(new URL("../src/views/settings/FramePanes.tsx", import.meta.url), "utf8");
    const cssSrc = readFileSync(new URL("../src/styles/host-metrics.css", import.meta.url), "utf8");

    for (const [name, src] of [
      ["DevicesView.tsx", devicesSrc],
      ["HostMetricsPanel.tsx", panelSrc],
      ["FramePanes.tsx", framePanesSrc],
      ["host-metrics.css", cssSrc],
    ] as const) {
      assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(src), false, `${name} must contain zero emojis`);
      assert.equal(/<(?:select|option)\b/.test(src), false, `${name} must not use native <select>/<option>`);
      assert.equal(
        /<input\b[^>]*\btype\s*=\s*["'](?:checkbox|radio|range|color|date)["']/.test(src),
        false,
        `${name} must not use native checkbox/radio/range/color/date`,
      );
      assert.equal(/\bwindow\.(?:confirm|alert|prompt)\s*\(/.test(src), false, `${name} must not use window.confirm`);
    }

    // Dedicated CSS rules: zero :has(), zero hardcoded #fff/#000
    assert.doesNotMatch(cssSrc, /:has\(/, "host-metrics.css must not use :has()");
    assert.doesNotMatch(cssSrc, /#(?:fff|ffffff|000|000000)\b/i, "host-metrics.css must not hardcode #fff/#000");

    // DevicesView wiring verification
    assert.match(devicesSrc, /useHostMetricsPoller/);
    assert.match(devicesSrc, /HostMetricsSummaryStrip/);
    assert.match(devicesSrc, /HostMetricsDetailPanel/);
    assert.match(devicesSrc, /实时硬件状态/);
    assert.match(devicesSrc, /远程桌面/);
    assert.match(devicesSrc, /openPortalSurface/);
    assert.match(devicesSrc, /PortalViewerModal/);

    // Visibility-aware polling & legacy fallback notice
    assert.match(panelSrc, /visibilitychange/);
    assert.match(panelSrc, /HostMetricsRequestFence/);
    assert.match(panelSrc, /fenceRef\.current\.isCurrent\(token,/);
    assert.match(panelSrc, /fenceRef\.current\.finish\(token\)/);
    assert.match(panelSrc, /LEGACY_HOST_METRICS_NOTICE/);
    assert.equal(LEGACY_HOST_METRICS_NOTICE, "主机版本较旧，升级 hostd 后可查看实时硬件状态");
  });

  test("HostMetricsRequestFence blocks late 99% sample after offline/reconnect/version upgrade and never suppresses fresh poll", () => {
    const fence = new HostMetricsRequestFence();
    const hV1 = { id: "host-a", online: true, version: "0.3.25" };
    assert.deepEqual(fence.reconcile([hV1]), []);
    const oldReq = fence.begin("host-a", "host-a:0.3.25");
    assert.ok(oldReq, "first poll starts cleanly");
    assert.equal(fence.begin("host-a", "host-a:0.3.25"), null, "duplicate poll in same generation is coalesced");

    // Host goes offline while oldReq (99%) is still hung
    assert.deepEqual(fence.reconcile([{ id: "host-a", online: false, version: "0.3.25" }]), ["host-a"]);
    assert.equal(fence.isCurrent(oldReq, { id: "host-a", online: false, version: "0.3.25" }), false);

    // Same host ID reconnects on upgraded version at 17%
    const hV2 = { id: "host-a", online: true, version: "0.3.26" };
    assert.deepEqual(fence.reconcile([hV2]), ["host-a"]);

    // New poll MUST NOT be suppressed by hung oldReq
    const freshReq = fence.begin("host-a", "host-a:0.3.26");
    assert.ok(freshReq, "post-reconnect poll must not be suppressed by pre-offline inflight request");
    assert.ok(freshReq.gen > oldReq.gen);

    // Late oldReq resolves BEFORE or AFTER freshReq: must be rejected and must NOT clear freshReq inflight lock
    assert.equal(fence.isCurrent(oldReq, hV2), false, "late 99% sample must be discarded");
    assert.equal(fence.finish(oldReq), false, "late finally must NOT release freshReq inflight slot");

    // freshReq resolves cleanly
    assert.equal(fence.isCurrent(freshReq, hV2), true);
    assert.equal(fence.finish(freshReq), true);

    // Same-version offline -> online also fences late pre-offline sample
    const nextReq = fence.begin("host-a", "host-a:0.3.26");
    assert.ok(nextReq);
    assert.deepEqual(fence.reconcile([{ id: "host-a", online: false, version: "0.3.26" }]), ["host-a"]);
    assert.deepEqual(fence.reconcile([hV2]), ["host-a"]);
    assert.equal(fence.isCurrent(nextReq, hV2), false, "same-version reconnect still fences pre-offline response");

    // Forced manual refresh supersedes prior in-flight request in the same generation
    const slowSameGen = fence.begin("host-a", "host-a:0.3.26");
    assert.ok(slowSameGen);
    const forced = fence.begin("host-a", "host-a:0.3.26", true);
    assert.ok(forced);
    assert.equal(fence.isCurrent(slowSameGen, hV2), false);
    assert.equal(fence.finish(slowSameGen), false);
    assert.equal(fence.isCurrent(forced, hV2), true);
    assert.equal(fence.finish(forced), true);
  });
});
