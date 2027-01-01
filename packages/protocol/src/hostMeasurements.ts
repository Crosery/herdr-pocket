export interface HostCpuMetrics {
  cores: number;
  model?: string;
  /** Whole-host CPU utilization percentage (0..100), derived from consecutive OS tick deltas. */
  usagePct?: number;
  loadAvg?: [number, number, number];
}

export interface HostMemoryMetrics {
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  swapTotalBytes?: number;
  swapUsedBytes?: number;
}

export interface HostDiskMetrics {
  /** Mount label (e.g. "/", "C:", "/Volumes/Data") — never raw user private paths. */
  mount: string;
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  /** Disk utilization percentage (0..100). */
  usagePct: number;
}

export interface HostTemperatureSensor {
  label: string;
  celsius: number;
}

export interface HostGpuMetrics {
  name: string;
  /** GPU core utilization percentage (0..100). */
  usagePct?: number;
  memoryUsedBytes?: number;
  memoryTotalBytes?: number;
  temperatureC?: number;
}

/**
 * On-demand whole-host hardware & health telemetry returned by `host.metrics` (Issue #57).
 * Missing optional fields mean unavailable on the current OS/hardware; all `*Pct` are 0..100.
 */
export interface HostMetrics {
  sampledAt: number;
  uptimeSec: number;
  cpu: HostCpuMetrics;
  memory: HostMemoryMetrics;
  disks: HostDiskMetrics[];
  temperatures: HostTemperatureSensor[];
  gpus: HostGpuMetrics[];
  batteryPct?: number;
  thermalState?: string;
}
