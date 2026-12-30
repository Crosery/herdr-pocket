/**
 * Cross-platform Windows & Linux Hardware Video Encoder Probing & Selection (NVENC / QSV / AMF / VAAPI).
 *
 * Extracted from `apps/hostd/src/portal/osCapture.ts` to keep `osCapture.ts` strictly within its
 * single-file line-count ratchet cap while providing deterministic, testable two-stage probing:
 * 1. Parse `ffmpeg -hide_banner -encoders` to discover compiled candidate encoders in priority order.
 * 2. Run a tiny 1-frame hardware smoke encode (`lavfi color -> null`) proving real GPU/driver readiness
 *    (so systems with ffmpeg compiled against NVENC/VAAPI/QSV/AMF but lacking a matching GPU cleanly
 *    fall back to the next candidate or existing software/image capture path).
 */

export type HwVideoCodec = "h264" | "hevc";
export type HwEncoderBackend = "nvenc" | "vaapi" | "qsv" | "amf";

export interface HwEncoderCandidate {
  readonly codec: HwVideoCodec;
  readonly backend: HwEncoderBackend;
  readonly ffmpegEncoder: string;
}

export interface HwEncoderProbeResult {
  readonly platform: NodeJS.Platform;
  readonly probedAt: number;
  readonly available: readonly HwEncoderCandidate[];
  readonly vaapiDevice: string | null;
  readonly preferredByCodec: Readonly<Partial<Record<HwVideoCodec, HwEncoderCandidate>>>;
  readonly failedEncoders: readonly string[];
}

export interface HwEncoderExecResult {
  code: number | null;
  stdout: Buffer;
  stderr: Buffer | string;
}

export interface HwEncoderProbeDeps {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly hasCmd: (cmd: string) => boolean;
  readonly pathExists: (p: string) => boolean;
  readonly exec: (cmd: string, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv) => Promise<HwEncoderExecResult>;
  readonly now?: () => number;
}

/** Cache TTL (ms) for hardware encoder probe results so repeated frame captures never re-spawn ffmpeg probes. */
export const HW_ENCODER_PROBE_CACHE_TTL_MS = 5 * 60_000;
/** Timeout (ms) for `ffmpeg -encoders` listing. */
export const HW_ENCODER_LIST_TIMEOUT_MS = 2_500;
/** Timeout (ms) for each 1-frame hardware encoder smoke verification. */
export const HW_ENCODER_VERIFY_TIMEOUT_MS = 3_500;
/** Default Linux DRM render node candidates for VAAPI hardware encoding. */
export const LINUX_VAAPI_RENDER_NODES = ["/dev/dri/renderD128", "/dev/dri/renderD129"] as const;

/** Strict priority order per platform and codec: Windows (NVENC -> QSV -> AMF), Linux (NVENC -> VAAPI -> QSV -> AMF). */
export const WIN_HW_ENCODER_PRIORITY: Readonly<Record<HwVideoCodec, readonly HwEncoderCandidate[]>> = {
  h264: [
    { codec: "h264", backend: "nvenc", ffmpegEncoder: "h264_nvenc" },
    { codec: "h264", backend: "qsv", ffmpegEncoder: "h264_qsv" },
    { codec: "h264", backend: "amf", ffmpegEncoder: "h264_amf" },
  ],
  hevc: [
    { codec: "hevc", backend: "nvenc", ffmpegEncoder: "hevc_nvenc" },
    { codec: "hevc", backend: "qsv", ffmpegEncoder: "hevc_qsv" },
    { codec: "hevc", backend: "amf", ffmpegEncoder: "hevc_amf" },
  ],
};

export const LINUX_HW_ENCODER_PRIORITY: Readonly<Record<HwVideoCodec, readonly HwEncoderCandidate[]>> = {
  h264: [
    { codec: "h264", backend: "nvenc", ffmpegEncoder: "h264_nvenc" },
    { codec: "h264", backend: "vaapi", ffmpegEncoder: "h264_vaapi" },
    { codec: "h264", backend: "qsv", ffmpegEncoder: "h264_qsv" },
    { codec: "h264", backend: "amf", ffmpegEncoder: "h264_amf" },
  ],
  hevc: [
    { codec: "hevc", backend: "nvenc", ffmpegEncoder: "hevc_nvenc" },
    { codec: "hevc", backend: "vaapi", ffmpegEncoder: "hevc_vaapi" },
    { codec: "hevc", backend: "qsv", ffmpegEncoder: "hevc_qsv" },
    { codec: "hevc", backend: "amf", ffmpegEncoder: "hevc_amf" },
  ],
};

/** Parses `ffmpeg -hide_banner -encoders` output and returns the set of video encoder names. */
export function parseFfmpegVideoEncoders(stdoutText: string): Set<string> {
  const out = new Set<string>();
  for (const rawLine of stdoutText.split(/\r?\n/)) {
    // Video encoder lines start with space + 'V' capability flags followed by encoder token, e.g.:
    // " V....D h264_nvenc           NVIDIA NVENC H.264 encoder (codec h264)"
    const m = /^\s*V[A-Z.]{5}\s+([a-z0-9_]+)\b/i.exec(rawLine);
    if (m?.[1]) out.add(m[1].toLowerCase());
  }
  return out;
}

/** Resolves the first accessible Linux VAAPI DRM render node, or `null` when absent. */
export function resolveLinuxVaapiDevice(
  pathExists: (p: string) => boolean,
  env: NodeJS.ProcessEnv = {},
): string | null {
  const override = env.HERDR_VAAPI_DEVICE?.trim();
  if (override && pathExists(override)) return override;
  for (const node of LINUX_VAAPI_RENDER_NODES) {
    if (pathExists(node)) return node;
  }
  return null;
}

/** Returns ordered hardware encoder candidates for a platform/codec pair. */
export function getHwEncoderCandidatesForPlatform(
  platform: NodeJS.Platform,
  codec: HwVideoCodec,
): readonly HwEncoderCandidate[] {
  if (platform === "win32") return WIN_HW_ENCODER_PRIORITY[codec];
  if (platform === "linux") return LINUX_HW_ENCODER_PRIORITY[codec];
  return [];
}

/** Builds a fast 1-frame lavfi self-test command verifying that GPU driver + hardware encoder actually initialize. */
export function buildHwEncoderVerifyArgs(candidate: HwEncoderCandidate, vaapiDevice: string | null): string[] {
  const base = ["-hide_banner", "-loglevel", "error", "-y"];
  if (candidate.backend === "vaapi") {
    const dev = vaapiDevice || LINUX_VAAPI_RENDER_NODES[0];
    return [
      ...base,
      "-vaapi_device", dev,
      "-f", "lavfi", "-i", "color=c=black:s=256x256:d=0.04:r=25",
      "-vf", "format=nv12,hwupload",
      "-c:v", candidate.ffmpegEncoder,
      "-frames:v", "1",
      "-f", "null", "-",
    ];
  }
  const lowLatencyFlags = buildLowLatencyBackendFlags(candidate.backend, 1_500_000);
  return [
    ...base,
    "-f", "lavfi", "-i", "color=c=black:s=256x256:d=0.04:r=25",
    "-pix_fmt", "nv12",
    "-c:v", candidate.ffmpegEncoder,
    ...lowLatencyFlags,
    "-frames:v", "1",
    "-f", "null", "-",
  ];
}

/** Builds low-latency rate-control/preset flags per hardware encoder backend. */
export function buildLowLatencyBackendFlags(backend: HwEncoderBackend, bitrateBps: number): string[] {
  const safeBitrate = Math.max(400_000, Math.min(24_000_000, Math.round(bitrateBps || 2_500_000)));
  const bStr = String(safeBitrate);
  switch (backend) {
    case "nvenc":
      return ["-preset", "p1", "-tune", "ull", "-zerolatency", "1", "-bf", "0", "-b:v", bStr, "-maxrate", bStr];
    case "qsv":
      return ["-preset", "veryfast", "-low_power", "1", "-bf", "0", "-b:v", bStr, "-maxrate", bStr];
    case "amf":
      return ["-usage", "ultralowlatency", "-quality", "speed", "-bf", "0", "-b:v", bStr, "-maxrate", bStr];
    case "vaapi":
      return ["-bf", "0", "-b:v", bStr, "-maxrate", bStr];
  }
}

/**
 * Builds an ffmpeg single-keyframe Annex-B H.264/HEVC capture invocation using a verified
 * Windows (`gdigrab`) or Linux X11 (`x11grab`) hardware encoder. Returns `null` if inputs are unsafe.
 */
export function buildHwCaptureFfmpegArgs(opts: {
  platform: NodeJS.Platform;
  candidate: HwEncoderCandidate;
  vaapiDevice: string | null;
  windowId: string;
  display?: string;
  bounds?: { x: number; y: number; width: number; height: number };
  maxWidth: number;
  showCursor: boolean;
  targetBitrateBps?: number;
}): string[] | null {
  const safeMaxW = Math.max(320, Math.min(3840, Math.round(opts.maxWidth || 1280)));
  const evenScale = `scale='min(iw,${safeMaxW})':-2`;
  const outFmt = opts.candidate.codec === "hevc" ? "hevc" : "h264";
  const backendFlags = buildLowLatencyBackendFlags(opts.candidate.backend, opts.targetBitrateBps ?? 2_500_000);
  const inputArgs: string[] = [];

  if (opts.platform === "win32") {
    inputArgs.push("-f", "gdigrab", "-draw_mouse", opts.showCursor ? "1" : "0");
    if (opts.bounds && opts.bounds.width > 0 && opts.bounds.height > 0 && !opts.windowId.startsWith("screen:")) {
      inputArgs.push(
        "-offset_x", String(Math.round(opts.bounds.x)),
        "-offset_y", String(Math.round(opts.bounds.y)),
        "-video_size", `${Math.max(2, Math.round(opts.bounds.width))}x${Math.max(2, Math.round(opts.bounds.height))}`,
      );
    }
    inputArgs.push("-i", "desktop");
  } else if (opts.platform === "linux") {
    const disp = opts.display?.trim();
    if (!disp) return null;
    inputArgs.push("-f", "x11grab", "-draw_mouse", opts.showCursor ? "1" : "0");
    if (opts.windowId !== "screen:0" && opts.bounds && opts.bounds.width > 0 && opts.bounds.height > 0) {
      inputArgs.push(
        "-video_size", `${Math.max(2, Math.round(opts.bounds.width))}x${Math.max(2, Math.round(opts.bounds.height))}`,
        "-i", `${disp}+${Math.round(opts.bounds.x)},${Math.round(opts.bounds.y)}`,
      );
    } else if (opts.windowId !== "screen:0") {
      inputArgs.push("-window_id", opts.windowId, "-i", disp);
    } else {
      inputArgs.push("-i", disp);
    }
  } else {
    return null;
  }

  const head = ["-nostdin", "-hide_banner", "-loglevel", "error", "-y"];
  if (opts.candidate.backend === "vaapi") {
    const dev = opts.vaapiDevice || LINUX_VAAPI_RENDER_NODES[0];
    return [
      ...head,
      "-vaapi_device", dev,
      ...inputArgs,
      "-frames:v", "1",
      "-vf", `${evenScale},format=nv12,hwupload`,
      "-c:v", opts.candidate.ffmpegEncoder,
      ...backendFlags,
      "-g", "1",
      "-f", outFmt,
      "pipe:1",
    ];
  }
  return [
    ...head,
    ...inputArgs,
    "-frames:v", "1",
    "-vf", `${evenScale},format=nv12`,
    "-c:v", opts.candidate.ffmpegEncoder,
    ...backendFlags,
    "-g", "1",
    "-f", outFmt,
    "pipe:1",
  ];
}

/**
 * Probes Windows/Linux hardware video encoders via `ffmpeg` (`NVENC` / `QSV` / `AMF` / `VAAPI`),
 * verifying each compiled candidate with a 1-frame hardware encode before marking it usable.
 */
export async function probeWinLinuxHardwareEncoders(deps: HwEncoderProbeDeps): Promise<HwEncoderProbeResult> {
  const nowMs = (deps.now ?? Date.now)();
  if ((deps.platform !== "win32" && deps.platform !== "linux") || !deps.hasCmd("ffmpeg")) {
    return { platform: deps.platform, probedAt: nowMs, available: [], vaapiDevice: null, preferredByCodec: {}, failedEncoders: [] };
  }

  const listed = await deps.exec("ffmpeg", ["-hide_banner", "-encoders"], HW_ENCODER_LIST_TIMEOUT_MS, deps.env).catch(() => null);
  if (!listed || listed.code !== 0) {
    return { platform: deps.platform, probedAt: nowMs, available: [], vaapiDevice: null, preferredByCodec: {}, failedEncoders: [] };
  }

  const compiled = parseFfmpegVideoEncoders(listed.stdout.toString("utf8"));
  const vaapiDevice = deps.platform === "linux" ? resolveLinuxVaapiDevice(deps.pathExists, deps.env) : null;
  const available: HwEncoderCandidate[] = [];
  const preferredByCodec: Partial<Record<HwVideoCodec, HwEncoderCandidate>> = {};
  const failedEncoders: string[] = [];

  for (const codec of ["h264", "hevc"] as const) {
    const candidates = getHwEncoderCandidatesForPlatform(deps.platform, codec);
    for (const cand of candidates) {
      if (!compiled.has(cand.ffmpegEncoder)) continue;
      if (cand.backend === "vaapi" && !vaapiDevice) {
        failedEncoders.push(cand.ffmpegEncoder);
        continue;
      }
      const verifyArgs = buildHwEncoderVerifyArgs(cand, vaapiDevice);
      const ok = await deps
        .exec("ffmpeg", verifyArgs, HW_ENCODER_VERIFY_TIMEOUT_MS, deps.env)
        .then((r) => r.code === 0)
        .catch(() => false);
      if (ok) {
        available.push(cand);
        if (!preferredByCodec[codec]) preferredByCodec[codec] = cand;
      } else {
        failedEncoders.push(cand.ffmpegEncoder);
      }
    }
  }

  return {
    platform: deps.platform,
    probedAt: nowMs,
    available,
    vaapiDevice,
    preferredByCodec,
    failedEncoders,
  };
}

/** Selects the highest-priority verified hardware encoder for `preferredCodec` (or `null` to fall back to JPEG). */
export function selectPreferredHardwareEncoder(
  probe: HwEncoderProbeResult | null | undefined,
  preferredCodec?: HwVideoCodec,
): HwEncoderCandidate | null {
  if (!probe || !preferredCodec) return null;
  return probe.preferredByCodec[preferredCodec] ?? null;
}

/** Stateful TTL cache + runtime failure demotion for `OsCaptureDriver` Win/Linux hardware encoding. */
export class WinLinuxHwEncoderRegistry {
  private cached: HwEncoderProbeResult | null = null;
  private inflight: Promise<HwEncoderProbeResult> | null = null;
  private runtimeDisabled = new Set<string>();

  async probe(deps: HwEncoderProbeDeps, force = false): Promise<HwEncoderProbeResult> {
    const nowMs = (deps.now ?? Date.now)();
    if (!force && this.cached && this.cached.platform === deps.platform && nowMs - this.cached.probedAt < HW_ENCODER_PROBE_CACHE_TTL_MS) {
      return this.cached;
    }
    if (!force && this.inflight) return this.inflight;
    this.inflight = probeWinLinuxHardwareEncoders(deps)
      .then((res) => {
        this.cached = res;
        return res;
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  async selectUsable(deps: HwEncoderProbeDeps, codec?: HwVideoCodec): Promise<{ candidate: HwEncoderCandidate; vaapiDevice: string | null } | null> {
    if (!codec || (deps.platform !== "win32" && deps.platform !== "linux")) return null;
    const res = await this.probe(deps);
    for (const cand of res.available) {
      if (cand.codec === codec && !this.runtimeDisabled.has(cand.ffmpegEncoder)) {
        return { candidate: cand, vaapiDevice: res.vaapiDevice };
      }
    }
    return null;
  }

  markRuntimeFailed(ffmpegEncoder: string): void {
    this.runtimeDisabled.add(ffmpegEncoder);
  }

  reset(): void {
    this.cached = null;
    this.inflight = null;
    this.runtimeDisabled.clear();
  }
}

/**
 * Attempts a single hardware-encoded H.264/HEVC Annex-B frame capture on Windows (`gdigrab`)
 * or Linux X11 (`x11grab`). Returns `null` on any probe miss or runtime failure so callers
 * seamlessly fall back to the existing software/JPEG capture chain.
 */
export async function tryCaptureWinLinuxHwVideoFrame(opts: {
  registry: WinLinuxHwEncoderRegistry;
  deps: HwEncoderProbeDeps;
  windowId: string;
  display?: string;
  bounds?: { x: number; y: number; width: number; height: number };
  pid?: number;
  maxWidth: number;
  showCursor: boolean;
  preferredVideoCodec?: HwVideoCodec;
  targetBitrateBps?: number;
  t0: number;
  captureUs: number;
}): Promise<{
  mime: "video/h264" | "video/hevc";
  codec: HwVideoCodec;
  data: "";
  rawBytes: Buffer;
  keyframe: true;
  width: number;
  height: number;
  captureUs: number;
  captureMs: number;
  bounds?: { x: number; y: number; width: number; height: number };
  pid?: number;
  hwEncoder: string;
} | null> {
  if (!opts.preferredVideoCodec) return null;
  const picked = await opts.registry.selectUsable(opts.deps, opts.preferredVideoCodec);
  if (!picked) return null;
  const args = buildHwCaptureFfmpegArgs({
    platform: opts.deps.platform,
    candidate: picked.candidate,
    vaapiDevice: picked.vaapiDevice,
    windowId: opts.windowId,
    display: opts.display,
    bounds: opts.bounds,
    maxWidth: opts.maxWidth,
    showCursor: opts.showCursor,
    targetBitrateBps: opts.targetBitrateBps,
  });
  if (!args) return null;
  const res = await opts.deps.exec("ffmpeg", args, 4_500, opts.deps.env).catch(() => null);
  if (!res || res.code !== 0 || res.stdout.length < 8) {
    opts.registry.markRuntimeFailed(picked.candidate.ffmpegEncoder);
    return null;
  }
  const w = Math.min(opts.maxWidth, opts.bounds?.width || 1280);
  const h = opts.bounds?.width && opts.bounds?.height
    ? Math.max(2, Math.round((w * opts.bounds.height) / opts.bounds.width) & ~1)
    : 720;
  return {
    mime: picked.candidate.codec === "hevc" ? "video/hevc" : "video/h264",
    codec: picked.candidate.codec,
    data: "",
    rawBytes: res.stdout,
    keyframe: true,
    width: w,
    height: h,
    captureUs: opts.captureUs,
    captureMs: Math.max(1, Date.now() - opts.t0),
    bounds: opts.bounds,
    pid: opts.pid,
    hwEncoder: picked.candidate.ffmpegEncoder,
  };
}

