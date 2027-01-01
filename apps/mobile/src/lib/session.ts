import { Platform } from "react-native";
import { runMobileDeliverySignOutCleanups } from "./mobileDeliveryGuard";
import { pairDevice, normalizeServer, revokeDevice, startLink, stopLink, RelayError } from "./relay";
import { pairingMustRestartLink } from "./linkRestart";
import { clearToken, loadToken, saveToken } from "./auth";
import { isMockServer } from "./mockFlag";
import { useSettings } from "./store";

/** The phone's own model name, so several phones are tellable apart in the device list. */
export function defaultDeviceName(): string {
  // iOS does not tell apps the model's name: only whether it is a phone or a pad.
  if (Platform.OS === "ios") return (Platform.constants as { interfaceIdiom?: string }).interfaceIdiom === "pad" ? "我的 iPad" : "我的 iPhone";
  const c = Platform.constants as { Model?: string; Brand?: string };
  const model = c.Model?.trim();
  if (!model) return "我的安卓手机";
  const brand = c.Brand?.trim();
  const named = brand && !model.toLowerCase().includes(brand.toLowerCase()) ? `${brand} ${model}` : model;
  return named.slice(0, 40);
}

/** This phone's current registration on a real relay, if it has one. */
async function currentRegistration(): Promise<{ server: string; token: string; deviceId: string } | null> {
  const { server, deviceId } = useSettings.getState();
  if (!server || !deviceId || isMockServer(server)) return null;
  const token = await loadToken();
  return token ? { server, token, deviceId } : null;
}

/** Best effort: the relay forgets a registration this phone no longer uses. */
function forget(reg: { server: string; token: string; deviceId: string } | null): Promise<void> {
  if (!reg) return Promise.resolve();
  // Never keep the person waiting on this: an unreachable relay just leaves the old entry to be removed by hand.
  return Promise.race([
    revokeDevice(reg.server, reg.token, reg.deviceId).catch(() => undefined),
    new Promise<void>((r) => setTimeout(r, 4000)),
  ]);
}

/** Exchange a pair code for a device token and remember the server. */
export async function completePairing(serverInput: string, code: string, name: string): Promise<void> {
  const server = normalizeServer(serverInput);
  if (!server) throw new RelayError("bad_request", "先填一下服务器地址");
  if (!code.trim()) throw new RelayError("bad_request", "配对码不能为空");
  const previous = await currentRegistration();
  const res = await pairDevice(server, code, name.trim() || defaultDeviceName(), Platform.OS, previous?.server === server ? previous.token : undefined);
  const { server: linkedServer, deviceId: linkedDevice } = useSettings.getState();
  const restart = pairingMustRestartLink({ server: linkedServer, deviceId: linkedDevice }, { server, deviceId: res.device.id });
  const { getMobileServerProfilesManager } = await import("./mobileServerProfileRuntime");
  const profiles = getMobileServerProfilesManager();
  if (previous) {
    await profiles.archiveProfile({
      server: previous.server,
      deviceId: previous.deviceId,
      deviceName: useSettings.getState().deviceName,
      token: previous.token,
    }).catch(() => undefined);
  }
  // Close the old socket first, so revoking the old registration is not read as "授权失效".
  stopLink();
  await saveToken(res.token);
  useSettings.getState().set({
    server,
    deviceId: res.device.id,
    deviceName: res.device.name,
    ...(isMockServer(server) ? {} : { lastServer: server }),
  });
  if (!isMockServer(server)) {
    await profiles.archiveProfile({ server, deviceId: res.device.id, deviceName: res.device.name, token: res.token }).catch(() => undefined);
  }
  // Same server and device id: useRelayLink sees no change, so open the new token's link here.
  if (restart) startLink(server, isMockServer(server) ? "mock-token" : res.token);
  // Only revoke when re-pairing the SAME server with a new deviceId; switching to a different server preserves old server registration for 1-tap return.
  if (previous && previous.server === server && previous.deviceId !== res.device.id) void forget(previous);
}

export async function signOut(): Promise<void> {
  const previous = await currentRegistration();
  stopLink();
  runMobileDeliverySignOutCleanups();
  if (previous) {
    const { getMobileServerProfilesManager } = await import("./mobileServerProfileRuntime");
    await getMobileServerProfilesManager().removeProfile(previous.server, { allowActive: true }).catch(() => undefined);
  }
  await forget(previous);
  await clearToken();
  useSettings.getState().signOut();
}

/**
 * The invite this phone's own scanner just read. Scanning is a clear intent, so the pair
 * screen connects at once; a link opened from elsewhere asks first when the phone is
 * already connected, so a stray link cannot move it to another server.
 */
let scannedInvite: string | null = null;
export function markScannedInvite(server: string, code: string): void {
  scannedInvite = `${server} ${code}`;
}
export function takeScannedInvite(server: string, code: string): boolean {
  const hit = scannedInvite === `${server} ${code}`;
  scannedInvite = null;
  return hit;
}

import { createMobileFilePreviewTrace, formatMobilePreviewRouteBadge } from "./mobileFilePreviewTelemetry";

/**
 * RPC timeout (ms) for `agent.setModel`: live TUI model switching under heavy host load
 * includes prompt clear, slash dispatch, progressive screen polling, and picker navigation.
 */
export const AGENT_SET_MODEL_RPC_TIMEOUT_MS = 30_000;
/** Calm non-error notice shown when `agent.setModel` timed out and terminal state is still being reconciled. */
export const MODEL_SWITCH_TIMEOUT_PENDING_NOTICE = "切换指令已发出，正在核对终端状态";
/** Bounded automatic retry base delays (ms) when mobile cold-start `session.events` hits a transient error. */
export const MOBILE_COLD_START_EVENTS_RETRY_DELAYS_MS = [800, 1_800, 3_500] as const;
/** Maximum jitter (ms) added to mobile cold-start `session.events` auto-retry delays. */
export const MOBILE_COLD_START_EVENTS_RETRY_JITTER_MS = 400;

const MOBILE_MODEL_SWITCH_TIMEOUT_RE = /\btimed?\s*out\b|\btimeout\b|\bdeadline\b|\baborterror\b|请求超时|超时|没有及时回应/i;
const MOBILE_TRANSIENT_EVENTS_ERROR_RE =
  /\btimed?\s*out\b|\btimeout\b|\bdeadline\b|\baborterror\b|\beconnreset\b|\beconnrefused\b|\bfetch\s+failed\b|\bnetwork\b|(?::\s*5\d\d(?:\s|$)|\bHTTP\s+5\d\d\b)|请求超时|超时|没有及时回应/i;
const MOBILE_COOLDOWN_EVENTS_ERROR_RE = /\buniflo\s+events\s+cooldown\b|\bevents\s+cooldown\b/i;
const MOBILE_MODEL_EFFORT_SUFFIX_RE = /^(.+)-(minimal|low|medium|high|xhigh|max)$/i;

/** True when a mobile `agent.setModel` RPC failure represents a transport/RPC timeout. */
export function isMobileModelSwitchTimeoutError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === "string") return MOBILE_MODEL_SWITCH_TIMEOUT_RE.test(err);
  if (typeof err !== "object") return false;
  const rec = err as { code?: unknown; name?: unknown; message?: unknown };
  const code = typeof rec.code === "string" ? rec.code.trim().toLowerCase() : "";
  const name = typeof rec.name === "string" ? rec.name.trim() : "";
  const msg = typeof rec.message === "string" ? rec.message : "";
  return code === "timeout" || name === "TimeoutError" || name === "AbortError" || MOBILE_MODEL_SWITCH_TIMEOUT_RE.test(msg);
}

function normMobileModel(raw: string | undefined): string {
  return (raw ?? "").trim().toLowerCase();
}

function mobileModelLeaf(id: string): string {
  const slash = id.lastIndexOf("/");
  return slash >= 0 ? id.slice(slash + 1) : id;
}

/** True when an observed `agent.models` snapshot already matches the requested model/thinking switch. */
export function doesMobileObservedModelMatchTarget(
  requested: { modelId?: string; thinkingLevel?: string },
  observed: { currentModel?: string; currentThinking?: string } | null | undefined,
): boolean {
  if (!observed) return false;
  const wantModel = normMobileModel(requested.modelId);
  const wantThinking = normMobileModel(requested.thinkingLevel);
  if (!wantModel && !wantThinking) return false;
  const obsModel = normMobileModel(observed.currentModel);
  const foldedModelMatch = Boolean(wantModel && wantThinking && obsModel && reqEquals(`${wantModel}-${wantThinking}`, obsModel));
  if (wantModel && !foldedModelMatch) {
    if (!obsModel || !reqEquals(wantModel, obsModel)) return false;
  }
  if (wantThinking) {
    const explicit = normMobileModel(observed.currentThinking);
    const inferred = MOBILE_MODEL_EFFORT_SUFFIX_RE.exec(obsModel)?.[2]?.toLowerCase() ?? "";
    if ((explicit || inferred) !== wantThinking) return false;
  }
  return true;
}

function canonicalMobileComparable(raw: string): string {
  return raw
    .trim()
    .replace(/\s*\[[0-9.]+[km]\]/gi, "")
    .replace(/:(?:off|none|auto|minimal|low|medium|high|xhigh|max|ultra|persistent)$/i, "")
    .replace(/-(?:off|none|auto)$/i, "")
    .replace(/(?<=\d)\.(?=\d)/g, "-")
    .toLowerCase();
}

function reqEquals(wantModel: string, obsModel: string): boolean {
  const req = canonicalMobileComparable(wantModel);
  const obs = canonicalMobileComparable(obsModel);
  if (!req || !obs) return false;
  if (req === obs) return true;
  if (!req.includes("/") || !obs.includes("/")) {
    return mobileModelLeaf(req) === mobileModelLeaf(obs);
  }
  return false;
}

export type MobileModelSwitchTimeoutReconcileResult<T extends { currentModel?: string; currentThinking?: string }> =
  | { outcome: "confirmed"; observed: T }
  | { outcome: "pending"; notice: string; observed?: T };

/**
 * Performs a read-only `agent.models` refresh check when mobile `agent.setModel` times out.
 * Returns `"confirmed"` when the terminal already moved to the target selection; otherwise
 * returns a calm pending notice instead of alarming the user with a hard failure.
 */
export async function reconcileMobileModelSwitchAfterTimeout<
  T extends { currentModel?: string; currentThinking?: string },
>(opts: {
  requested: { modelId?: string; thinkingLevel?: string };
  fetchModels: () => Promise<T | null | undefined>;
}): Promise<MobileModelSwitchTimeoutReconcileResult<T>> {
  try {
    const observed = await opts.fetchModels();
    if (observed && doesMobileObservedModelMatchTarget(opts.requested, observed)) {
      return { outcome: "confirmed", observed };
    }
    return {
      outcome: "pending",
      notice: MODEL_SWITCH_TIMEOUT_PENDING_NOTICE,
      ...(observed ? { observed } : {}),
    };
  } catch {
    return {
      outcome: "pending",
      notice: MODEL_SWITCH_TIMEOUT_PENDING_NOTICE,
    };
  }
}

/** True when mobile cold-start `session.events` should perform a bounded jittered auto-retry. */
export function shouldAutoRetryMobileColdStartEvents(
  failureCount: number,
  err: unknown,
  hasRenderedRows: boolean,
): boolean {
  if (hasRenderedRows) return false;
  if (failureCount < 0 || failureCount >= MOBILE_COLD_START_EVENTS_RETRY_DELAYS_MS.length) return false;
  if (!err) return false;
  const msg = typeof err === "string" ? err : typeof err === "object" && err && "message" in err ? String((err as { message?: unknown }).message ?? "") : "";
  const code = typeof err === "object" && err && "code" in err ? String((err as { code?: unknown }).code ?? "").toLowerCase() : "";
  if (code === "uniflo_cooldown" || code === "cooldown" || MOBILE_COOLDOWN_EVENTS_ERROR_RE.test(msg)) return false;
  return code === "timeout" || MOBILE_TRANSIENT_EVENTS_ERROR_RE.test(msg);
}

/** Computes bounded jittered retry delay (ms) for mobile cold-start `session.events`. */
export function computeMobileEventsRetryDelayMs(
  attemptIndex: number,
  random: () => number = Math.random,
): number {
  const clampedIdx = Math.min(
    MOBILE_COLD_START_EVENTS_RETRY_DELAYS_MS.length - 1,
    Math.max(0, attemptIndex),
  );
  const base = MOBILE_COLD_START_EVENTS_RETRY_DELAYS_MS[clampedIdx]!;
  const frac = Math.min(1, Math.max(0, random()));
  return base + Math.floor(frac * MOBILE_COLD_START_EVENTS_RETRY_JITTER_MS);
}

export {
  MOBILE_DIRECT_VS_RELAY_RTT_MIN_FLOOR_MS,
  MOBILE_DIRECT_VS_RELAY_RTT_MULTIPLIER,
  MOBILE_FAST_BIND_RETRY_DELAYS_MS,
  MobileSessionCatchupTracker,
  computeMobileFastBindRetryDelayMs,
  shouldMobileFailoverDirectSessionToRelay,
  type MobileCatchupPage,
  type MobileCatchupVerdict,
  type MobileSessionCursor,
} from "./sessionSyncHelpers";

/** Relay messages are already written for people; only fill in when there is none. */
export function friendlyError(e: unknown): string {
  if (e instanceof RelayError) return e.message || "出了点小问题，再试一次吧";
  return e instanceof Error ? e.message : "出了点小问题，再试一次吧";
}

export default { createMobileFilePreviewTrace, formatMobilePreviewRouteBadge };
