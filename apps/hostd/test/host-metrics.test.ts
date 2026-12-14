import { test } from "node:test";
import assert from "node:assert/strict";
import { Host } from "../src/host.ts";
import { HostMetricsSampler, type MetricsSources, cpuUsage } from "../src/hostMetrics.ts";

const core = (user: number, idle: number) => ({
  model: "Test CPU",
  speed: 1000,
  times: { user, idle, sys: 0, nice: 0, irq: 0 },
});
const MiB = 1024 * 1024;
function fixture(overrides: Partial<MetricsSources> = {}) {
  let n = 0;
  return new HostMetricsSampler({
    platform: "linux",
    home: "/home/user",
    cpus: () => [n++ % 2 ? core(125, 175) : core(100, 100)],
    loadavg: () => [1, 2, 3],
    uptime: () => 999.5,
    totalmem: () => 32 * MiB,
    freemem: () => 8 * MiB,
    wait: async () => {},
    read: async () => "",
    list: async () => [],
    run: async () => "",
    disk: async () => ({ device: "root", bsize: 1024, blocks: 100, bfree: 31, bavail: 29 }),
    ...overrides,
  });
}

test("whole-host tick deltas weight each CPU by elapsed ticks and omit invalid intervals", () => {
  assert.equal(cpuUsage([core(100, 200), core(1000, 0)], [core(125, 275), core(1100, 0)]), 62.5);
  assert.equal(cpuUsage([core(0, 0)], [core(0, 40)]), 0);
  assert.equal(cpuUsage([core(10, 100)], [core(20, 100)]), 100);
  assert.equal(cpuUsage([], []), undefined);
  assert.equal(cpuUsage([core(4, 6)], [core(4, 6)]), undefined);
  assert.equal(cpuUsage([core(12, 90)], [core(1, 290)]), undefined);
  assert.equal(cpuUsage([core(1, 2)], [core(1, 2), core(2, 3)]), undefined);
});

test("on demand only, one cold read for 2048 callers, cached result, then a new sample after expiry", async (t) => {
  let clock = 0,
    reads = 0,
    probes = 0;
  t.mock.method(performance, "now", () => clock);
  const sampler = fixture({
    cpus: () => [core(++reads, reads)],
    run: async () => {
      probes++;
      return "";
    },
  });
  assert.equal(reads + probes, 0);
  const values = await Promise.all(Array.from({ length: 2048 }, () => sampler.read([])));
  assert.ok(values.every((v) => v === values[0]));
  assert.equal(reads, 2);
  assert.equal(probes, 1);
  assert.equal(await sampler.read([]), values[0]);
  clock += 86400000;
  assert.equal(reads, 2);
  assert.notEqual(await sampler.read([]), values[0]);
  assert.equal(reads, 4);
  assert.equal(probes, 2);
});

test("Linux uses available memory, measures swap, sensors, internal battery, GPUs and deduplicates mounts", async () => {
  const files: Record<string, string> = {
    "/proc/meminfo": "MemTotal: 32768 kB\nMemAvailable: 12288 kB\nSwapTotal: 4096 kB\nSwapFree: 1024 kB\n",
    "/sys/class/thermal/thermal_zone0/type": "package\n",
    "/sys/class/thermal/thermal_zone0/temp": "43000\n",
    "/sys/class/hwmon/hwmon4/temp3_input": "51625\n",
    "/sys/class/hwmon/hwmon4/temp3_label": "Core 3\n",
    "/sys/class/hwmon/hwmon4/temp4_input": "-273150\n",
    "/sys/class/power_supply/BAT0/type": "Battery\n",
    "/sys/class/power_supply/BAT0/capacity": "0\n",
    "/sys/class/power_supply/mouse/type": "Battery",
    "/sys/class/power_supply/mouse/scope": "Device",
    "/sys/class/power_supply/mouse/capacity": "73",
  };
  const sampler = fixture({
    read: async (path) => files[path] ?? "",
    list: async (path) =>
      path.endsWith("thermal")
        ? ["thermal_zone0", "cooling_device9"]
        : path.endsWith("hwmon")
          ? ["hwmon4"]
          : path.endsWith("hwmon4")
            ? ["temp3_input", "temp4_input"]
            : ["mouse", "BAT0"],
    disk: async (path) => ({
      device: path.includes("private-project") ? "other" : "root",
      bsize: 1024,
      blocks: 100,
      bfree: 31,
      bavail: 29,
    }),
    run: async (cmd) => (cmd === "nvidia-smi" ? "61, 512, 8192, 53, GPU A\nN/A, [N/A], 4096, N/A, GPU B\n" : ""),
  });
  const report = await sampler.read([
    {},
    { cwd: "/work/private-project" },
    { cwd: "/work/private-project/subdir" },
    { cwd: "/home/user" },
  ]);
  assert.deepEqual(report.cpu, { model: "Test CPU", cores: 1, loadAvg: [1, 2, 3], usagePct: 25 });
  assert.deepEqual(report.memory, {
    totalBytes: 32 * MiB,
    usedBytes: 20 * MiB,
    availableBytes: 12 * MiB,
    swapTotalBytes: 4 * MiB,
    swapUsedBytes: 3 * MiB,
  });
  assert.equal(report.disks.length, 2);
  assert.deepEqual(report.disks[0], {
    mount: "/",
    totalBytes: 102400,
    usedBytes: 70656,
    availableBytes: 29696,
    usagePct: 69,
  });
  assert.doesNotMatch(JSON.stringify(report), /private-project|home\/user/);
  assert.deepEqual(
    report.temperatures.map((e) => e.celsius),
    [43, 51.6],
  );
  assert.deepEqual(report.gpus, [
    { name: "GPU A", usagePct: 61, memoryUsedBytes: 512 * MiB, memoryTotalBytes: 8192 * MiB, temperatureC: 53 },
    { name: "GPU B", memoryTotalBytes: 4096 * MiB },
  ]);
  assert.equal(report.batteryPct, 0);
  assert.equal(report.uptimeSec, 999);
});

test("macOS derives reclaimable memory and reads swap, thermal state and battery with missing NVIDIA tooling", async () => {
  const report = await fixture({
    platform: "darwin",
    run: async (cmd) => {
      if (cmd.endsWith("vm_stat"))
        return "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 256.\nPages inactive: 512.\n";
      if (cmd.endsWith("sysctl")) return "total = 4096.00M  used = 1.50G  free = 2560.00M  (encrypted)";
      if (cmd.endsWith("pmset")) return " -InternalBattery-0\t82%; charging";
      if (cmd.endsWith("osascript")) return "2\n";
      throw Error("not installed");
    },
  }).read([]);
  assert.equal(report.memory.availableBytes, 12 * MiB);
  assert.equal(report.memory.swapUsedBytes, 1536 * MiB);
  assert.equal(report.memory.swapTotalBytes, 4096 * MiB);
  assert.equal(report.thermalState, "serious");
  assert.equal(report.batteryPct, 82);
  assert.deepEqual(report.gpus, []);
});

test("Windows omits unsupported load averages, sums pagefiles and skips invalid ACPI or battery readings", async () => {
  const report = await fixture({
    platform: "win32",
    systemRoot: "C:\\Windows",
    home: "C:\\Users\\fixture",
    run: async (cmd) =>
      cmd === "nvidia-smi"
        ? ""
        : JSON.stringify({
            pagefiles: [
              { AllocatedBaseSize: 200, CurrentUsage: 100 },
              { AllocatedBaseSize: 80, CurrentUsage: 5 },
            ],
            battery: 105,
            temperatures: [3100, 0, 99999],
          }),
  }).read([{ cwd: "C:\\projects\\work" }]);
  assert.equal(report.cpu.loadAvg, undefined);
  assert.equal(report.disks[0]?.mount, "C:");
  assert.equal(report.memory.swapTotalBytes, 280 * MiB);
  assert.equal(report.memory.swapUsedBytes, 105 * MiB);
  assert.equal(report.batteryPct, undefined);
  assert.deepEqual(
    report.temperatures.map((t) => t.celsius),
    [36.9],
  );
});

test("partial failures cannot hide basic hardware or expose private probe errors", async () => {
  const fail = async (): Promise<never> => {
    throw Error("private probe");
  };
  const metrics = await fixture({ disk: fail, run: fail, read: fail, list: fail }).read([]);
  assert.equal(metrics.cpu.usagePct, 25);
  assert.equal(metrics.memory.availableBytes, 8 * MiB);
  assert.deepEqual(metrics.temperatures, []);
  assert.deepEqual(metrics.disks, []);
  assert.deepEqual(metrics.gpus, []);
  assert.equal(metrics.batteryPct, undefined);
  assert.doesNotMatch(JSON.stringify(metrics), /private probe|NaN|null/);
});

test("host.metrics uses normal RPC permissions, refuses overrides and shares its read-only result", async (t) => {
  const make = (allow?: string[]) => {
    const host = new Host({
      config: { deviceId: "fixture", server: "https://pocket.example.com", token: "fixture", name: "fixture" },
      directBootstrapPath: null,
      autoStartUniflo: false,
      autoUpgrade: false,
      allow,
      log() {},
    });
    t.after(() => host.stop());
    return host;
  };
  await assert.rejects(make(["other"]).callLocal("host.metrics", {}), /forbidden/);
  const host = make();
  await assert.rejects(host.callLocal("host.metrics", { path: "elsewhere" } as never), /bad_request/);
  const replies = await Promise.all(Array.from({ length: 256 }, () => host.callLocal("host.metrics", {})));
  assert.ok(replies.every((x) => x.sampledAt === replies[0]!.sampledAt));
  const m = replies[0]!;
  assert.ok(m.sampledAt > 0 && m.cpu.cores >= 1 && m.memory.totalBytes > 0);
  assert.ok(m.memory.usedBytes >= 0 && m.memory.usedBytes + m.memory.availableBytes === m.memory.totalBytes);
  assert.ok(m.cpu.usagePct === undefined || (m.cpu.usagePct >= 0 && m.cpu.usagePct <= 100));
});

test("a stuck disk probe does not stack up or change earlier samples when it finally resolves", async (t) => {
  let now = 0,
    attempts = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let release!: () => void;
  const stuck = new Promise<void>((resolve) => {
    release = resolve;
  });
  const sampler = fixture({
    disk: async () => {
      attempts++;
      await stuck;
      return { device: "a", bsize: 1, blocks: 16, bfree: 3, bavail: 2 };
    },
  });
  const read = sampler.read([]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(10_000);
  const first = await read;
  assert.deepEqual(first.disks, []);
  assert.equal(first.cpu.usagePct, 25);
  for (let i = 0; i < 32; i++) {
    now += 86_400_000;
    const next = await sampler.read([]);
    assert.deepEqual(next.disks, []);
  }
  assert.equal(attempts, 1);
  release();
  await new Promise<void>((resolve) => setImmediate(resolve));
  now += 86_400_000;
  assert.equal((await sampler.read([])).disks.length, 1);
  assert.deepEqual(first.disks, []);
});

test("malformed and excessive sensor values do not create fake zeroes, unbounded work or paths", async () => {
  let disks = 0,
    reads = 0;
  const sampler = fixture({
    list: async (dir) => (dir.endsWith("thermal") ? Array.from({ length: 4096 }, (_, i) => `thermal_zone${i}`) : []),
    read: async (path) => {
      reads++;
      return path.endsWith("temp") ? "-273150" : "";
    },
    run: async () => "N/A, -1, 0, 999, unavailable\n".repeat(4096),
    disk: async () => ({ device: String(++disks), bsize: 1, blocks: 0, bfree: 0, bavail: 0 }),
  });
  const r = await sampler.read(Array.from({ length: 4096 }, (_, i) => ({ cwd: `/fixture/workspace-${i}` })));
  assert.ok(disks <= 8 && reads <= 33);
  assert.deepEqual(r.temperatures, []);
  assert.equal(r.gpus.length, 16);
  for (const gpu of r.gpus) assert.deepEqual(gpu, { name: "unavailable" });
  assert.deepEqual(r.disks, []);
});

test("a blocked workspace cannot erase the system disk or contaminate an earlier snapshot", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let release!: () => void;
  const slow = new Promise<void>((resolve) => { release = resolve; });
  let blocked = 0;
  const sampler = fixture({
    disk: async (dir) => {
      if (dir === "/fixture/offline") {
        blocked++;
        await slow;
      }
      return { device: dir, bsize: 1024, blocks: 200, bfree: 50, bavail: 48 };
    },
  });
  const begin = sampler.read([{ cwd: "/fixture/offline" }]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(10_000);
  const snapshot = await begin;
  assert.deepEqual(snapshot.disks.map((disk) => disk.mount), ["/", "Home"]);
  now += 86_400_000;
  assert.equal((await sampler.read([{ cwd: "/fixture/offline" }])).disks[0]?.mount, "/");
  assert.equal(blocked, 1);
  release();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(snapshot.disks.length, 2);
  now += 86_400_000;
  assert.equal((await sampler.read([{ cwd: "/fixture/offline" }])).disks.length, 3);
});
