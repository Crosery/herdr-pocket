/**
 * Voice call state for the UI. The audio itself runs natively (modules/pocket-native):
 * here we only start/stop the call and turn its events into captions and a phase
 * the call screen animates.
 */
import { PermissionsAndroid, Platform } from "react-native";
import { makeMutable, withTiming } from "react-native-reanimated";
import { create } from "zustand";
import { PocketNative } from "../../modules/pocket-native";
import { useSettings, VOICEPRINT_MODEL_VERSION } from "./store";
import { loadToken } from "./auth";
import { isMockServer } from "./mockFlag";
import { applog, uploadAppLog } from "./applog";
import { type CallLine, numTurn, shouldWaitForAnswer, upsertCallLine } from "./voiceOrder";

export { VOICEPRINT_MODEL_VERSION };
export { type CallLine, numTurn, shouldWaitForAnswer, upsertCallLine };

export function isVoiceprintLegacy(vp: { modelVersion?: string } | null | undefined): boolean {
  return Boolean(vp && vp.modelVersion !== VOICEPRINT_MODEL_VERSION);
}

export type CallStatus = "idle" | "connecting" | "ready" | "ended";

/** What the call is doing right now; one at a time, in this order of priority. */
export type CallPhase = "connecting" | "speaking" | "thinking" | "muted" | "listening" | "idle";

interface VoiceState {
  status: CallStatus;
  muted: boolean;
  /** Why the last call ended or failed; shown once. */
  message: string | null;
  /** Captions of this call, oldest first. */
  lines: CallLine[];
  speaking: boolean;
  listening: boolean;
  /** The person finished a sentence and the answer has not started yet. */
  waiting: boolean;
  task: { id: string; title: string; status: "running" | "done" | "failed" } | null;
  /** When the call was answered; null until then. */
  startedAt: number | null;
}

const QUIET = { speaking: false, listening: false, waiting: false, task: null, lines: [] as CallLine[] };

export const useVoice = create<VoiceState>()(() => ({
  status: "idle",
  muted: false,
  message: null,
  startedAt: null,
  ...QUIET,
}));

/**
 * Loudness 0..1 of whoever is audible (the assistant while it speaks, otherwise
 * the microphone). Lives outside React so ten updates a second animate on the UI
 * thread without re-rendering the screen.
 */
export const callLevel = makeMutable(0);

export function callPhase(s: Pick<VoiceState, "status" | "speaking" | "task" | "waiting" | "muted" | "listening">): CallPhase {
  if (s.status === "connecting") return "connecting";
  if (s.speaking) return "speaking";
  if (s.task || s.waiting) return "thinking";
  if (s.muted) return "muted";
  if (s.listening) return "listening";
  return "idle";
}

const MAX_LINES = 30;

/** The person's sentence in progress has no turn number yet; it gets one when it ends. */
const OPEN_USER = "u:open";
let waitTimer: ReturnType<typeof setTimeout> | null = null;
let lastOutAt = 0;
let activeUserTurn: number | undefined;
let lastAnsweredTurn = -1;
/** The sentence the person just finished, to tell its late pieces from a new sentence. */
let lastHeard = { text: "", at: 0 };

function resetCallTurnState() {
  activeUserTurn = undefined;
  lastAnsweredTurn = -1;
  lastOutAt = 0;
  lastHeard = { text: "", at: 0 };
}

function noteAnswerTurn(raw: unknown) {
  const t = numTurn(raw);
  if (t !== undefined && t > lastAnsweredTurn) lastAnsweredTurn = t;
}

function setWaiting(on: boolean) {
  if (waitTimer) clearTimeout(waitTimer);
  waitTimer = on ? setTimeout(() => useVoice.setState({ waiting: false }), 20_000) : null;
  useVoice.setState({ waiting: on });
}

/** Turns one call event (MOSS-Live action, or a relay.* one) into state. Exported for the demo and tests. */
export function applyCallEvent(action: string | undefined, d: Record<string, any>): void {
  const text = typeof d.text === "string" ? d.text : "";
  switch (action) {
    case "input.speech.started": {
      const t = numTurn(d.turn);
      if (t !== undefined) activeUserTurn = t;
      setWaiting(false);
      useVoice.setState({ listening: true });
      break;
    }
    case "input.speech.stopped": {
      const t = numTurn(d.turn);
      if (t !== undefined) activeUserTurn = t;
      useVoice.setState({ listening: false });
      break;
    }
    case "input.transcript.updated": {
      if (!text.trim()) break;
      // A piece of the sentence that has just ended can arrive after its end: it is not a new sentence.
      if (Date.now() - lastHeard.at < 2500 && lastHeard.text.startsWith(text.trim())) break;
      const turn = numTurn(d.turn) ?? activeUserTurn;
      useVoice.setState((s) => ({ lines: upsertCallLine(s.lines, { id: OPEN_USER, role: "user", text, final: false, turn }, MAX_LINES) }));
      break;
    }
    case "input.transcript.done":
    case "input.transcript.revised": {
      const turn = numTurn(d.turn) ?? activeUserTurn;
      const id = turn !== undefined ? `u:${turn}` : OPEN_USER;
      useVoice.setState((s) => {
        // The sentence in progress becomes this turn; a later correction replaces the turn's text.
        const rest = action === "input.transcript.done" ? s.lines.filter((l) => l.id !== OPEN_USER) : s.lines;
        return {
          lines: text.trim()
            ? upsertCallLine(rest, { id, role: "user", text, final: true, turn }, MAX_LINES)
            : rest.filter((l) => l.id !== id),
        };
      });
      if (action === "input.transcript.done" && text.trim()) {
        lastHeard = { text: text.trim(), at: Date.now() };
        if (shouldWaitForAnswer(turn, lastAnsweredTurn, useVoice.getState().speaking)) setWaiting(true);
      }
      break;
    }
    case "output.transcript.updated":
    case "output.transcript.done": {
      if (!text.trim()) break;
      noteAnswerTurn(d.turn_id);
      const id = `a:${d.run_id ?? d.turn_id ?? "current"}`;
      const turn = numTurn(d.turn_id);
      useVoice.setState((s) => ({
        lines: upsertCallLine(s.lines, { id, role: "assistant", text, final: action === "output.transcript.done", turn }, MAX_LINES),
      }));
      break;
    }
    case "response.audio.started":
      noteAnswerTurn(d.turn_id);
      setWaiting(false);
      lastOutAt = Date.now();
      useVoice.setState({ speaking: true });
      break;
    case "response.interrupted": {
      // Cut off mid-sentence: keep what was actually said.
      noteAnswerTurn(d.turn_id);
      const id = `a:${d.run_id ?? d.turn_id ?? "current"}`;
      const turn = numTurn(d.turn_id);
      lastOutAt = 0;
      useVoice.setState((s) => ({
        speaking: false,
        lines: text.trim()
          ? upsertCallLine(s.lines, { id, role: "assistant", text: `${text.trim()}…`, final: true, turn }, MAX_LINES)
          : s.lines.map((l) => (l.id === id ? { ...l, final: true } : l)),
      }));
      break;
    }
    case "response.ended":
      noteAnswerTurn(d.turn_id);
      setWaiting(false);
      break;
    case "relay.task":
      useVoice.setState({ task: d.status === "running" ? (d as VoiceState["task"]) : null });
      break;
    case "client.ai_telemetry":
      logAiTelemetry(d);
      break;
    case "call.stats":
      // From the native player when a call ends: how smooth the speech was on this phone.
      applog(
        d.stalls || d.underruns > 0 ? "warn" : "info",
        "voice",
        `call audio: ${d.stalls ?? 0} stalls, ${d.underruns ?? -1} underruns, cushion ${d.target_ms ?? 0}/${d.max_target_ms ?? 0} ms, ${d.stops ?? 0} cut${d.denoise_us != null ? `, denoise ${d.denoise_us} us/hop` : ""}${d.vp_checks != null ? `, vp ${d.vp_passed ?? 0}/${d.vp_blocked ?? 0} (${d.vp_hold_ms ?? 0} ms hold)` : ""}`,
        d,
      );
      void uploadAppLog();
      break;
    case "error":
      applog("warn", "voice", `voice service error ${d.error?.code ?? "unknown"}`);
      useVoice.setState({ message: `语音服务报错：${d.error?.code ?? "未知"}` });
      break;
  }
}

function fmtNum(v: unknown, digits: number): string | null {
  return typeof v === "number" && Number.isFinite(v) ? v.toFixed(digits) : null;
}

function fmtSignedDb(v: unknown): string | null {
  return typeof v === "number" && Number.isFinite(v) ? `${v >= 0 ? "+" : ""}${v.toFixed(1)} dB` : null;
}

function fmtPct(v: unknown): string | null {
  return typeof v === "number" && Number.isFinite(v) ? `${Math.round(v * 100)}%` : null;
}

function logAiTelemetry(d: Record<string, any>): void {
  const stage = typeof d.stage === "string" ? d.stage : "telemetry";
  if (stage === "init") {
    const route = typeof d.route === "string" && d.route ? d.route : "default";
    const hasDenoise = d.denoise_enabled !== false && d.denoise !== false && d.denoise_model !== "off" && d.denoise_model !== "none";
    const hasTse = Boolean(d.tse_enabled ?? d.tse ?? (Array.isArray(d.models) && d.models.some((m: unknown) => /voxlock|tse/i.test(String(m)))));
    const hasSv = Boolean(d.sv_enabled ?? d.sv ?? (Array.isArray(d.models) && d.models.some((m: unknown) => /eres2net|sv|speaker/i.test(String(m)))));
    const hasVad = d.vad_enabled !== false && (hasSv || hasTse || Boolean(d.vad_enabled) || (Array.isArray(d.models) && d.models.some((m: unknown) => /vad|silero/i.test(String(m)))));
    const models = [hasDenoise && "DPDFNet", hasTse && "VoxLock TSE", hasSv && "ERes2NetV2-zh", hasVad && "Silero VAD"].filter(Boolean).join(" + ") || "raw mic";
    const parts = [`ai init [${route}]: ${models}`];
    const enrollMs = fmtNum(d.enroll_ms, 0);
    if (enrollMs !== null) parts.push(`enroll ${enrollMs} ms`);
    const thr = fmtNum(d.threshold, 2);
    if (thr !== null) parts.push(`thr ${thr}`);
    const protos = d.prototypes_count ?? d.prototypes;
    if (typeof protos === "number") parts.push(`protos ${protos}`);
    applog("info", "voice.ai", parts.join(", "), d);
    return;
  }

  if (stage === "utterance") {
    const verdict = d.pass === false ? "mute" : "pass";
    const kind = typeof d.kind === "string" && d.kind && d.kind !== verdict ? `(${d.kind})` : "";
    const parts = [`ai utterance ${verdict}${kind}`];
    const sv = fmtNum(d.sv_score, 2);
    if (sv !== null) {
      const hasBreak = d.sv_raw != null || d.sv_proto != null || d.sv_sess != null;
      const sub = hasBreak ? ` (raw ${fmtNum(d.sv_raw, 2) ?? "-"}/proto ${fmtNum(d.sv_proto, 2) ?? "-"}/sess ${fmtNum(d.sv_sess, 2) ?? "-"})` : "";
      parts.push(`sv ${sv}${sub}`);
    }
    const atten = fmtSignedDb(d.tse_atten_db);
    if (atten !== null) parts.push(`tse ${atten}`);
    if (d.raw_dbfs != null || d.enh_dbfs != null) {
      parts.push(`${fmtNum(d.raw_dbfs, 1) ?? "-"}->${fmtNum(d.enh_dbfs, 1) ?? "-"} dBFS`);
    }
    const svMs = fmtNum(d.sv_ms, 0);
    if (svMs !== null) parts.push(`sv_ms ${svMs} ms`);
    const usedMs = fmtNum(d.used_ms, 0);
    if (usedMs !== null) parts.push(`used ${usedMs} ms`);
    if (Number(d.tse_overruns) > 0) parts.push(`overruns ${d.tse_overruns}`);
    const warn = Number(d.tse_overruns) > 0 || Number(d.sv_ms) > 250;
    applog(warn ? "warn" : "info", "voice.ai", parts.join(", "), d);
    return;
  }

  if (stage === "periodic") {
    const parts = [
      `ai stream: frames ${d.frames_in ?? 0}/${d.frames_out ?? 0}`,
      `gap_max ${fmtNum(d.ws_gap_max_ms, 0) ?? 0} ms`,
      `dpdf ${fmtNum(d.dpdf_us_avg, 0) ?? 0} us`,
      `tse ${fmtNum(d.tse_ms_avg, 1) ?? "0.0"} ms (rtf ${fmtNum(d.tse_rtf, 2) ?? "0.00"})`,
      `speech ${fmtPct(d.vad_speech_ratio) ?? "0%"}`,
    ];
    const gated = fmtPct(d.gated_ratio);
    if (gated !== null) parts.push(`gated ${gated}`);
    if (Number(d.tse_overruns) > 0) parts.push(`overruns ${d.tse_overruns}`);
    const warn = Number(d.ws_gap_max_ms) > 120 || Number(d.tse_rtf) > 0.85 || Number(d.tse_overruns) > 0;
    applog(warn ? "warn" : "info", "voice.ai", parts.join(", "), d);
    return;
  }

  if (stage === "summary") {
    const route = typeof d.route === "string" && d.route ? ` [${d.route}]` : "";
    const parts = [`ai summary${route}`];
    const durMs = d.duration_ms ?? d.call_ms;
    if (typeof durMs === "number" && Number.isFinite(durMs)) parts.push(`${(durMs / 1000).toFixed(1)}s`);
    if (d.frames_in != null || d.frames_out != null) parts.push(`frames ${d.frames_in ?? 0}/${d.frames_out ?? 0}`);
    const gapMax = fmtNum(d.ws_gap_max_ms, 0);
    if (gapMax !== null) parts.push(`gap_max ${gapMax} ms`);
    const dpdfUs = fmtNum(d.dpdf_us_avg, 0);
    if (dpdfUs !== null) parts.push(`dpdf ${dpdfUs} us`);
    if (d.tse_ms_avg != null || d.tse_rtf != null) {
      parts.push(`tse ${fmtNum(d.tse_ms_avg, 1) ?? "-"} ms (rtf ${fmtNum(d.tse_rtf, 2) ?? "-"})`);
    }
    const svChecks = d.sv_checks ?? d.vp_checks;
    if (svChecks != null) {
      parts.push(`sv ${d.sv_passed ?? d.vp_passed ?? 0}/${svChecks} pass`);
    }
    const speech = fmtPct(d.vad_speech_ratio);
    if (speech !== null) parts.push(`speech ${speech}`);
    if (Number(d.tse_overruns) > 0) parts.push(`overruns ${d.tse_overruns}`);
    if (d.tse_bypassed) parts.push("tse_bypassed");
    const warn = Number(d.ws_gap_max_ms) > 120 || Number(d.tse_rtf) > 0.85 || Number(d.tse_overruns) > 0 || Boolean(d.tse_bypassed);
    applog(warn ? "warn" : "info", "voice.ai", parts.join(", "), d);
    void uploadAppLog();
    return;
  }

  applog("info", "voice.ai", `ai ${stage}`, d);
}

/** Loudness from the native side, ten times a second. Also decides when the assistant has really stopped being heard. */
export function applyCallLevel(mic: number, out: number): void {
  const now = Date.now();
  if (out > 0.012) lastOutAt = now;
  const s = useVoice.getState();
  // Speech has short gaps between words; only a real pause counts as having stopped.
  const audible = now - lastOutAt < 450;
  if (audible !== s.speaking && s.status === "ready") useVoice.setState({ speaking: audible });
  const level = audible ? out : s.muted ? 0 : mic;
  callLevel.value = withTiming(Math.min(1, Math.max(0, level)), { duration: 110 });
}

export const voiceSupported = !!PocketNative;
export const voiceprintSupported = !!PocketNative?.voiceState;

/** Keeps native call preprocessing settings in sync with this phone's saved settings. */
export function syncNativeVoice(): void {
  if (!PocketNative?.setVoiceSettings) return;
  const s = useSettings.getState();
  PocketNative.setVoiceSettings(s.voiceDenoise, s.voiceFilter, s.voiceThreshold);
  PocketNative.setVoiceMode?.(s.voiceTier, s.voiceFirstSpeaker);
  if (s.voiceprint?.modelVersion === VOICEPRINT_MODEL_VERSION) {
    PocketNative.setVoiceprint?.(s.voiceprint.embedding);
    PocketNative.setVoiceprintMeta?.(s.voiceprint.prototypes ?? null, s.voiceprint.modelVersion);
  } else {
    // Incompatible legacy CAM++ voiceprint (or none): clear native embedding so it never poisons ERes2NetV2 cosine checks.
    PocketNative.setVoiceprint?.(null);
    PocketNative.setVoiceprintMeta?.(null, null);
  }
}

let wired = false;
function wire() {
  if (wired || !PocketNative) return;
  wired = true;
  PocketNative.addListener("onCall", (e) => {
    if (e.state !== useVoice.getState().status) applog(e.state === "ended" && e.message ? "warn" : "info", "voice", `call ${e.state}${e.message ? `: ${e.message}` : ""}`);
    if (e.state === "ended") {
      setWaiting(false);
      resetCallTurnState();
      callLevel.value = 0;
      useVoice.setState({ status: "ended", message: e.message ?? null, muted: false, startedAt: null, ...QUIET });
      void uploadAppLog();
    } else {
      useVoice.setState((s) => ({
        status: e.state,
        startedAt: e.state === "ready" ? (s.startedAt ?? Date.now()) : s.startedAt,
        ...(e.muted !== undefined ? { muted: e.muted } : {}),
      }));
    }
  });
  PocketNative.addListener("onLevel", (e) => applyCallLevel(e.mic, e.out));
  PocketNative.addListener("onCallEvent", ({ json }) => {
    let m: { action?: string; data?: Record<string, any> };
    try {
      m = JSON.parse(json);
    } catch {
      return;
    }
    applyCallEvent(m.action, m.data ?? {});
  });
  // A call can outlive the screen (it runs in the background service).
  const s = PocketNative.callState();
  if (s.active) useVoice.setState({ status: "ready", muted: s.muted, startedAt: Date.now() });
}
wire();

/** Asks for the microphone: Android through PermissionsAndroid, iOS through the native module (the system dialog shows the app.json wording). */
export async function micAllowed(): Promise<boolean> {
  if (Platform.OS === "ios") return (await PocketNative?.requestMicrophone?.().catch(() => false)) ?? false;
  const granted = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO, {
    title: "用麦克风和助理说话",
    message: "通话时把你的声音发给助理，挂断后就停止。",
    buttonPositive: "允许",
  });
  return granted === PermissionsAndroid.RESULTS.GRANTED;
}

/** Starts a call; resolves with an error message when it cannot. */
export async function startCall(): Promise<string | null> {
  const server = useSettings.getState().server;
  if (isMockServer(server)) {
    startDemoCall();
    return null;
  }
  if (!PocketNative || (Platform.OS !== "android" && Platform.OS !== "ios")) return "这个版本的 App 还不支持语音，装一下新版";
  if (Platform.OS === "ios" && !PocketNative.requestMicrophone) return "这个版本的 App 还不支持语音，装一下新版";
  if (!server) return "还没连上服务器";
  if (!(await micAllowed())) return "没有麦克风权限，没法语音。可以在系统设置里打开";
  const token = await loadToken();
  if (!token) return "这台手机还没配对";
  syncNativeVoice();
  setWaiting(false);
  resetCallTurnState();
  useVoice.setState({ status: "connecting", message: null, muted: false, startedAt: null, ...QUIET });
  PocketNative.startCall(server, token);
  return null;
}

export function hangup() {
  if (demo) {
    stopDemoCall("挂断了");
    return;
  }
  PocketNative?.hangup();
}

export function toggleMute() {
  const next = !useVoice.getState().muted;
  useVoice.setState({ muted: next });
  if (!demo) PocketNative?.setMuted(next);
}

export function dismissCallMessage() {
  useVoice.setState({ message: null, status: "idle" });
}

// ---------------------------------------------------------------------------
// Demo call: no microphone and no server, a short scripted conversation so the
// call screen can be seen (and checked) in demo mode.
// ---------------------------------------------------------------------------

let demo: { timers: ReturnType<typeof setTimeout>[]; ticker: ReturnType<typeof setInterval> } | null = null;

const DEMO_SCRIPT: { who: "user" | "assistant"; text: string; task?: string; notice?: boolean }[] = [
  { who: "assistant", text: "哎，我在。" },
  { who: "user", text: "帮我看看谁跑完了" },
  { who: "assistant", text: "迁移脚本跑完了，测试全过。登录页那个还在等你点确认。", task: "谁跑完了" },
  { who: "user", text: "登录页那个它在问什么" },
  { who: "assistant", text: "它想删掉旧的样式文件，问你同不同意。", task: "登录页在问什么" },
  // Nobody asked: an agent finished meanwhile and the assistant brings it up.
  { who: "assistant", text: "对了，刚才又有一个跑完了，测试全过，没有要你处理的。", notice: true },
];

function startDemoCall() {
  stopDemoCall(null);
  resetCallTurnState();
  useVoice.setState({ status: "connecting", message: null, muted: false, startedAt: null, ...QUIET });
  const timers: ReturnType<typeof setTimeout>[] = [];
  const at = (ms: number, fn: () => void) => timers.push(setTimeout(fn, ms));
  let mic = 0;
  let out = 0;
  // Loudness that rises and falls like syllables.
  const ticker = setInterval(() => {
    const wobble = 0.35 + 0.65 * Math.abs(Math.sin(Date.now() / 140) * Math.sin(Date.now() / 370));
    applyCallLevel(mic * wobble, out * wobble);
  }, 100);
  demo = { timers, ticker };
  let t = 900;
  at(t, () => useVoice.setState({ status: "ready", startedAt: Date.now() }));
  t += 500;
  DEMO_SCRIPT.forEach((line, i) => {
    const chars = [...line.text];
    const spoken = 400 + chars.length * 170;
    if (line.who === "user") {
      at(t, () => {
        mic = 0.7;
        applyCallEvent("input.speech.started", {});
      });
      chars.forEach((_, n) => at(t + (n * spoken) / chars.length, () => applyCallEvent("input.transcript.updated", { text: chars.slice(0, n + 1).join("") })));
      t += spoken;
      at(t, () => {
        mic = 0;
        applyCallEvent("input.speech.stopped", {});
        applyCallEvent("input.transcript.done", { text: line.text, turn: i });
      });
      t += 500;
    } else {
      if (line.task) {
        const task = { id: `demo-${i}`, title: line.task, status: "running" };
        at(t, () => applyCallEvent("relay.task", task));
        t += 2600;
        at(t, () => applyCallEvent("relay.task", { ...task, status: "done" }));
      }
      if (line.notice) {
        t += 2500;
        at(t, () => { void import("./mock").then((m) => m.mockAssistant.notice("done")); });
        t += 600;
      }
      at(t, () => {
        out = 0.8;
        applyCallEvent("response.audio.started", { run_id: `demo-${i}` });
      });
      chars.forEach((_, n) => at(t + (n * spoken) / chars.length, () => applyCallEvent("output.transcript.updated", { text: chars.slice(0, n + 1).join(""), run_id: `demo-${i}` })));
      t += spoken;
      at(t, () => {
        out = 0;
        applyCallEvent("output.transcript.done", { text: line.text, run_id: `demo-${i}` });
        applyCallEvent("response.ended", { run_id: `demo-${i}` });
      });
      t += 1400;
    }
  });
}

function stopDemoCall(message: string | null) {
  if (!demo) return;
  for (const t of demo.timers) clearTimeout(t);
  clearInterval(demo.ticker);
  demo = null;
  setWaiting(false);
  resetCallTurnState();
  callLevel.value = 0;
  // Same as a real call: "ended" shows the reason once, then the screen goes back to idle.
  useVoice.setState({ status: message ? "ended" : "idle", message, muted: false, startedAt: null, ...QUIET });
}
