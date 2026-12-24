/**
 * Live host OpenCU runtime status & one-tap upstream update strip for Mobile plugin cards.
 * Uses lazy store/relay imports inside effects so isolated mobile gallery unit tests run
 * without extra native storage stubs while live Expo/RN builds query the connected host.
 */
import { useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { RpcResult } from "@herdr-pocket/protocol";
import type { Palette } from "../theme/tokens";

const MOBILE_CU_STATUS_RPC_TIMEOUT_MS = 12_000;
const MOBILE_CU_INSTALL_RPC_TIMEOUT_MS = 180_000;

function findFirstOnlineHostId(devices: Record<string, { id?: string; kind?: string; online?: boolean } | undefined> | undefined): string | null {
  if (!devices || typeof devices !== "object") return null;
  for (const d of Object.values(devices)) {
    if (d && d.kind === "host" && d.online && typeof d.id === "string" && d.id.trim()) {
      return d.id;
    }
  }
  return null;
}

export function resolveMobileLiveOpenCuVersion(
  cuStatus: Pick<RpcResult<"cu.status">, "version" | "upstream"> | null | undefined,
  fallbackVersion?: string,
): string {
  const live = cuStatus?.version?.trim() || cuStatus?.upstream?.version?.trim();
  return (live || fallbackVersion || "0.9.2").replace(/^v+/i, "");
}

export function formatMobileOpenCuMetaLine(
  fallbackVersion: string,
  cuStatus: Pick<RpcResult<"cu.status">, "installed" | "version" | "upstream" | "runtimeMode"> | null | undefined,
): string {
  if (!cuStatus?.installed) return `官方 · v${fallbackVersion}`;
  const liveVer = resolveMobileLiveOpenCuVersion(cuStatus, fallbackVersion);
  return cuStatus.runtimeMode === "pure-swift"
    ? `OpenCU · v${liveVer} · 原生 Swift 引擎`
    : `OpenCU · v${liveVer}`;
}

export interface MobileOpenCuRuntimePanelProps {
  palette: Palette;
  fallbackVersion?: string;
  cuStatusOverride?: RpcResult<"cu.status"> | null;
  onToast?: (msg: string) => void;
}

export function MobileOpenCuRuntimePanel({
  palette: p,
  fallbackVersion,
  cuStatusOverride,
  onToast,
}: MobileOpenCuRuntimePanelProps) {
  const [hostId, setHostId] = useState<string | null>(null);
  const [fetchedStatus, setFetchedStatus] = useState<RpcResult<"cu.status"> | null>(null);
  const [updating, setUpdating] = useState(false);
  const mountedRef = useRef(true);
  const trackedHostRef = useRef<string | null>(null);

  const fetchHostStatusRef = useRef(async (targetHostId: string) => {
    try {
      const relayMod = await import("../lib/relay");
      const res = await relayMod.call(targetHostId, "cu.status", { includeDevices: false }, MOBILE_CU_STATUS_RPC_TIMEOUT_MS);
      if (mountedRef.current && res && typeof res === "object") {
        setFetchedStatus(res as RpcResult<"cu.status">);
      }
    } catch {
      // Offline host or hermetic test runner without relay/store modules.
    }
  });
  fetchHostStatusRef.current = async (targetHostId: string) => {
    try {
      const relayMod = await import("../lib/relay");
      const res = await relayMod.call(targetHostId, "cu.status", { includeDevices: false }, MOBILE_CU_STATUS_RPC_TIMEOUT_MS);
      if (mountedRef.current && res && typeof res === "object") {
        setFetchedStatus(res as RpcResult<"cu.status">);
      }
    } catch {
      // Offline host or hermetic test runner without relay/store modules.
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    if (cuStatusOverride !== undefined) {
      return () => {
        mountedRef.current = false;
      };
    }
    let unsub: (() => void) | undefined;
    let active = true;
    void (async () => {
      try {
        const storeMod = await import("../lib/store");
        if (!active) return;
        const handleDevices = (devices: Record<string, { id?: string; kind?: string; online?: boolean } | undefined> | undefined) => {
          const nextHostId = findFirstOnlineHostId(devices);
          if (nextHostId === trackedHostRef.current) return;
          trackedHostRef.current = nextHostId;
          if (!mountedRef.current) return;
          setHostId(nextHostId);
          if (nextHostId) void fetchHostStatusRef.current(nextHostId);
        };
        handleDevices(storeMod.useLive?.getState?.()?.devices as Record<string, { id?: string; kind?: string; online?: boolean } | undefined> | undefined);
        const maybeUnsub = storeMod.useLive?.subscribe?.((state: { devices?: Record<string, { id?: string; kind?: string; online?: boolean } | undefined> }) => {
          handleDevices(state?.devices);
        });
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
  }, [cuStatusOverride]);

  const status = cuStatusOverride !== undefined ? cuStatusOverride : fetchedStatus;
  if (!status?.installed) return null;

  const liveVer = resolveMobileLiveOpenCuVersion(status, fallbackVersion);
  const latestVer = status.latestVersion?.trim().replace(/^v+/i, "");
  const showAutoUpdate = status.autoUpdateEnabled !== false && status.source !== "system";
  const showUpdateBtn = Boolean(status.updateAvailable && latestVer);

  const handleUpdate = async () => {
    if (!hostId || updating) return;
    setUpdating(true);
    try {
      const relayMod = await import("../lib/relay");
      const res = await relayMod.call(
        hostId,
        "cu.install",
        { actor: "user", force: true },
        MOBILE_CU_INSTALL_RPC_TIMEOUT_MS,
      );
      onToast?.(res?.ok ? `已更新 OpenCU 至 v${res.version}` : res?.note || "更新 OpenCU 失败");
      await fetchHostStatusRef.current(hostId);
    } catch (e) {
      onToast?.(e instanceof Error ? e.message : "更新 OpenCU 失败");
    } finally {
      if (mountedRef.current) setUpdating(false);
    }
  };

  return (
    <View testID="mobile-opencu-runtime-strip" style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
      <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: 4, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider }}>
        <Text numberOfLines={1} style={{ fontSize: 10.5, fontWeight: "600", color: p.ink }}>
          {`v${liveVer}`}
        </Text>
      </View>
      {status.runtimeMode === "pure-swift" ? (
        <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: 4, backgroundColor: p.accentContainer, borderWidth: 1, borderColor: p.accentBorder }}>
          <Text numberOfLines={1} style={{ fontSize: 10.5, fontWeight: "600", color: p.accentText }}>
            原生 Swift 引擎
          </Text>
        </View>
      ) : null}
      {showAutoUpdate ? (
        <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: 4, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider }}>
          <Text numberOfLines={1} style={{ fontSize: 10.5, color: p.muted }}>
            自动跟随上游最新
          </Text>
        </View>
      ) : null}
      {showUpdateBtn ? (
        <Pressable
          testID="mobile-opencu-update-btn"
          accessibilityRole="button"
          disabled={updating || !hostId}
          onPress={() => void handleUpdate()}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 3,
            paddingHorizontal: 8,
            paddingVertical: 3,
            borderRadius: 5,
            backgroundColor: p.accentContainer,
            borderWidth: 1,
            borderColor: p.accentBorder,
            opacity: updating ? 0.6 : 1,
          }}
        >
          <MaterialCommunityIcons name="download-outline" size={11} color={p.accentText} />
          <Text numberOfLines={1} style={{ fontSize: 10.5, fontWeight: "600", color: p.accentText }}>
            {updating ? "更新中…" : `一键更新至 v${latestVer}`}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
