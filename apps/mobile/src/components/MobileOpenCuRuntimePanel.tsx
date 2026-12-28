/**
 * Zero-burden live host OpenCU runtime panel for Mobile plugin cards.
 * Uses lazy store/relay/rows imports inside effects so isolated mobile unit tests run
 * without extra native stubs while live Expo/RN builds query the connected host.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, View, type ViewStyle } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { Palette } from "../theme/tokens";
import {
  MOBILE_OPENCU_CLI_SNIPPETS,
  MOBILE_WINDOW_MOVE_CONSENT_SCOPE_SUBTITLE,
  createMobileCuStatusRefreshCoalescer,
  dispatchMobileSetWindowMoveConsent,
  formatMobileOpenCuMetaLine,
  resolveMobileLiveOpenCuVersion,
  resolveMobileOpenCuCapabilities,
  resolveMobileOpenCuPrimaryAction,
  resolveMobileWindowMoveConsentState,
  type MobileOpenCuStatusLike,
} from "../lib/mobileOpenCuUiHelper";

export { formatMobileOpenCuMetaLine, resolveMobileLiveOpenCuVersion };

const MOBILE_CU_STATUS_RPC_TIMEOUT_MS = 12_000;
const MOBILE_CU_INSTALL_RPC_TIMEOUT_MS = 180_000;
const MOBILE_CU_TOGGLE_RPC_TIMEOUT_MS = 15_000;

type MobileToggleComponent = (props: { value: boolean; onChange: (v: boolean) => void; disabled?: boolean; label: string }) => ReactNode;
type RawRpcCallFn = (to: string, method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;

const mobileCuFollowUpCoalescer = createMobileCuStatusRefreshCoalescer<MobileOpenCuStatusLike>();
let cachedToggleComp: MobileToggleComponent | null = null;

function findFirstOnlineHostId(
  devices: Record<string, { id?: string; kind?: string; online?: boolean } | undefined> | undefined,
): string | null {
  if (!devices || typeof devices !== "object") return null;
  for (const d of Object.values(devices)) {
    if (d && d.kind === "host" && d.online && typeof d.id === "string" && d.id.trim()) return d.id;
  }
  return null;
}

export interface MobileOpenCuRuntimePanelProps {
  palette: Palette;
  fallbackVersion?: string;
  cuStatusOverride?: MobileOpenCuStatusLike | null;
  hostIdOverride?: string | null;
  onToast?: (msg: string) => void;
}

export function MobileOpenCuRuntimePanel({
  palette: p,
  fallbackVersion,
  cuStatusOverride,
  hostIdOverride,
  onToast,
}: MobileOpenCuRuntimePanelProps) {
  const [hostId, setHostId] = useState<string | null>(hostIdOverride ?? null);
  const [fetchedStatus, setFetchedStatus] = useState<MobileOpenCuStatusLike | null>(null);
  const [busyAction, setBusyAction] = useState<"update" | "enable" | "repair" | "consent" | null>(null);
  const [localConsentOverride, setLocalConsentOverride] = useState<boolean | undefined>(undefined);
  const [consentNotice, setConsentNotice] = useState<string | null>(null);
  const [advancedCliOpen, setAdvancedCliOpen] = useState(false);
  const [ToggleComp, setToggleComp] = useState<MobileToggleComponent | null>(() => cachedToggleComp);
  const mountedRef = useRef(true);
  const trackedHostRef = useRef<string | null>(null);
  const effectiveHostId = hostIdOverride !== undefined ? hostIdOverride : hostId;

  const scheduleCoalescedFollowUp = async (targetHostId: string) => {
    const fresh = await mobileCuFollowUpCoalescer.runForceRefresh(targetHostId, async () => {
      const relayMod = await import("../lib/relay");
      const rawCall = relayMod.call as unknown as RawRpcCallFn;
      const res = await rawCall(
        targetHostId,
        "cu.status",
        { includeDevices: false, forceRefresh: true },
        MOBILE_CU_STATUS_RPC_TIMEOUT_MS,
      );
      return res && typeof res === "object" ? (res as MobileOpenCuStatusLike) : null;
    });
    if (!mountedRef.current || trackedHostRef.current !== targetHostId) return;
    if (fresh) {
      setFetchedStatus(fresh);
    } else {
      setFetchedStatus((prev) => (prev?.refreshing ? { ...prev, refreshing: false } : prev));
    }
  };

  const fetchHostStatusRef = useRef(async (_targetHostId: string) => {});
  fetchHostStatusRef.current = async (targetHostId: string) => {
    try {
      const relayMod = await import("../lib/relay");
      const res = await relayMod.call(targetHostId, "cu.status", { includeDevices: false }, MOBILE_CU_STATUS_RPC_TIMEOUT_MS);
      if (mountedRef.current && res && typeof res === "object") {
        const next = res as MobileOpenCuStatusLike;
        setFetchedStatus(next);
        if (next.refreshing === true) {
          void scheduleCoalescedFollowUp(targetHostId);
        }
      }
    } catch {
      // Offline host or hermetic test runner without relay/store modules.
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    if (!cachedToggleComp) {
      void import("./rows")
        .then((mod) => {
          if (typeof mod?.Toggle === "function") {
            cachedToggleComp = mod.Toggle as MobileToggleComponent;
            if (mountedRef.current) setToggleComp(() => cachedToggleComp);
          }
        })
        .catch(() => {});
    }
    if (cuStatusOverride !== undefined) {
      return () => {
        mountedRef.current = false;
      };
    }
    if (hostIdOverride !== undefined) {
      trackedHostRef.current = hostIdOverride;
      setHostId(hostIdOverride);
      setLocalConsentOverride(undefined);
      setConsentNotice(null);
      if (hostIdOverride) {
        void fetchHostStatusRef.current(hostIdOverride);
      } else {
        setFetchedStatus(null);
      }
      return () => {
        mountedRef.current = false;
        trackedHostRef.current = null;
      };
    }
    let unsub: (() => void) | undefined;
    let active = true;
    void (async () => {
      try {
        const storeMod = await import("../lib/store");
        if (!active) return;
        const handleDevices = (
          devices: Record<string, { id?: string; kind?: string; online?: boolean } | undefined> | undefined,
        ) => {
          const nextHostId = findFirstOnlineHostId(devices);
          if (nextHostId === trackedHostRef.current) return;
          trackedHostRef.current = nextHostId;
          if (!mountedRef.current) return;
          setHostId(nextHostId);
          setLocalConsentOverride(undefined);
          setConsentNotice(null);
          if (nextHostId) {
            void fetchHostStatusRef.current(nextHostId);
          } else {
            setFetchedStatus(null);
          }
        };
        handleDevices(
          storeMod.useLive?.getState?.()?.devices as
            | Record<string, { id?: string; kind?: string; online?: boolean } | undefined>
            | undefined,
        );
        const maybeUnsub = storeMod.useLive?.subscribe?.(
          (state: { devices?: Record<string, { id?: string; kind?: string; online?: boolean } | undefined> }) => {
            handleDevices(state?.devices);
          },
        );
        if (typeof maybeUnsub === "function") {
          if (active) unsub = maybeUnsub;
          else maybeUnsub();
        }
      } catch {
        // Isolated mobile gallery unit test without live store stub.
      }
    })();
    return () => {
      active = false;
      mountedRef.current = false;
      trackedHostRef.current = null;
      unsub?.();
    };
  }, [cuStatusOverride, hostIdOverride]);

  const status = cuStatusOverride !== undefined ? cuStatusOverride : fetchedStatus;
  if (!status) return null;

  const liveVer = resolveMobileLiveOpenCuVersion(status, fallbackVersion);
  const showAutoUpdate = status.installed && status.autoUpdateEnabled !== false && status.source !== "system";
  const caps = resolveMobileOpenCuCapabilities(status);
  const primary = resolveMobileOpenCuPrimaryAction(status);
  const consentState = resolveMobileWindowMoveConsentState(status, localConsentOverride);

  const handleEnableAndReady = async () => {
    if (!effectiveHostId || busyAction !== null) return;
    setBusyAction("enable");
    try {
      const relayMod = await import("../lib/relay");
      await relayMod.call(effectiveHostId, "cu.setEnabled", { enabled: true, actor: "user" }, MOBILE_CU_TOGGLE_RPC_TIMEOUT_MS);
      if (!status.installed) {
        const res = await relayMod.call(effectiveHostId, "cu.install", { actor: "user" }, MOBILE_CU_INSTALL_RPC_TIMEOUT_MS);
        onToast?.(res?.ok ? `已开启并就绪 OpenCU v${res.version}` : res?.note || "开启 OpenCU 失败");
      } else {
        onToast?.("已开启本地桌面操控");
      }
      await fetchHostStatusRef.current(effectiveHostId);
    } catch (e) {
      onToast?.(e instanceof Error ? e.message : "开启 OpenCU 失败");
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleRepairOrUpdate = async () => {
    if (!effectiveHostId || busyAction !== null) return;
    setBusyAction(primary.updateLabel ? "update" : "repair");
    try {
      const relayMod = await import("../lib/relay");
      if (primary.repairIntent === "setup") {
        const res = await relayMod.call(
          effectiveHostId,
          "cu.setup",
          { actor: "user", action: "all", openSettings: true },
          MOBILE_CU_TOGGLE_RPC_TIMEOUT_MS,
        );
        onToast?.(res?.note || (res?.ok ? "已启动权限修复向导" : "修复失败"));
      } else {
        const res = await relayMod.call(effectiveHostId, "cu.install", { actor: "user", force: true }, MOBILE_CU_INSTALL_RPC_TIMEOUT_MS);
        onToast?.(res?.ok ? `已更新 OpenCU 至 v${res.version}` : res?.note || "修复 OpenCU 失败");
      }
      await fetchHostStatusRef.current(effectiveHostId);
    } catch (e) {
      onToast?.(e instanceof Error ? e.message : "更新 OpenCU 失败");
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleToggleWindowMoveConsent = async (next: boolean) => {
    if (busyAction !== null) return;
    setBusyAction("consent");
    try {
      const relayMod = await import("../lib/relay");
      const res = await dispatchMobileSetWindowMoveConsent({
        hostId: effectiveHostId,
        windowMoveConsentAlways: next,
        callRpc: relayMod.call as unknown as RawRpcCallFn,
      });
      if (!mountedRef.current) return;
      setConsentNotice(res.notice);
      onToast?.(res.notice);
      if (res.ok && typeof res.windowMoveConsentAlways === "boolean") {
        setLocalConsentOverride(res.windowMoveConsentAlways);
        if (effectiveHostId) void fetchHostStatusRef.current(effectiveHostId);
      }
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const pillBox = (bg: string, border: string): ViewStyle => ({
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    backgroundColor: bg,
    borderWidth: 0.5,
    borderColor: border,
  });
  const ctaBtnStyle = (disabled: boolean, pressed = false): ViewStyle => ({
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minHeight: 32,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    backgroundColor: p.primary,
    opacity: disabled ? 0.52 : pressed ? 0.8 : 1,
  });

  const switchDisabled = busyAction !== null || !effectiveHostId;
  const primaryBusy = busyAction === "enable" || busyAction === "repair" || busyAction === "update";

  return (
    <View testID="mobile-opencu-runtime-strip" style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        {primary.ctaKind === "ready" ? (
          <View
            testID="mobile-opencu-ready-badge"
            style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, backgroundColor: p.mintContainer }}
          >
            <MaterialCommunityIcons name="check-circle-outline" size={12} color={p.mint} />
            <Text numberOfLines={1} style={{ fontSize: 11, fontWeight: "700", color: p.mint }}>已就绪</Text>
          </View>
        ) : primary.ctaKind === "enable_and_ready" ? (
          <Pressable
            testID="mobile-opencu-primary-cta"
            accessibilityRole="button"
            disabled={primaryBusy || !effectiveHostId}
            onPress={() => void handleEnableAndReady()}
            style={({ pressed }) => ctaBtnStyle(primaryBusy || !effectiveHostId, pressed)}
          >
            <MaterialCommunityIcons name="flash-outline" size={12} color={p.onPrimary} />
            <Text numberOfLines={1} style={{ fontSize: 11, fontWeight: "700", color: p.onPrimary }}>
              {busyAction === "enable" ? "正在就绪…" : primary.ctaLabel}
            </Text>
          </Pressable>
        ) : (
          <Pressable
            testID={primary.updateLabel ? "mobile-opencu-update-btn" : "mobile-opencu-primary-cta"}
            accessibilityRole="button"
            disabled={primaryBusy || !effectiveHostId}
            onPress={() => void handleRepairOrUpdate()}
            style={({ pressed }) => ctaBtnStyle(primaryBusy || !effectiveHostId, pressed)}
          >
            <MaterialCommunityIcons name={primary.updateLabel ? "download-outline" : "wrench-outline"} size={12} color={p.onPrimary} />
            <Text numberOfLines={1} style={{ fontSize: 11, fontWeight: "700", color: p.onPrimary }}>
              {busyAction === "update"
                ? "更新中…"
                : busyAction === "repair"
                  ? "修复中…"
                  : primary.updateLabel
                    ? `${primary.ctaLabel} · ${primary.updateLabel}`
                    : primary.ctaLabel}
            </Text>
          </Pressable>
        )}
        {caps.refreshing ? (
          <View testID="mobile-opencu-refreshing-badge" style={pillBox(p.skyContainer, p.skyContainer)}>
            <Text numberOfLines={1} style={{ fontSize: 10.5, fontWeight: "600", color: p.sky }}>刷新中…</Text>
          </View>
        ) : null}
      </View>

      {primary.diagnosisHint ? <Text style={{ fontSize: 11, lineHeight: 16, color: p.muted }}>{primary.diagnosisHint}</Text> : null}

      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
        {status.installed ? (
          <View style={pillBox(p.surface2, p.divider)}>
            <Text numberOfLines={1} style={{ fontSize: 10.5, fontWeight: "600", color: p.ink }}>{`v${liveVer}`}</Text>
          </View>
        ) : null}
        <View testID="mobile-opencu-engine-pill" style={pillBox(status.installed ? p.mintContainer : p.surface2, status.installed ? p.mintContainer : p.divider)}>
          <Text numberOfLines={1} style={{ fontSize: 10.5, fontWeight: "600", color: status.installed ? p.mint : p.muted }}>{caps.engineLabel}</Text>
        </View>
        {status.installed && status.runtimeMode === "pure-swift" ? (
          <View style={pillBox(p.accentContainer, p.accentBorder)}>
            <Text numberOfLines={1} style={{ fontSize: 10.5, fontWeight: "600", color: p.accentText }}>原生 Swift 引擎</Text>
          </View>
        ) : null}
        <View testID="mobile-opencu-vision-ocr-pill" style={pillBox(caps.visionOcrReady ? p.mintContainer : p.surface2, caps.visionOcrReady ? p.mintContainer : p.divider)}>
          <Text numberOfLines={1} style={{ fontSize: 10.5, fontWeight: "600", color: caps.visionOcrReady ? p.mint : p.muted }}>{caps.visionOcrLabel}</Text>
        </View>
        <View testID="mobile-opencu-virtual-desktop-pill" style={pillBox(caps.virtualDesktopReady ? p.mintContainer : p.surface2, caps.virtualDesktopReady ? p.mintContainer : p.divider)}>
          <Text numberOfLines={1} style={{ fontSize: 10.5, fontWeight: "600", color: caps.virtualDesktopReady ? p.mint : p.muted }}>{caps.virtualDesktopLabel}</Text>
        </View>
        {showAutoUpdate ? (
          <View style={pillBox(p.surface2, p.divider)}>
            <Text numberOfLines={1} style={{ fontSize: 10.5, color: p.muted }}>自动跟随上游最新</Text>
          </View>
        ) : null}
      </View>

      <View
        testID="mobile-opencu-window-move-consent-row"
        style={{ paddingHorizontal: 12, paddingVertical: 10, borderRadius: 12, backgroundColor: p.surface2, borderWidth: 0.5, borderColor: p.divider, gap: 6 }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
          <View style={{ flex: 1, gap: 2 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <Text style={{ fontSize: 12, fontWeight: "600", color: p.ink }}>自动记住允许窗口移入助理桌面</Text>
              <Text testID="mobile-opencu-window-move-consent-state" style={{ fontSize: 10.5, color: consentState.state === "enabled" ? p.mint : p.faint }}>
                {consentState.statusLabel}
              </Text>
            </View>
            <Text style={{ fontSize: 10.5, lineHeight: 15, color: p.muted }}>{MOBILE_WINDOW_MOVE_CONSENT_SCOPE_SUBTITLE}</Text>
          </View>
          {ToggleComp ? (
            <View testID="mobile-opencu-window-move-consent-switch">
              <ToggleComp value={consentState.checked} disabled={switchDisabled} label="自动记住允许窗口移入助理桌面" onChange={(next) => void handleToggleWindowMoveConsent(next)} />
            </View>
          ) : (
            <Pressable
              testID="mobile-opencu-window-move-consent-switch"
              accessibilityRole="switch"
              accessibilityLabel="自动记住允许窗口移入助理桌面"
              accessibilityState={{ checked: consentState.checked, disabled: switchDisabled }}
              disabled={switchDisabled}
              onPress={() => void handleToggleWindowMoveConsent(!consentState.checked)}
              style={{
                width: 44,
                height: 26,
                borderRadius: 13,
                padding: 3,
                justifyContent: "center",
                backgroundColor: consentState.checked ? p.primary : p.dark ? p.surface3 : p.divider,
                opacity: switchDisabled ? 0.5 : 1,
              }}
            >
              <View style={{ width: 20, height: 20, borderRadius: 10, backgroundColor: consentState.checked ? p.onPrimary : p.surface, alignSelf: consentState.checked ? "flex-end" : "flex-start" }} />
            </Pressable>
          )}
        </View>
        {consentNotice ? (
          <Text testID="mobile-opencu-window-move-consent-notice" style={{ fontSize: 10.5, lineHeight: 15, color: p.muted }}>{consentNotice}</Text>
        ) : null}
      </View>

      <View>
        <Pressable
          testID="mobile-opencu-advanced-cli-toggle"
          accessibilityRole="button"
          accessibilityState={{ expanded: advancedCliOpen }}
          onPress={() => setAdvancedCliOpen((v) => !v)}
          style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", justifyContent: "space-between", minHeight: 34, paddingVertical: 4, opacity: pressed ? 0.65 : 1 })}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
            <MaterialCommunityIcons name="console-line" size={13} color={p.muted} />
            <Text style={{ fontSize: 11.5, fontWeight: "600", color: p.muted }}>高级命令行</Text>
          </View>
          <MaterialCommunityIcons name={advancedCliOpen ? "chevron-up" : "chevron-down"} size={15} color={p.muted} />
        </Pressable>
        {advancedCliOpen ? (
          <View testID="mobile-opencu-advanced-cli-body" style={{ marginTop: 4, padding: 10, borderRadius: 12, backgroundColor: p.surface2, borderWidth: 0.5, borderColor: p.divider, gap: 6 }}>
            {MOBILE_OPENCU_CLI_SNIPPETS.map((snippet) => (
              <View key={snippet.id} style={{ gap: 2 }}>
                <Text style={{ fontSize: 10.5, color: p.muted }}>{snippet.label}</Text>
                <Text style={{ fontSize: 11, color: p.ink }}>{snippet.command}</Text>
              </View>
            ))}
          </View>
        ) : null}
      </View>
    </View>
  );
}
