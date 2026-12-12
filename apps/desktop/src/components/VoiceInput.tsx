import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  AppWindow,
  ExternalLink,
  Keyboard,
  Mic,
  MicOff,
  MousePointer,
  PhoneCall,
  PhoneOff,
  Power,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import { configKeySpec } from "@herdr-pocket/protocol";
import { PocketBadge, PocketButton, PocketIconButton, PocketSelect, PocketSwitch, useToast } from "./PocketUI";
import { XiaoyangOrb, resolveCallMascotMood } from "./MascotAndVendor";
import { VoiceprintModal } from "./VoiceprintModal";
import { VoicePreviewStudio } from "./VoicePreviewStudio";
import { assistantStore, loadAssistant } from "../lib/assistant";
import { detectPlatform } from "../lib/bridge";
import { VOICEPRINT_SENSITIVITY_OPTIONS } from "../lib/voicePresets";
import { decodeAudioFileToPcm16Base64, pullVoiceprintFromRelay, pushVoiceprintToRelay } from "../lib/voiceprintSync";
import {
  cancelVoiceAiDownload,
  defaultVoiceAiDownloadLabel,
  ensureVoiceAiDownloadWatcher,
  isVoiceAiCancelMessage,
  pickVoiceAiState,
  startVoiceAiDownload,
  syncVoiceAiDownloadFromState,
  voiceAiDownloadStore,
} from "../lib/voiceAiDownload";
import {
  native,
  type Permission,
  type PermissionKind,
  type Permissions,
  type VoiceAiConfigPatch,
  type VoiceAiState,
  type VoiceAiTier,
  type VoiceRuntime,
} from "../lib/native";
import { setConfig, useClientConfig } from "../lib/config";
import { isMockServer } from "../lib/mock";
import { settingsStore } from "../lib/store";
import { useWindowHidden } from "../lib/layout";
import { dismissVoiceMessage, hangupVoiceCall, setVoiceMuted, startVoiceCall, voiceCallStore } from "../lib/voiceCall";
import { inputMonitoringCoveredByAccessibility } from "../lib/modifierHotkeyPermission";
import "../styles/btw-slash.css";

const PLATFORM = detectPlatform();
const MAC = PLATFORM === "macos";
const DESKTOP_VOICE = PLATFORM === "macos" || PLATFORM === "windows";

/** "CommandOrControl+Shift+Space" -> "⌘ ⇧ Space" on macOS, "Ctrl + Shift + Space" elsewhere. */
export function prettyHotkey(accel: string | null | undefined): string {
  if (!accel) return "未设置";
  const single = MODIFIER_KEYS.find((m) => m.value === accel);
  if (single) return single.label;
  const parts = accel.split("+");
  if (MAC) {
    const sym: Record<string, string> = { CommandOrControl: "⌘", CmdOrCtrl: "⌘", Command: "⌘", Cmd: "⌘", Super: "⌘", Alt: "⌥", Option: "⌥", Ctrl: "⌃", Control: "⌃", Shift: "⇧" };
    return parts.map((p) => sym[p] ?? p).join(" ");
  }
  const word: Record<string, string> = { CommandOrControl: "Ctrl", CmdOrCtrl: "Ctrl", Control: "Ctrl", Super: "Win", Option: "Alt" };
  return parts.map((p) => word[p] ?? p).join(" + ");
}

/** One modifier tapped alone (voiceInput.hotkey); macOS reads these through Input Monitoring. */
const MODIFIER_KEYS: Array<{ value: string; label: string; mac: boolean; win: boolean }> = [
  { value: "RightOption", label: MAC ? "右 ⌥ Option" : "右 Alt", mac: true, win: false },
  { value: "RightControl", label: MAC ? "右 ⌃ Control" : "右 Ctrl", mac: true, win: true },
  { value: "RightCommand", label: "右 ⌘ Command", mac: true, win: false },
  { value: "RightShift", label: MAC ? "右 ⇧ Shift" : "右 Shift", mac: true, win: true },
  { value: "Fn", label: "Fn（地球仪键）", mac: true, win: false },
];
const DEFAULT_COMBO = "CommandOrControl+Shift+Space";
/** Recommended wake key: right Option on macOS; right Ctrl on Windows (right Alt is AltGr on many layouts). */
const RECOMMENDED_KEY = MAC ? "RightOption" : "RightControl";
const isModifierKey = (v: string | null | undefined) => Boolean(v && MODIFIER_KEYS.some((m) => m.value === v));

/** Builds a Tauri accelerator from a keydown; null until a non-modifier key arrives. */
function acceleratorFrom(e: ReactKeyboardEvent | KeyboardEvent): string | null {
  const mods: string[] = [];
  const primary = MAC ? e.metaKey : e.ctrlKey;
  if (primary) mods.push("CommandOrControl");
  if (MAC && e.ctrlKey) mods.push("Control");
  if (!MAC && e.metaKey) mods.push("Super");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  const code = e.code;
  let key: string | null = null;
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3);
  else if (/^Digit[0-9]$/.test(code)) key = code.slice(5);
  else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) key = code;
  else if (code === "Space") key = "Space";
  else if (["Backquote", "Minus", "Equal", "BracketLeft", "BracketRight", "Backslash", "Semicolon", "Quote", "Comma", "Period", "Slash"].includes(code)) key = code;
  if (!key || !mods.length) return null;
  return [...mods, key].join("+");
}

const PERMISSION_INFO: Record<PermissionKind, { title: string; why: string; how: string }> = {
  microphone: {
    title: "麦克风",
    why: "用于与小羊实时语音通话和本地声纹降噪",
    how: MAC ? "系统设置 › 隐私与安全性 › 麦克风" : "设置 › 隐私和安全性 › 麦克风",
  },
  accessibility: {
    title: "辅助功能",
    why: "跨端远控时向本机注入真实鼠标移动、点击、拖拽与键盘快捷键时需要",
    how: "系统设置 › 隐私与安全性 › 辅助功能",
  },
  inputMonitoring: {
    title: "输入监控",
    why: "使用右 Option、Fn 等单键按一下唤醒小羊时需要；已开启「辅助功能」时可不开",
    how: "系统设置 › 隐私与安全性 › 输入监控",
  },
  keyboard: {
    title: "地球仪键（Fn）",
    why: "避免按 Fn 时误触发系统输入法或表情",
    how: "系统设置 › 键盘 › 按下地球仪键时",
  },
  screenRecording: {
    title: "屏幕录制",
    why: "跨端窗口回传与本机浮窗预览时需要",
    how: "系统设置 › 隐私与安全性 › 屏幕录制",
  },
  fullDiskAccess: {
    title: "完全磁盘访问",
    why: "导入 Safari Cookie 需要",
    how: "系统设置 › 隐私与安全性 › 完全磁盘访问权限",
  },
};

const PERM_LABEL: Record<Permission, { tone: "mint" | "blush" | "warn" | "neutral"; text: string }> = {
  granted: { tone: "mint", text: "已允许" },
  denied: { tone: "blush", text: "待开启" },
  notDetermined: { tone: "blush", text: "待开启" },
  restricted: { tone: "blush", text: "被系统限制" },
  notApplicable: { tone: "neutral", text: "不需要" },
  unknown: { tone: "neutral", text: "未检测" },
};

const DEMO_PERMS: Permissions = {
  platform: MAC ? "macos" : "windows",
  microphone: "granted",
  accessibility: "notApplicable",
  inputMonitoring: "notDetermined",
  screenRecording: MAC ? "notDetermined" : "notApplicable",
  fullDiskAccess: "denied",
  appBundlePath: "/Applications/Herdr Pocket.app",
  notes: [],
};

type MacRepairableKind = "inputMonitoring" | "screenRecording" | "accessibility";
type VisiblePermKind = "screenRecording" | "accessibility" | "microphone" | "inputMonitoring";

function PermissionRowIcon({ kind }: { kind: VisiblePermKind }) {
  if (kind === "screenRecording") return <AppWindow size={16} />;
  if (kind === "accessibility") return <MousePointer size={16} />;
  if (kind === "microphone") return <Mic size={16} />;
  return <Keyboard size={16} />;
}

export function PermissionCards({
  perms,
  onChanged,
  checking,
  singleKey = false,
  scope = "voice",
}: {
  perms: Permissions | null;
  onChanged: () => void;
  checking: boolean;
  /** The hotkey is one modifier tapped alone: Input Monitoring is needed (macOS). */
  singleKey?: boolean;
  /** `voice`: microphone + inputMonitoring; `all`: also includes screenRecording & accessibility in Privacy settings. */
  scope?: "voice" | "all";
}) {
  const toast = useToast();
  const [permsOverride, setPermsOverride] = useState<Permissions | null>(null);
  const [pendingGrant, setPendingGrant] = useState<Partial<Record<MacRepairableKind, boolean>>>({});
  const [resettingKind, setResettingKind] = useState<PermissionKind | null>(null);
  const [relaunching, setRelaunching] = useState(false);

  useEffect(() => {
    setPermsOverride(null);
  }, [perms]);

  const effectivePerms = permsOverride ?? perms ?? (!native.available() ? DEMO_PERMS : null);
  const isMac = effectivePerms?.platform ? effectivePerms.platform === "macos" : MAC;
  const kinds: VisiblePermKind[] = isMac
    ? scope === "all"
      ? ["screenRecording", "accessibility", "microphone", "inputMonitoring"]
      : ["microphone", "inputMonitoring"]
    : ["microphone"];

  useEffect(() => {
    if (!effectivePerms) return;
    setPendingGrant((prev) => {
      let changed = false;
      const next = { ...prev };
      if (
        prev.inputMonitoring &&
        (effectivePerms.inputMonitoring === "granted" || inputMonitoringCoveredByAccessibility(effectivePerms))
      ) {
        delete next.inputMonitoring;
        changed = true;
      }
      if (prev.screenRecording && effectivePerms.screenRecording === "granted") {
        delete next.screenRecording;
        changed = true;
      }
      if (prev.accessibility && effectivePerms.accessibility === "granted") {
        delete next.accessibility;
        changed = true;
      }
      return changed ? next : prev;
    });
  }, [effectivePerms]);

  useEffect(() => {
    if (!native.available()) return;
    return native.onPermissionsChanged((next) => {
      setPermsOverride(next);
      onChanged();
    });
  }, [onChanged]);

  const watchingPending =
    isMac &&
    native.available() &&
    Boolean(pendingGrant.inputMonitoring || pendingGrant.screenRecording || pendingGrant.accessibility);
  useEffect(() => {
    if (!watchingPending) return;
    let alive = true;
    const poll = async (forceRefresh = false) => {
      const next = await native.getPermissions();
      if (!alive || !next) return;
      const grantedNow =
        (pendingGrant.inputMonitoring && next.inputMonitoring === "granted") ||
        (pendingGrant.screenRecording && next.screenRecording === "granted") ||
        (pendingGrant.accessibility && next.accessibility === "granted");
      if (grantedNow) {
        await native.voiceReload().catch(() => false);
      }
      if ((grantedNow || forceRefresh) && alive) {
        onChanged();
      }
    };
    const timer = window.setInterval(() => {
      void poll(false);
    }, 800);
    const onFocus = () => {
      void poll(true);
    };
    window.addEventListener("focus", onFocus);
    return () => {
      alive = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [watchingPending, pendingGrant.accessibility, pendingGrant.inputMonitoring, pendingGrant.screenRecording, onChanged]);

  const handleGrant = async (k: VisiblePermKind, state: Permission) => {
    if (isMac && (k === "inputMonitoring" || k === "screenRecording" || k === "accessibility")) {
      setPendingGrant((prev) => ({ ...prev, [k]: true }));
    }
    if (!native.available()) {
      toast(
        isMac
          ? `演示模式：已在「${PERMISSION_INFO[k].title}」旁打开应用拖拽小窗`
          : "请在桌面客户端中打开系统设置",
      );
      return;
    }
    try {
      if (k === "microphone" && state === "notDetermined") {
        const next = await native.requestPermission(k);
        await native.voiceReload().finally(onChanged);
        if (next.microphone === "granted") return;
      }
      await native.openPermissionSettings(k, true);
      void native.voiceReload().finally(onChanged);
    } catch (e) {
      toast((e as Error).message, true);
    }
  };

  const handleResetMacPermission = async (k: MacRepairableKind) => {
    setResettingKind(k);
    try {
      const next = await native.resetMacPermission(k);
      setPendingGrant((prev) => ({ ...prev, [k]: next[k] !== "granted" }));
      if (!native.available()) {
        setPermsOverride(next);
        toast(`演示模式：已重置「${PERMISSION_INFO[k].title}」权限缓存并重新登记`);
      } else {
        await native.voiceReload().finally(onChanged);
        toast(`已重置「${PERMISSION_INFO[k].title}」权限缓存，请在系统设置中重新开启开关`);
      }
    } catch (e) {
      toast((e as Error).message || "重置权限缓存失败", true);
    } finally {
      setResettingKind(null);
    }
  };

  const handleRelaunch = async () => {
    setRelaunching(true);
    try {
      const restarted = await native.relaunchApp();
      if (!restarted) {
        toast("演示模式无法重启进程；桌面端会立即重启应用使新权限生效");
      }
    } catch (e) {
      toast((e as Error).message || "重启应用失败", true);
    } finally {
      setRelaunching(false);
    }
  };

  return (
    <div className="perm-list" role="list">
      {kinds.map((k) => {
        const info = PERMISSION_INFO[k];
        const state: Permission = (effectivePerms ? effectivePerms[k] : undefined) ?? "unknown";
        if (state === "notApplicable") return null;
        // Accessibility already lets the single-key hotkey work: nothing more to grant here.
        const coveredByAx = k === "inputMonitoring" && inputMonitoringCoveredByAccessibility(effectivePerms);
        const label = coveredByAx ? { tone: "mint" as const, text: "辅助功能已覆盖" } : PERM_LABEL[state];
        const done = state === "granted" || coveredByAx;
        const isMacRepairable = isMac && (k === "inputMonitoring" || k === "screenRecording" || k === "accessibility");
        const showPendingBar = isMacRepairable && !done && Boolean(pendingGrant[k]);
        const optionalCombo = isMac && k === "inputMonitoring" && !singleKey;
        return (
          <div
            key={k}
            role="listitem"
            className={`perm-row${done ? " granted" : state === "denied" || state === "restricted" ? " warn" : ""}${showPendingBar ? " pending" : ""}`}
          >
            <div className="perm-row-main">
              <div className="perm-row-left">
                <span className="perm-row-icon" aria-hidden>
                  <PermissionRowIcon kind={k} />
                </span>
                <div className="perm-row-copy">
                  <div className="perm-row-title-line">
                    <strong className="perm-row-title">{info.title}</strong>
                    {optionalCombo ? <span className="perm-opt-pill">可选（当前为组合键）</span> : null}
                  </div>
                  <div className="perm-row-desc">
                    {coveredByAx ? "单键唤醒已通过「辅助功能」监听按键，无需另外开启" : info.why}
                  </div>
                </div>
              </div>
              <div className="perm-row-side">
                <PocketBadge tone={label.tone}>{label.text}</PocketBadge>
                {!done ? (
                  <div className="perm-row-actions">
                    <PocketButton size="sm" variant="primary" onClick={() => void handleGrant(k, state)}>
                      <ExternalLink size={13} />
                      <span>{isMac ? "去授权" : "去开启"}</span>
                    </PocketButton>
                    {!isMac ? (
                      <PocketButton
                        size="sm"
                        variant="ghost"
                        disabled={checking}
                        onClick={() => void native.voiceReload().finally(onChanged)}
                      >
                        <RefreshCw size={13} />
                        <span>重新检测</span>
                      </PocketButton>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>

            {showPendingBar ? (
              <div className="perm-pending-bar">
                <div className="perm-pending-status">
                  <span className="status-dot breathe" aria-hidden />
                  <span>
                    {k === "inputMonitoring"
                      ? "已在系统设置旁打开应用拖拽小窗，开启后需重启生效…"
                      : "已在系统设置旁打开应用拖拽小窗，开启开关后自动恢复画面…"}
                  </span>
                </div>
                <div className="perm-pending-actions">
                  <PocketButton
                    size="sm"
                    variant="soft"
                    disabled={relaunching}
                    onClick={() => void handleRelaunch()}
                  >
                    <Power size={13} />
                    <span>{relaunching ? "正在重启…" : "重启应用生效"}</span>
                  </PocketButton>
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    disabled={resettingKind === k}
                    onClick={() => void handleResetMacPermission(k)}
                  >
                    <RotateCcw size={13} />
                    <span>{resettingKind === k ? "正在重置…" : "重置权限缓存"}</span>
                  </PocketButton>
                </div>
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export function HotkeyRecorder({ value, onChange, disabled }: { value: string | null; onChange: (v: string) => void; disabled?: boolean }) {
  const [recording, setRecording] = useState(false);
  const boxRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    void native.voiceSetRecordingHotkey(recording);
    if (!recording) return;

    const onWinKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape" || e.key === "Backspace" || e.key === "Delete") {
        setRecording(false);
        return;
      }
      const accel = acceleratorFrom(e);
      if (accel) {
        setRecording(false);
        onChange(accel);
      }
    };
    const onWinPointerDown = (e: PointerEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) {
        setRecording(false);
      }
    };

    window.addEventListener("keydown", onWinKeyDown, true);
    window.addEventListener("pointerdown", onWinPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onWinKeyDown, true);
      window.removeEventListener("pointerdown", onWinPointerDown, true);
      void native.voiceSetRecordingHotkey(false);
    };
  }, [recording, onChange]);

  return (
    <button
      ref={boxRef}
      type="button"
      className={`hotkey-box${recording ? " recording" : ""}`}
      disabled={disabled}
      onClick={() => setRecording((r) => !r)}
      aria-label="录制快捷键"
    >
      <Keyboard size={14} />
      <span className="mono truncate">{recording ? "请按下组合键（需带 ⌘/⌥/Ctrl/Shift，Esc 取消）" : prettyHotkey(value)}</span>
    </button>
  );
}

/** Settings pane body and onboarding step for Xiaoyang voice wake & local DSP (config.json voiceInput.*). */
export function VoiceInputSetup({ compact = false, audioOnly = false }: { compact?: boolean; audioOnly?: boolean }) {
  const toast = useToast();
  const cfg = useClientConfig().voiceInput;
  const server = settingsStore.use((s) => s.server);
  const assistantVoice = assistantStore.use((s) => s.voice);
  const callStatus = voiceCallStore.use((s) => s.status);
  const [perms, setPerms] = useState<Permissions | null>(null);
  const [runtime, setRuntime] = useState<VoiceRuntime | null>(null);
  const [checking, setChecking] = useState(false);
  const [hotkeyNote, setHotkeyNote] = useState<{ error?: boolean; text: string } | null>(null);
  const [aiState, setAiStateRaw] = useState<VoiceAiState | null>(null);
  /** Content-equal native reads keep the current reference, so mirrors never echo (React #185). */
  const setAiState = useCallback((next: VoiceAiState | null) => {
    setAiStateRaw((cur) => pickVoiceAiState(cur, next));
  }, []);
  const [vpModalOpen, setVpModalOpen] = useState(false);
  const refreshingRef = useRef(false);
  const singleKey = isModifierKey(cfg.hotkey);

  const [vpBusy, setVpBusy] = useState(false);
  const vpDownload = voiceAiDownloadStore.use((s) => s);
  const audioImportRef = useRef<HTMLInputElement | null>(null);
  const autoPulledVpRef = useRef(false);

  const refresh = useCallback(async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setChecking(true);
    try {
      const [p, r, ai] = await Promise.all([
        native.getPermissions(),
        native.getVoiceRuntime(),
        native.voiceAiState().catch(() => null),
      ]);
      setPerms(p);
      setRuntime(r);
      if (ai) {
        setAiState(ai);
        syncVoiceAiDownloadFromState(ai);
        const srv = settingsStore.get().server;
        if (!ai.enrolled && srv && !isMockServer(srv) && !autoPulledVpRef.current) {
          autoPulledVpRef.current = true;
          void pullVoiceprintFromRelay()
            .then((restored) => {
              if (restored) {
                setAiState(restored);
                toast("已从云端恢复本人声纹");
              }
            })
            .catch(() => {});
        }
      }
    } finally {
      refreshingRef.current = false;
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    ensureVoiceAiDownloadWatcher();
  }, []);

  // The only store -> view mirror. Nothing mirrors `aiState` back into the store from an effect.
  useEffect(() => {
    if (vpDownload.lastState) setAiState(vpDownload.lastState);
  }, [vpDownload.lastState, setAiState]);

  useEffect(() => {
    void refresh();
    if (server && !isMockServer(server) && !assistantStore.get().loaded) {
      void loadAssistant().catch(() => {});
    }
  }, [refresh, server]);

  useEffect(() => {
    const syncOnReturn = () => {
      void native.voiceReload().finally(refresh);
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") syncOnReturn();
    };
    window.addEventListener("focus", syncOnReturn);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", syncOnReturn);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refresh]);

  useEffect(() => {
    return native.onVoiceAiProgress((ev) => {
      setAiStateRaw((cur) =>
        cur
          ? pickVoiceAiState(cur, {
              ...cur,
              downloading: ev.downloading,
              progress: ev.progress,
              dlLabel: ev.dlLabel ?? null,
              dlError: ev.dlError ?? null,
            })
          : cur,
      );
      if (!ev.downloading && ev.done) {
        void native.voiceAiState().then(setAiState);
      }
    });
  }, []);

  const updateAiConfig = async (patch: VoiceAiConfigPatch) => {
    try {
      const next = await native.voiceAiSetConfig(patch);
      setAiState(next);
    } catch (e) {
      toast((e as Error).message, true);
    }
  };

  const selectAiTier = async (nextTier: VoiceAiTier) => {
    try {
      const next = await native.voiceAiSetConfig({ tier: nextTier });
      setAiState(next);
      syncVoiceAiDownloadFromState(next);
      if (nextTier === "sv" && (!next.svReady || !next.dpdfReady || !next.vadReady || !next.ortReady)) {
        toast("已开始在后台下载灵巧声纹模型");
        setAiState(await startVoiceAiDownload("sv", defaultVoiceAiDownloadLabel("sv", next)));
      } else if (nextTier === "tse" && (!next.svReady || !next.tseReady || !next.dpdfReady || !next.vadReady || !next.ortReady)) {
        toast("已开始在后台下载旗舰声纹分离包");
        setAiState(await startVoiceAiDownload("tse", defaultVoiceAiDownloadLabel("tse", next)));
      }
    } catch (e) {
      const msg = (e as Error).message;
      if (!isVoiceAiCancelMessage(msg)) toast(msg, true);
      void native.voiceAiState().then((st) => {
        setAiState(st);
        syncVoiceAiDownloadFromState(st);
      });
    }
  };

  const handleSyncVoiceprintFromRelay = async () => {
    setVpBusy(true);
    try {
      const restored = await pullVoiceprintFromRelay();
      if (restored) {
        setAiState(restored);
        toast("已从云端同步恢复本人声纹");
      } else {
        toast("云端暂未保存声纹，请先录制或导入一次", true);
      }
    } catch (e) {
      toast((e as Error).message || "云端声纹同步失败", true);
    } finally {
      setVpBusy(false);
    }
  };

  const handleAudioFileSelected = async (file: File | null | undefined) => {
    if (!file || vpBusy) return;
    setVpBusy(true);
    try {
      let current = await native.voiceAiState();
      if (!current.svReady || !current.vadReady || !current.dpdfReady || !current.ortReady) {
        toast("正在后台下载声纹提取模型，完成后自动导入…");
        current = await startVoiceAiDownload("sv", defaultVoiceAiDownloadLabel("sv", current));
        setAiState(current);
      }
      const pcmB64 = await decodeAudioFileToPcm16Base64(file);
      const res = await native.voiceAiEnrollFromPcm(pcmB64);
      setAiState(res.state);
      void pushVoiceprintToRelay().catch(() => {});
      toast(`已从音频提取声纹（${res.seconds.toFixed(1)}s），并同步开启只认我的声音`);
    } catch (e) {
      const msg = (e as Error).message || "音频提取声纹失败";
      if (!isVoiceAiCancelMessage(msg)) toast(msg, true);
    } finally {
      setVpBusy(false);
      if (audioImportRef.current) audioImportRef.current.value = "";
    }
  };

  const set = async (key: string, value: boolean | number | string) => {
    try {
      await setConfig(`voiceInput.${key}`, value);
      if (key === "hotkey" || key === "enabled") void refresh();
    } catch (e) {
      toast((e as Error).message, true);
    }
  };

  /** Asks the native side first (syntax, taken by another app, permission), then saves. */
  const setHotkey = async (value: string) => {
    setHotkeyNote(null);
    const check = await native.checkHotkey(value);
    if (check && !check.ok) {
      setHotkeyNote({ error: true, text: check.error || "这个快捷键用不了，换一个试试。" });
      return;
    }
    await set("hotkey", value);
    const notes = [check?.warning, check?.needsPermission === "inputMonitoring" ? "还需要打开下面的“辅助功能”或“输入监控”权限（任选其一）。" : ""].filter(Boolean);
    setHotkeyNote(notes.length ? { text: notes.join(" ") } : null);
    toast(`唤醒快捷键已设为 ${prettyHotkey(value)}`);
  };

  const supported = runtime ? runtime.supported : null;
  const editable = DESKTOP_VOICE;
  const runtimeProblem = runtime && cfg.enabled ? runtime.error || runtime.lastError : null;
  const fnTip = MAC && cfg.hotkey === "Fn" && perms?.fnKeyAction && perms.fnKeyAction !== "none";
  const keys = MODIFIER_KEYS.filter((m) => (MAC ? m.mac : m.win));
  const callActive = callStatus === "connecting" || callStatus === "ready";
  const realtimeReady = Boolean(assistantVoice || (server && isMockServer(server)));

  return (
    <div className="stack" style={{ gap: compact || audioOnly ? 10 : 4 }}>
      {!audioOnly ? (
        <>
          {compact && runtime?.registered ? (
            <div className="muted">
              在任何应用里按一下 <span className="kbd">{prettyHotkey(cfg.hotkey)}</span> 即可悬浮唤起小羊实时语音通话，再按一次挂断。
            </div>
          ) : null}

      {!DESKTOP_VOICE ? (
        <div className="inline-alert soft">
          <Mic size={16} />
          <span>全局快捷键唤醒小羊目前只支持 macOS 和 Windows 桌面版。</span>
        </div>
      ) : !native.voiceSupported() ? (
        <div className="inline-alert soft">
          <Mic size={16} />
          <span>全局快捷键唤醒小羊需要 Herdr Pocket 桌面版；这里的设置会先保存。</span>
        </div>
      ) : supported === false ? (
        <div className="inline-alert soft">
          <Mic size={16} />
          <span>这台电脑的系统还不支持全局唤醒快捷键。</span>
        </div>
      ) : null}

      <div className="set-row">
        <div className="set-text">
          <div className="set-title">{configKeySpec("voiceInput.enabled")?.label ?? "快捷键唤醒小羊"}</div>
          <div className="set-about">在后台监听全局快捷键，按一下唤起或挂断小羊通话</div>
        </div>
        <PocketSwitch checked={cfg.enabled} disabled={!editable} onCheckedChange={(v) => void set("enabled", v)} label="快捷键唤醒小羊" />
      </div>

      <div className="set-row column-row">
        <div className="set-text">
          <div className="set-title">{configKeySpec("voiceInput.hotkey")?.label ?? "唤醒快捷键"}</div>
          <div className="set-about">
            {MAC ? "推荐单按右 Option（按一下开启对话，再按挂断）" : "推荐单按右 Ctrl（按一下开启对话，再按挂断）"}
            {runtimeProblem ? <span className="err-text"> {runtimeProblem}</span> : null}
            {runtime?.warning && cfg.enabled ? <span className="faint"> {runtime.warning}</span> : null}
            {hotkeyNote ? <span className={hotkeyNote.error ? "err-text" : "faint"}> {hotkeyNote.text}</span> : null}
          </div>
        </div>
        <div className="row wrap" style={{ gap: 8, alignItems: "center" }}>
          <div className="segmented">
            <button
              className={singleKey ? "active" : ""}
              disabled={!editable}
              onClick={() => !singleKey && void setHotkey(RECOMMENDED_KEY)}
            >
              单按一个键
            </button>
            <button
              className={!singleKey ? "active" : ""}
              disabled={!editable}
              onClick={() => singleKey && void setHotkey(DEFAULT_COMBO)}
            >
              组合键
            </button>
          </div>
          {singleKey ? (
            <PocketSelect
              value={cfg.hotkey}
              onValueChange={(v) => void setHotkey(v)}
              options={keys.map((m) => ({ value: m.value, label: m.value === RECOMMENDED_KEY ? `${m.label}（推荐）` : m.label }))}
            />
          ) : (
            <HotkeyRecorder value={cfg.hotkey} disabled={!editable} onChange={(v) => void setHotkey(v)} />
          )}
        </div>
      </div>
      {fnTip ? (
        <div className="inline-alert">
          <span className="grow">用 Fn 键唤醒前，先把“按下地球仪键时”改成“不执行任何操作”，否则按 Fn 会切换输入法或弹出表情。</span>
          <PocketButton
            size="sm"
            variant="soft"
            onClick={() => {
              void native.openPermissionSettings("keyboard", true);
            }}
          >
            去调整设置
          </PocketButton>
        </div>
      ) : null}
        </>
      ) : null}

      {!compact && !audioOnly ? (
        <>
          <div className="set-row">
            <div className="set-text">
              <div className="set-title">{configKeySpec("voiceInput.sounds")?.label ?? "通话提示音"}</div>
              <div className="set-about">接通或出现提示时播放轻柔音效</div>
            </div>
            <PocketSwitch checked={cfg.sounds} disabled={!editable} onCheckedChange={(v) => void set("sounds", v)} label="通话提示音" />
          </div>

          <div className="set-row">
            <div className="set-text">
              <div className="set-title">悬浮小羊通话</div>
              <div className="set-about">
                {callActive
                  ? "正在与小羊实时通话中，可从悬浮胶囊或此处随时挂断"
                  : realtimeReady
                    ? "立即呼出悬浮胶囊并接通小羊实时语音"
                    : "连上中转服务器并开启小羊实时语音模型后可用"}
              </div>
            </div>
            <div className="set-control">
              <PocketButton
                size="sm"
                variant={callActive ? "danger" : "primary"}
                disabled={!callActive && !realtimeReady}
                onClick={() => {
                  if (callActive) {
                    hangupVoiceCall();
                  } else {
                    void startVoiceCall({ showHud: true }).then((err) => {
                      if (err) {
                        toast(err, true);
                        dismissVoiceMessage();
                      }
                    });
                  }
                }}
              >
                {callActive ? <PhoneOff size={14} /> : <PhoneCall size={14} />}
                <span>{callActive ? "挂断通话" : "立即唤起小羊"}</span>
              </PocketButton>
            </div>
          </div>
        </>
      ) : null}

      {!compact && aiState ? (
            <>
              {!audioOnly ? <div className="set-heading">本地音频增强与声纹</div> : null}
              <VoicePreviewStudio aiState={aiState} onStateChange={setAiState} />

              <div className="set-row">
                <div className="set-text">
                  <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                    <span className="set-title">语音降噪与人声增强</span>
                    <PocketBadge tone={aiState.ortReady && aiState.dpdfReady ? "mint" : "warn"}>
                      {aiState.ortReady && aiState.dpdfReady ? "DPDFNet + Silero VAD" : "仅纯 Rust 基础降噪"}
                    </PocketBadge>
                  </div>
                  <div className="set-about">
                    {aiState.ortReady && aiState.dpdfReady
                      ? "本地神经网络实时降噪与频段增强，不上传原始环境音"
                      : "未下载神经降噪模型时仅能过滤微弱底噪，下载 DPDFNet 后可强效抑制背景人声与外放杂音"}
                  </div>
                </div>
                <div className="set-control" style={{ gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  {!aiState.ortReady || !aiState.dpdfReady ? (
                    <PocketButton
                      size="sm"
                      variant="soft"
                      disabled={vpDownload.downloading || aiState.downloading}
                      onClick={() => {
                        toast("已开始在后台下载神经降噪模型（DPDFNet + VAD）");
                        void startVoiceAiDownload("base", defaultVoiceAiDownloadLabel("base", aiState))
                          .then(setAiState)
                          .catch((e) => {
                            const msg = (e as Error).message;
                            if (!isVoiceAiCancelMessage(msg)) toast(msg, true);
                          });
                      }}
                    >
                      {vpDownload.downloading || aiState.downloading ? "后台下载中…" : "下载神经降噪模型"}
                    </PocketButton>
                  ) : null}
                  <PocketSwitch
                    checked={aiState.denoise}
                    onCheckedChange={(v) => void updateAiConfig({ denoise: v })}
                    label="语音降噪与人声增强"
                  />
                </div>
              </div>

              <div className="set-row">
                <div className="set-text">
                  <div className="set-title">人声清晰度增强</div>
                  <div className="set-about">1.5–3.8 kHz 谐波增强与柔和限幅</div>
                </div>
                <div className="set-control">
                  <PocketSwitch
                    checked={aiState.enhanceVocal}
                    onCheckedChange={(v) => void updateAiConfig({ enhanceVocal: v })}
                    label="人声清晰度增强"
                  />
                </div>
              </div>

              {(() => {
                const aiDownloading = vpDownload.downloading || aiState.downloading;
                const aiDlProgress = vpDownload.downloading ? vpDownload.progress : aiState.progress;
                const aiDlPct = Math.round(aiDlProgress * 100);
                const aiDlLabel = vpDownload.label || aiState.dlLabel || "声纹模型";
                const aiDlError = vpDownload.error || aiState.dlError;
                return (
                  <>
              <div className="set-row">
                <div className="set-text">
                  <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                    <span className="set-title">声纹与人声分离档位</span>
                    {aiDownloading ? (
                      <PocketBadge tone="lav" className="mono">
                        后台下载中 {aiDlPct}%
                      </PocketBadge>
                    ) : null}
                  </div>
                  <div className="set-about">
                    {aiDownloading
                      ? `正在后台下载 ${aiDlLabel} · ${aiDlPct}%（离开此页或关闭弹窗仍会继续）`
                      : aiDlError
                        ? aiDlError
                        : aiState.recommendReason || "自动按本机算力匹配声纹模型"}
                  </div>
                  {aiDownloading ? (
                    <div
                      style={{
                        height: 6,
                        marginTop: 6,
                        maxWidth: 320,
                        borderRadius: 999,
                        background: "var(--surface-3)",
                        overflow: "hidden",
                      }}
                    >
                      <div
                        style={{
                          width: `${aiDlPct}%`,
                          height: "100%",
                          borderRadius: 999,
                          background: "var(--primary)",
                          transition: "width 120ms ease",
                        }}
                      />
                    </div>
                  ) : null}
                </div>
                <div className="set-control" style={{ gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <PocketSelect
                    ariaLabel="声纹与人声分离档位"
                    value={aiState.tier}
                    disabled={aiDownloading}
                    onValueChange={(v) => void selectAiTier(v as VoiceAiTier)}
                    options={[
                      {
                        value: "auto",
                        label: "自动推荐",
                        badge:
                          aiState.recommendedTier === "tse"
                            ? "旗舰"
                            : aiState.recommendedTier === "sv"
                              ? "灵巧"
                              : undefined,
                      },
                      { value: "sv", label: "灵巧声纹 · ERes2NetV2", badge: `${aiState.svSizeMb} MB` },
                      { value: "tse", label: "旗舰声纹分离 · VoxLock v2", badge: `${aiState.tseSizeMb} MB` },
                      { value: "denoise", label: "仅降噪与人声增强" },
                    ]}
                  />
                  {aiDownloading ? (
                    <PocketButton
                      size="sm"
                      variant="ghost"
                      onClick={() => void cancelVoiceAiDownload().then(() => native.voiceAiState().then(setAiState))}
                    >
                      取消下载
                    </PocketButton>
                  ) : null}
                </div>
              </div>

              <div className="set-row">
                <div className="set-text">
                  <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                    <span className="set-title">只认我的声音</span>
                    <PocketBadge tone={aiState.enrolled ? (aiState.filter ? "mint" : "neutral") : "neutral"}>
                      {aiState.enrolled
                        ? aiState.filter
                          ? `已开启 · ${aiState.enrollSeconds.toFixed(1)}s`
                          : "已录入"
                        : "未录入"}
                    </PocketBadge>
                    <PocketBadge tone={aiDownloading ? "lav" : aiState.svReady ? "mint" : "neutral"}>
                      {aiDownloading ? `后台下载中 ${aiDlPct}%` : aiState.svReady ? "模型已就绪" : "首次需下载模型"}
                    </PocketBadge>
                  </div>
                  <div className="set-about">
                    {aiDownloading
                      ? `正在后台准备 ${aiDlLabel}（${aiDlPct}%），可随时点右侧查看进度`
                      : aiState.svReady
                        ? "仅保留本人声音，忽略周围旁人说话（模型已永久缓存本机）"
                        : "首次录制或导入音频会在后台下载约 68–210 MB 本地模型，下载一次永久缓存"}
                  </div>
                </div>
                <div className="set-control" style={{ gap: 8, alignItems: "center", flexWrap: "wrap", justifyContent: "flex-end" }}>
                  <input
                    ref={audioImportRef}
                    type="file"
                    accept="audio/*,.wav,.mp3,.m4a,.aac,.flac,.caf,.ogg"
                    style={{ display: "none" }}
                    onChange={(e) => void handleAudioFileSelected(e.target.files?.[0])}
                  />
                  {aiState.enrolled ? (
                    <>
                      <PocketSwitch
                        checked={aiState.filter}
                        onCheckedChange={(v) => void updateAiConfig({ filter: v })}
                        label="只认我的声音"
                      />
                      <PocketSelect
                        aria-label="声纹识别灵敏度"
                        value={String(
                          (
                            VOICEPRINT_SENSITIVITY_OPTIONS.find(
                              (opt) => Math.abs(opt.value - aiState.threshold) < 0.02,
                            ) ?? VOICEPRINT_SENSITIVITY_OPTIONS[1]
                          ).value,
                        )}
                        onValueChange={(v) => void updateAiConfig({ threshold: Number(v) })}
                        options={VOICEPRINT_SENSITIVITY_OPTIONS.map((opt) => ({
                          value: String(opt.value),
                          label: opt.label,
                        }))}
                      />
                    </>
                  ) : null}
                  {server && !isMockServer(server) ? (
                    <PocketButton
                      size="sm"
                      variant="ghost"
                      disabled={vpBusy}
                      onClick={() => void handleSyncVoiceprintFromRelay()}
                    >
                      云端同步
                    </PocketButton>
                  ) : null}
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    disabled={vpBusy || aiDownloading}
                    onClick={() => audioImportRef.current?.click()}
                  >
                    {vpBusy ? "处理中…" : "导入音频"}
                  </PocketButton>
                  <PocketButton
                    size="sm"
                    variant={aiState.enrolled ? "soft" : "primary"}
                    disabled={vpBusy}
                    onClick={() => setVpModalOpen(true)}
                  >
                    {aiDownloading ? `下载进度 ${aiDlPct}%` : aiState.enrolled ? "管理声纹" : "录制声纹"}
                  </PocketButton>
                </div>
              </div>

              {/* Its own labeled row: it used to sit unlabeled beside the filter switch (two identical toggles). */}
              <div className="set-row">
                <div className="set-text">
                  <div className="set-title">未录声纹只认第一个说话人</div>
                  <div className="set-about">暂未录入个人声纹时，自动锁定本次通话的首位说话人</div>
                </div>
                <div className="set-control">
                  <PocketSwitch
                    checked={aiState.firstSpeaker}
                    onCheckedChange={(v) => void updateAiConfig({ firstSpeaker: v })}
                    label="未录声纹只认第一个说话人"
                  />
                </div>
              </div>
                  </>
                );
              })()}

              <VoiceprintModal
                open={vpModalOpen}
                onOpenChange={setVpModalOpen}
                aiState={aiState}
                onStateChange={setAiState}
              />
            </>
      ) : null}

      {!compact && !audioOnly ? (
        <>
          <div className="set-heading">系统权限</div>
          {DESKTOP_VOICE && !perms && native.available() ? <div className="faint">没读到权限状态，按下面的路径手动检查。</div> : null}
          <PermissionCards perms={perms} checking={checking} singleKey={singleKey} onChanged={() => void refresh()} />
        </>
      ) : null}
    </div>
  );
}

function WebVoiceHudLevel() {
  const micLevel = voiceCallStore.use((s) => s.micLevel);
  const outLevel = voiceCallStore.use((s) => s.outLevel);
  const level = Math.max(0, Math.min(1, Math.max(micLevel, outLevel)));
  return (
    <span className="hud-level" aria-hidden>
      <span style={{ transform: `scaleX(${Math.max(0.08, level)})` }} />
    </span>
  );
}

function WebVoiceHud() {
  const hidden = useWindowHidden();
  const status = voiceCallStore.use((s) => s.status);
  const hudShown = voiceCallStore.use((s) => s.hudShown);
  const muted = voiceCallStore.use((s) => s.muted);
  const assistant = voiceCallStore.use((s) => s.assistant);

  if (hidden || !hudShown || status === "idle") return null;

  const label =
    status === "connecting"
      ? "正在接通小羊…"
      : muted && assistant !== "speaking"
        ? "麦克风已静音"
        : assistant === "speaking"
          ? "小羊正在说…"
          : assistant === "thinking"
            ? "小羊在想…"
            : "和小羊通话中";
  const mood = resolveCallMascotMood({ status, assistant, muted });

  return (
    <div className="voice-hud listening" role="status" aria-live="polite">
      <XiaoyangOrb mood={mood} size={28} />
      <span className="truncate">{label}</span>
      <WebVoiceHudLevel />
      <PocketIconButton
        size="sm"
        active={muted}
        tooltip={muted ? "取消静音" : "静音"}
        onClick={() => setVoiceMuted(!muted)}
      >
        {muted ? <MicOff size={14} /> : <Mic size={14} />}
      </PocketIconButton>
      <PocketButton size="sm" variant="danger" onClick={() => hangupVoiceCall()}>
        <PhoneOff size={13} />
        <span>挂断</span>
      </PocketButton>
    </div>
  );
}

/** In-app floating call capsule fallback for web / HarmonyOS builds (suppressed on Tauri desktop). */
export function VoiceHud() {
  if (native.available()) return null;
  return <WebVoiceHud />;
}
