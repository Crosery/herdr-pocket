import { execFile } from "node:child_process";
import { readFile, readdir, stat, statfs } from "node:fs/promises";
import * as os from "node:os";
import { posix, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { HostMetrics, HostDiskMetrics, HostGpuMetrics, HostMemoryMetrics } from "@herdr-pocket/protocol";
import { HotRead } from "./hotRead.ts";

// A visible panel polls every 2–3 seconds. Coalesce bursts without keeping a background sampler alive.
export const HOST_METRICS_CACHE_MS = 1_000;
/** CPU delta sampling window (ms) spanning scheduler ticks even on coarse counters. */
export const HOST_METRICS_CPU_INTERVAL_MS = 200;
/** Per-subprocess hard timeout (ms) leaving headroom inside the overall sample budget. */
export const HOST_METRICS_COMMAND_TIMEOUT_MS = 1_500;
/** Per-probe budget (ms) so slow sub-collectors fail gracefully inside the total sample budget. */
export const HOST_METRICS_PROBE_BUDGET_MS = 1_600;
/** Strict overall wall-clock budget (ms) for one `host.metrics` sample so mobile clients never stall to 6s timeouts. */
export const HOST_METRICS_TOTAL_BUDGET_MS = 2_000;
const CACHE_MS = HOST_METRICS_CACHE_MS;
const CPU_INTERVAL_MS = HOST_METRICS_CPU_INTERVAL_MS;
const COMMAND_MS = HOST_METRICS_COMMAND_TIMEOUT_MS;
const PROBE_MS = HOST_METRICS_PROBE_BUDGET_MS;
const MAX_OUTPUT = 64 * 1024; // Only small numeric command reports are expected.
const MAX_DISKS = 8; // Limit per-refresh filesystem work independently of the number of open agents.
const MAX_SENSORS = 32; // Bound sysfs fanout even on large multi-socket servers.
const MAX_GPUS = 16;
const MiB = 1024 ** 2;
const round = (n: number) => Math.round(n * 10) / 10;
const percent = (n: number | undefined) => (n !== undefined && n >= 0 && n <= 100 ? n : undefined);
function numeric(raw: unknown) {
  if (typeof raw !== "number" && (typeof raw !== "string" || !raw.trim())) return;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}
const label = (s: string) =>
  s
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .trim()
    .slice(0, 120);
// Discard firmware sentinel values (e.g. absolute zero), not real sub-zero readings.
function temperature(celsius: number | undefined) {
  return celsius !== undefined && celsius >= -100 && celsius <= 200 ? round(celsius) : undefined;
}

type Workspaces = readonly { cwd?: string }[];
type Volume = { device: string; blocks: number; bsize: number; bfree: number; bavail: number };
export interface MetricsSources {
  platform: NodeJS.Platform;
  home: string;
  systemRoot?: string;
  cpus: typeof os.cpus;
  freemem: typeof os.freemem;
  totalmem: typeof os.totalmem;
  loadavg: typeof os.loadavg;
  uptime: typeof os.uptime;
  wait(ms: number): Promise<void>;
  read(path: string): Promise<string>;
  list(path: string): Promise<string[]>;
  disk(path: string): Promise<Volume>;
  run(command: string, args: string[]): Promise<string>;
}

const sources: MetricsSources = {
  platform: process.platform,
  systemRoot: process.env.SystemRoot,
  get home() {
    return os.homedir();
  },
  cpus: os.cpus,
  freemem: os.freemem,
  totalmem: os.totalmem,
  loadavg: os.loadavg,
  uptime: os.uptime,
  wait: (ms) => delay(ms),
  read: (path) => readFile(path, "utf8"),
  list: (path) => readdir(path),
  async disk(path) {
    const device = process.platform === "win32" ? path.slice(0, 2).toUpperCase() : String((await stat(path)).dev);
    const { blocks, bsize, bfree, bavail } = await statfs(path);
    return { device, blocks, bsize, bfree, bavail };
  },
  run: (command, args) =>
    new Promise((resolve) => {
      execFile(
        command,
        args,
        { encoding: "utf8", timeout: COMMAND_MS, killSignal: "SIGKILL", windowsHide: true, maxBuffer: MAX_OUTPUT },
        (err, stdout) => resolve(err ? "" : stdout.trim()),
      );
    }),
};

export function cpuUsage(before: os.CpuInfo[], after: os.CpuInfo[]): number | undefined {
  if (!before.length || before.length !== after.length) return;
  let total = 0,
    idle = 0;
  for (const [index, current] of after.entries()) {
    const previous = before[index]!;
    for (const field of ["user", "nice", "sys", "irq", "idle"] as const) {
      const delta = current.times[field] - previous.times[field];
      if (delta < 0 || !Number.isFinite(delta)) return;
      total += delta;
      if (field === "idle") idle += delta;
    }
  }
  return total > 0 ? round((100 * (total - idle)) / total) : undefined;
}

async function disks(
  s: MetricsSources,
  workspaces: Workspaces,
  inspect: (path: string, primary: boolean) => Promise<Volume | null | undefined>,
  onCollected?: (disk: HostDiskMetrics) => void,
): Promise<HostDiskMetrics[]> {
  const windows = s.platform === "win32";
  const root = windows ? win32.parse(s.systemRoot || s.home).root : "/";
  const paths = new Set([root, s.home]);
  for (const { cwd: dir } of workspaces) {
    if (paths.size >= MAX_DISKS) break;
    if (dir && (windows ? /^[a-z]:[\\/]/i.test(dir) : posix.isAbsolute(dir))) paths.add(dir);
  }
  const seen = new Set<string>();
  const result: HostDiskMetrics[] = [];
  // Probe serially: a disconnected filesystem must not occupy the whole libuv thread pool.
  for (const dir of paths) {
    if (windows && !/^[a-z]:[\\/]/i.test(dir)) continue;
    const volume = await inspect(dir, dir === root);
    if (volume === null) break; // Budget exhausted or a previous call is still stuck.
    if (!volume || seen.has(volume.device)) continue;
    const { bsize, blocks, bfree, bavail } = volume;
    if (!(
      bsize > 0 &&
      blocks > 0 &&
      bfree >= 0 &&
      bfree <= blocks &&
      bavail >= 0 &&
      bavail <= bfree &&
      Number.isFinite(blocks * bsize)
    ))
      continue;
    seen.add(volume.device);
    // Never publish the path of a home directory, checkout, or network share.
    const mount = windows
      ? dir.slice(0, 2).toUpperCase()
      : dir === root
        ? "/"
        : dir === s.home
          ? "Home"
          : `Workspace ${result.length + 1}`;
    const entry: HostDiskMetrics = {
      mount,
      totalBytes: blocks * bsize,
      usedBytes: (blocks - bfree) * bsize,
      availableBytes: bavail * bsize,
      usagePct: round((100 * (blocks - bfree)) / blocks),
    };
    result.push(entry);
    onCollected?.(entry);
  }
  return result;
}

async function gpus(s: MetricsSources): Promise<HostGpuMetrics[]> {
  const csv = await s.run("nvidia-smi", [
    "--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu,name",
    "--format=csv,noheader,nounits",
  ]);
  const result: HostGpuMetrics[] = [];
  for (const line of csv.split(/\r?\n/).slice(0, MAX_GPUS)) {
    const [util, used, total, temp, ...tail] = line.split(",");
    const name = label(tail.join(","));
    if (!name) continue;
    const gpu: HostGpuMetrics = { name };
    const usage = percent(numeric(util)),
      celsius = temperature(numeric(temp));
    if (usage !== undefined) gpu.usagePct = usage;
    if (celsius !== undefined) gpu.temperatureC = celsius;
    const size = numeric(total),
      allocated = numeric(used);
    if (size !== undefined && size > 0 && Number.isSafeInteger(size * MiB)) gpu.memoryTotalBytes = size * MiB;
    if (
      allocated !== undefined &&
      allocated >= 0 &&
      Number.isSafeInteger(allocated * MiB) &&
      (size === undefined || allocated <= size)
    )
      gpu.memoryUsedBytes = allocated * MiB;
    result.push(gpu);
  }
  return result;
}

type PlatformInfo = Pick<HostMetrics, "temperatures" | "batteryPct" | "thermalState"> &
  Partial<Pick<HostMemoryMetrics, "availableBytes" | "swapTotalBytes" | "swapUsedBytes">>;
function swap(out: PlatformInfo, total?: number, used?: number) {
  if (
    total !== undefined &&
    used !== undefined &&
    Number.isSafeInteger(total) &&
    Number.isSafeInteger(used) &&
    used >= 0 &&
    used <= total
  ) {
    out.swapTotalBytes = total;
    out.swapUsedBytes = used;
  }
}

async function linuxInfo(s: MetricsSources): Promise<PlatformInfo> {
  const read = (path: string) =>
    s
      .read(path)
      .then((v) => v.trim())
      .catch(() => "");
  const list = (path: string) => s.list(path).catch(() => []);
  const out: PlatformInfo = { temperatures: [] };
  const thermal = "/sys/class/thermal",
    hwmon = "/sys/class/hwmon",
    power = "/sys/class/power_supply";
  const [mem, zones, chips, batteries] = await Promise.all([
    read("/proc/meminfo"),
    list(thermal),
    list(hwmon),
    list(power),
  ]);
  const values = new Map<string, number>();
  for (const match of mem.matchAll(/^(MemAvailable|SwapTotal|SwapFree):\s+(\d+)\s+kB/gm))
    values.set(match[1]!, Number(match[2]) * 1024);
  out.availableBytes = values.get("MemAvailable");
  const total = values.get("SwapTotal"),
    free = values.get("SwapFree");
  if (total !== undefined && free !== undefined) swap(out, total, total - free);
  for (const battery of batteries.slice(0, MAX_SENSORS)) {
    const path = `${power}/${battery}`;
    if ((await read(`${path}/type`)) !== "Battery" || (await read(`${path}/scope`)) === "Device") continue;
    const pct = percent(numeric(await read(`${path}/capacity`)));
    if (pct !== undefined) {
      out.batteryPct = pct;
      break;
    }
  }
  const sensors: { value: string; name: string; fallback: string }[] = [];
  for (const zone of zones.filter((v) => /^thermal_zone\d+$/.test(v)).slice(0, MAX_SENSORS)) {
    sensors.push({ value: `${thermal}/${zone}/temp`, name: `${thermal}/${zone}/type`, fallback: zone });
  }
  for (const chip of chips.filter((v) => /^hwmon\d+$/.test(v)).slice(0, MAX_SENSORS)) {
    if (sensors.length >= MAX_SENSORS) break;
    const base = `${hwmon}/${chip}`;
    const files = await list(base);
    const name = await read(`${base}/name`);
    for (const file of files) {
      if (!/^temp\d+_input$/.test(file)) continue;
      sensors.push({
        value: `${base}/${file}`,
        name: `${base}/${file.replace("_input", "_label")}`,
        fallback: `${name || chip} ${file.split("_")[0]}`,
      });
      if (sensors.length >= MAX_SENSORS) break;
    }
  }
  // The sensor list is bounded before starting any reads; keep sysfs operations off the event loop.
  for (const sensor of sensors) {
    const raw = numeric(await read(sensor.value));
    const celsius = temperature(raw === undefined ? undefined : raw / 1000);
    if (celsius !== undefined)
      out.temperatures.push({ label: label((await read(sensor.name)) || sensor.fallback), celsius });
  }
  return out;
}

function macBytes(raw: string) {
  const match = /^(\d+(?:\.\d+)?)([KMGT]?)B?$/i.exec(raw);
  if (!match) return;
  const exponent = ["", "K", "M", "G", "T"].indexOf(match[2]!.toUpperCase());
  return Math.round(Number(match[1]) * 1024 ** exponent);
}
async function macInfo(
  s: MetricsSources,
  runProbe?: <T>(key: string, collect: () => Promise<T>, fallback: T) => Promise<T>,
  partialOut?: PlatformInfo,
): Promise<PlatformInfo> {
  const out: PlatformInfo = partialOut ?? { temperatures: [] };
  const runCmd = (key: string, cmd: string, ...args: string[]) => {
    const exec = () => s.run(cmd, args).catch(() => "");
    return runProbe ? runProbe(key, exec, "") : exec();
  };
  await Promise.all([
    runCmd("mac:vm_stat", "/usr/bin/vm_stat").then((memory) => {
      // Inactive pages are reclaimable. vm_stat's free counter already includes speculative pages.
      const size = numeric(/page size of (\d+) bytes/.exec(memory)?.[1]);
      const free = numeric(/Pages free:\s*(\d+)/.exec(memory)?.[1]);
      const inactive = numeric(/Pages inactive:\s*(\d+)/.exec(memory)?.[1]);
      if (size && free !== undefined && inactive !== undefined) out.availableBytes = size * (free + inactive);
    }),
    runCmd("mac:swap", "/usr/sbin/sysctl", "-n", "vm.swapusage").then((usage) => {
      swap(out, macBytes(/total\s*=\s*(\S+)/.exec(usage)?.[1] ?? ""), macBytes(/used\s*=\s*(\S+)/.exec(usage)?.[1] ?? ""));
    }),
    runCmd("mac:batt", "/usr/bin/pmset", "-g", "batt").then((battery) => {
      const pct = percent(numeric(/\b(\d+)%/.exec(battery)?.[1]));
      if (pct !== undefined) out.batteryPct = pct;
    }),
    runCmd(
      "mac:thermal",
      "/usr/bin/osascript",
      "-l",
      "JavaScript",
      "-e",
      'ObjC.import("Foundation"); String($.NSProcessInfo.processInfo.thermalState)',
    ).then((thermal) => {
      if (/^[0-3]$/.test(thermal.trim())) out.thermalState = ["nominal", "fair", "serious", "critical"][Number(thermal)];
    }),
  ]);
  return out;
}

// One noninteractive CIM snapshot. No RPC parameters are interpolated into the command.
const WINDOWS_PROBE = `
$ErrorActionPreference = 'SilentlyContinue'
[pscustomobject]@{
  pagefiles = @(Get-CimInstance Win32_PageFileUsage | Select-Object AllocatedBaseSize,CurrentUsage)
  battery = (Get-CimInstance Win32_Battery | Select-Object -First 1 -ExpandProperty EstimatedChargeRemaining)
  temperatures = @(Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature | Select-Object -ExpandProperty CurrentTemperature)
} | ConvertTo-Json -Depth 3 -Compress`;
async function windowsInfo(s: MetricsSources): Promise<PlatformInfo> {
  const raw = await s.run("powershell.exe", ["-NoProfile", "-NoLogo", "-NonInteractive", "-Command", WINDOWS_PROBE]);
  const report = JSON.parse(raw) as Record<string, unknown>;
  const out: PlatformInfo = { temperatures: [], batteryPct: percent(numeric(report.battery)) };
  if (Array.isArray(report.pagefiles) && report.pagefiles.length) {
    let total = 0,
      used = 0,
      valid = true;
    for (const row of report.pagefiles) {
      const size = numeric(row?.AllocatedBaseSize),
        current = numeric(row?.CurrentUsage);
      if (size === undefined || current === undefined || current < 0 || current > size) {
        valid = false;
        break;
      }
      total += size;
      used += current;
    }
    if (valid) swap(out, total * MiB, used * MiB);
  }
  if (Array.isArray(report.temperatures)) {
    for (const [i, value] of report.temperatures.slice(0, MAX_SENSORS).entries()) {
      const raw = numeric(value);
      // ACPI exposes tenths of a Kelvin. Convert once before rounding to tenths Celsius.
      const celsius = temperature(raw === undefined ? undefined : (raw * 10 - 27315) / 100);
      if (celsius !== undefined) out.temperatures.push({ label: `ACPI ${i + 1}`, celsius });
    }
  }
  return out;
}

export class HostMetricsSampler {
  private readonly cache = new HotRead<HostMetrics>(CACHE_MS);
  private readonly active = new Set<string>();
  private readonly source: MetricsSources;
  private readonly totalBudgetMs: number;
  constructor(overrides?: Partial<MetricsSources>, opts?: { totalBudgetMs?: number }) {
    this.source = overrides ? { ...sources, ...overrides } : sources;
    this.totalBudgetMs = Math.max(100, opts?.totalBudgetMs ?? HOST_METRICS_TOTAL_BUDGET_MS);
  }
  read(workspaces: Workspaces) {
    return this.cache.get("host", () => this.sample(workspaces));
  }
  // A kernel filesystem call may outlive the deadline. Don't enqueue a second probe
  // while the first one is stuck, and never let a late result mutate a returned sample.
  private async probe<T>(key: string, collect: () => Promise<T>, fallback: T, budget = PROBE_MS): Promise<T> {
    if (budget <= 0 || this.active.has(key)) return fallback;
    this.active.add(key);
    const result = collect()
      .catch(() => fallback)
      .finally(() => this.active.delete(key));
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        result,
        new Promise<T>((resolve) => {
          timer = setTimeout(() => resolve(fallback), budget);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  private async sample(workspaces: Workspaces): Promise<HostMetrics> {
    const s = this.source;
    const initial = s.cpus();
    const sampleStartedAt = performance.now();
    const totalBudgetMs = this.totalBudgetMs;
    const probeBudgetMs = Math.min(PROBE_MS, totalBudgetMs);
    const sampleDeadline = sampleStartedAt + totalBudgetMs;
    const remainingBudgetMs = () => Math.max(0, sampleDeadline - performance.now());

    let settled = false;
    let latest: os.CpuInfo[] = initial;
    let volumes: HostDiskMetrics[] = [];
    let graphics: HostGpuMetrics[] = [];
    const partialInfo: PlatformInfo = { temperatures: [] };

    const cpuTask = s
      .wait(CPU_INTERVAL_MS)
      .then(() => {
        if (!settled) latest = s.cpus();
      })
      .catch(() => {});

    const diskDeadline = sampleStartedAt + probeBudgetMs;
    const disksTask = disks(
      s,
      workspaces,
      (path, primary) =>
        this.probe(
          primary ? "root" : "secondary",
          () => s.disk(path).catch(() => undefined),
          null,
          Math.min(diskDeadline - performance.now(), remainingBudgetMs()),
        ),
      (disk) => {
        if (!settled) volumes.push(disk);
      },
    ).catch(() => {});

    const gpuTask = this.probe("gpu", () => gpus(s), [], Math.min(probeBudgetMs, remainingBudgetMs()))
      .then((res) => {
        if (!settled) graphics = res;
      })
      .catch(() => {});

    const infoTask = (async () => {
      if (s.platform === "darwin") {
        // Collect each macOS command independently so a slow osascript thermal probe never discards
        // vm_stat/sysctl/pmset metrics or stalls the sample past the overall wall-clock budget.
        await macInfo(
          s,
          (key, collect, fallback) =>
            this.probe(key, collect, fallback, Math.min(probeBudgetMs, remainingBudgetMs())),
          partialInfo,
        );
        return;
      }
      const platformFn =
        s.platform === "linux" ? linuxInfo : s.platform === "win32" ? windowsInfo : undefined;
      if (!platformFn) return;
      const res = await this.probe<PlatformInfo>(
        "system",
        () => platformFn(s),
        { temperatures: [] },
        Math.min(probeBudgetMs, remainingBudgetMs()),
      );
      if (!settled) {
        partialInfo.temperatures = res.temperatures;
        if (res.availableBytes !== undefined) partialInfo.availableBytes = res.availableBytes;
        if (res.swapTotalBytes !== undefined) partialInfo.swapTotalBytes = res.swapTotalBytes;
        if (res.swapUsedBytes !== undefined) partialInfo.swapUsedBytes = res.swapUsedBytes;
        if (res.batteryPct !== undefined) partialInfo.batteryPct = res.batteryPct;
        if (res.thermalState !== undefined) partialInfo.thermalState = res.thermalState;
      }
    })().catch(() => {});

    let budgetTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.all([cpuTask, disksTask, gpuTask, infoTask]),
        new Promise<void>((resolve) => {
          budgetTimer = setTimeout(resolve, totalBudgetMs);
          budgetTimer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(budgetTimer);
      settled = true;
    }

    const info: PlatformInfo = {
      temperatures: partialInfo.temperatures.map((t) => ({ ...t })),
      ...(partialInfo.availableBytes !== undefined ? { availableBytes: partialInfo.availableBytes } : {}),
      ...(partialInfo.swapTotalBytes !== undefined ? { swapTotalBytes: partialInfo.swapTotalBytes } : {}),
      ...(partialInfo.swapUsedBytes !== undefined ? { swapUsedBytes: partialInfo.swapUsedBytes } : {}),
      ...(partialInfo.batteryPct !== undefined ? { batteryPct: partialInfo.batteryPct } : {}),
      ...(partialInfo.thermalState !== undefined ? { thermalState: partialInfo.thermalState } : {}),
    };
    const totalBytes = s.totalmem();
    const availableBytes =
      info.availableBytes !== undefined && info.availableBytes >= 0 && info.availableBytes <= totalBytes
        ? info.availableBytes
        : Math.max(0, Math.min(s.freemem(), totalBytes));
    const cpu: HostMetrics["cpu"] = { cores: latest.length || os.availableParallelism() };
    const model = label(latest[0]?.model ?? "");
    if (model) cpu.model = model;
    const usagePct = cpuUsage(initial, latest);
    if (usagePct !== undefined) cpu.usagePct = usagePct;
    if (s.platform !== "win32") {
      const [a, b, c] = s.loadavg();
      if (a !== undefined && b !== undefined && c !== undefined && [a, b, c].every(Number.isFinite))
        cpu.loadAvg = [a, b, c];
    }
    const memory: HostMemoryMetrics = { totalBytes, availableBytes, usedBytes: totalBytes - availableBytes };
    if (info.swapTotalBytes !== undefined && info.swapUsedBytes !== undefined) {
      memory.swapTotalBytes = info.swapTotalBytes;
      memory.swapUsedBytes = info.swapUsedBytes;
    }
    return {
      sampledAt: Date.now(),
      uptimeSec: Math.floor(s.uptime()),
      cpu,
      memory,
      disks: volumes.map((v) => ({ ...v })),
      temperatures: info.temperatures,
      gpus: graphics.map((g) => ({ ...g })),
      ...(info.batteryPct !== undefined ? { batteryPct: info.batteryPct } : {}),
      ...(info.thermalState ? { thermalState: info.thermalState } : {}),
    };
  }
}
