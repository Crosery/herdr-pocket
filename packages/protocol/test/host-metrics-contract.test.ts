import assert from "node:assert/strict";
import test from "node:test";
import {
  SAFE_IDEMPOTENT_READ_RPCS,
  isSafeIdempotentReadRpc,
  type HostMetrics,
  type RpcParams,
  type RpcResult,
} from "../src/index.ts";

test("ISSUE-57-CONTRACT: host.metrics is registered as a safe idempotent read RPC with typed HostMetrics result", () => {
  assert.equal(SAFE_IDEMPOTENT_READ_RPCS.has("host.metrics"), true);
  assert.equal(isSafeIdempotentReadRpc("host.metrics"), true);

  const params: RpcParams<"host.metrics"> = {};
  const sample: RpcResult<"host.metrics"> = {
    sampledAt: 1_797_220_000_000,
    uptimeSec: 86_400,
    cpu: { cores: 12, model: "Apple M3 Pro", usagePct: 24.5, loadAvg: [1.8, 1.5, 1.2] },
    memory: {
      totalBytes: 36 * 1024 ** 3,
      usedBytes: 18 * 1024 ** 3,
      availableBytes: 18 * 1024 ** 3,
      swapTotalBytes: 2 * 1024 ** 3,
      swapUsedBytes: 256 * 1024 ** 2,
    },
    disks: [
      {
        mount: "/",
        totalBytes: 1000 * 1024 ** 3,
        usedBytes: 620 * 1024 ** 3,
        availableBytes: 380 * 1024 ** 3,
        usagePct: 62,
      },
    ],
    temperatures: [{ label: "CPU Package", celsius: 52.4 }],
    gpus: [
      {
        name: "NVIDIA GeForce RTX 4090",
        usagePct: 41,
        memoryUsedBytes: 8 * 1024 ** 3,
        memoryTotalBytes: 24 * 1024 ** 3,
        temperatureC: 58,
      },
    ],
    batteryPct: 84,
    thermalState: "nominal",
  };
  const typed: HostMetrics = sample;
  assert.deepEqual(params, {});
  assert.equal(typed.cpu.cores, 12);
  assert.equal(typed.disks[0]?.mount, "/");
  assert.equal(typed.gpus[0]?.temperatureC, 58);
});
