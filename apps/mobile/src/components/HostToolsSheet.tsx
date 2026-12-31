import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { Text } from "react-native-paper";
import {
  supportsGuardedUpdates,
  type Device,
  type HostToolId,
  type HostTools,
  type ToolUpdateJobSnapshot,
} from "@herdr-pocket/protocol";
import { call, currentLinkLifetime, suspendHostPortalStreams } from "../lib/relay";
import { friendlyError } from "../lib/session";
import { relTime } from "../lib/format";
import {
  DISPLAY_TOOLS,
  computeHostToolUpdates,
  createHostToolSession,
  formatMobileHostdError,
  isHostdRestartLocked,
  isMobileLegacyBusyError,
  isToolDeferred,
  newerToolVersion,
  pendingToolMessage,
  pickNewerVersion,
} from "../lib/hostTools";
import { useLive, useSettings } from "../lib/store";
import { currentVersion } from "../lib/update";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";
import { PocketButton, PocketSheet, PocketSpinner } from "./pocket";
import { Toggle } from "./rows";
import { Card } from "./ui";

const PLATFORM_LABEL: Record<string, string> = {
  darwin: "macOS", macos: "macOS",
  linux: "Linux",
  win32: "Windows", windows: "Windows",
};

export function HostToolsSheet({
  visible,
  host,
  onDismiss,
}: {
  visible: boolean;
  host?: Device | null;
  onDismiss: () => void;
}) {
  if (!visible) return null;
  return <HostToolsSheetInner host={host} onDismiss={onDismiss} />;
}

function HostToolsSheetInner({
  host,
  onDismiss,
}: {
  host?: Device | null;
  onDismiss: () => void;
}) {
  const p = usePalette();
  const devices = useLive((s) => s.devices);
  const hostList = useMemo(
    () =>
      Object.values(devices)
        .filter((d) => d.kind === "host")
        .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name)),
    [devices],
  );
  const [pickedId, setPickedId] = useState<string>("");
  const activeHost = host ? devices[host.id] ?? host : hostList.find((h) => h.id === pickedId) ?? hostList[0] ?? null;
  const link = currentLinkLifetime();
  const sub = activeHost
    ? `${activeHost.name} · ${PLATFORM_LABEL[activeHost.platform ?? ""] ?? activeHost.platform ?? "未知平台"}${activeHost.online ? " · 在线" : " · 离线"}`
    : undefined;

  return (
    <PocketSheet visible onDismiss={onDismiss} title="电脑组件版本与更新" sub={sub} maxHeight="90%">
      {!host && hostList.length > 1 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.sm }}>
          {hostList.map((h) => {
            const selected = h.id === activeHost?.id;
            return (
              <Pressable
                key={h.id}
                onPress={() => setPickedId(h.id)}
                style={{
                  paddingHorizontal: space.md,
                  paddingVertical: 8,
                  borderRadius: radius.pill,
                  backgroundColor: selected ? p.primary : p.surface,
                  borderWidth: 1,
                  borderColor: selected ? p.primary : p.divider,
                }}
              >
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: selected ? p.onPrimary : p.ink }}>
                  {h.name}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}

      {!activeHost ? (
        <Card style={{ padding: space.lg }}>
          <Text style={{ color: p.muted, fontSize: 14 }}>还没有已配对的电脑设备。</Text>
        </Card>
      ) : (
        <HostToolPanel
          key={`${link.generation}/${activeHost.id}`}
          activeHost={activeHost}
          link={link.signal}
          selectHost={host ? undefined : setPickedId}
        />
      )}
    </PocketSheet>
  );
}

// A change of computer or viewer registration remounts this panel. Network blips preserve its job.
function HostToolPanel({ activeHost, link, selectHost }: {
  activeHost: Device;
  link: AbortSignal;
  selectHost?: (id: string) => void;
}) {
  const p = usePalette();
  const { id: hostId, online } = activeHost;
  const updateReleaseVersion = useSettings((s) => s.updateRelease?.version);
  const [tools, setTools] = useState<HostTools | null>(null);
  const [hostVersion, setHostVersion] = useState<string>("");
  const [checking, setChecking] = useState(false);
  const [togglingAuto, setTogglingAuto] = useState(false);
  const [recoveringLegacy, setRecoveringLegacy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [job, setJob] = useState<ToolUpdateJobSnapshot | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const sessionRef = useRef<ReturnType<typeof createHostToolSession> | null>(null);

  useLayoutEffect(() => {
    const session = createHostToolSession(hostId, link, call, suspendHostPortalStreams);
    sessionRef.current = session;
    return () => {
      session.close();
      sessionRef.current = null;
    };
  }, [hostId, link]);

  const loadHost = useCallback((refresh = false) => {
    const session = sessionRef.current;
    if (!session || session.closed || session.updating) return;
    return session.load(refresh).then(
      (info) => {
        if (!info || session.closed) return;
        setError(null);
        setTools(info.tools);
        setHostVersion(info.hostVersion);
        setChecking(false);
      },
      (err) => {
        if (session.closed) return;
        setError(friendlyError(err));
        setChecking(false);
      },
    );
  }, []);

  useEffect(() => {
    if (online) void loadHost();
  }, [online, loadHost]);

  const refreshHost = () => {
    setNote(null);
    setUpdateError(null);
    setChecking(true);
    void loadHost(true);
  };

  const runUpdate = async (
    targets: HostToolId[],
    batch = false,
    force = !batch,
    suspendPortalDuringUpdate = false,
  ) => {
    const session = sessionRef.current;
    if (!online || !session || session.closed || session.updating) return;
    // Hold the selected computer even if it goes offline and the list reorders during restart.
    selectHost?.(hostId);
    setError(null);
    setUpdateError(null);
    setNote(null);
    setChecking(false);
    const fromVersion = hostVersion || activeHost.version || "";
    setJob({
      jobId: "pending",
      running: true,
      targets,
      completed: [],
      current: targets[0],
      tools: tools ?? {},
      hostVersion: fromVersion,
      startedAt: Date.now(),
    });
    const outcome = await session.update({
      batch,
      force,
      suspendPortalDuringUpdate,
      tools: tools ?? undefined,
      targets,
      fromVersion,
      onProgress: (snap, restarting) => {
        if (session.closed) return;
        setJob({ ...snap, running: true, current: restarting ? "hostd" : snap.current });
        if (restarting) setNote("正在等待后台重连并核验重启结果…");
      },
    });
    if (!outcome || session.closed) return;
    const { snapshot } = outcome;
    // Only the final summary is authoritative. The last running snapshot may predate a rollback.
    setJob(null);
    if (outcome.status === "failed" || outcome.status === "unsupported") {
      setNote(null);
      setUpdateError(formatMobileHostdError(outcome.message, fromVersion));
      void loadHost();
      return;
    }
    if (snapshot) {
      setTools(snapshot.tools);
      setHostVersion(snapshot.hostVersion);
    }
    setNote(outcome.message);
  };

  const handleCloseSpacesAndRetryLegacy = async () => {
    const session = sessionRef.current;
    if (!online || !session || session.closed || recoveringLegacy || isJobRunning) return;
    setRecoveringLegacy(true);
    setUpdateError(null);
    setNote(null);
    try {
      const res = await session.closeIdleBrowserSpacesForLegacyUpgrade();
      if (session.closed) return;
      if (res.error) {
        setUpdateError(`清理空闲浏览器空间失败：${res.error}`);
        return;
      }
      if (res.skippedActiveCount > 0 && res.closedCount === 0) {
        setUpdateError(`该电脑仍有 ${res.skippedActiveCount} 个运行中的浏览器空间，请等待完成后重试`);
        return;
      }
      setNote(
        res.closedCount > 0
          ? `已暂停预览并关闭 ${res.closedCount} 个空闲浏览器空间，正在重试升级…`
          : "已暂停预览并准备重试升级…",
      );
      await runUpdate(["hostd"], false, true, true);
    } finally {
      setRecoveringLegacy(false);
    }
  };

  const handleToggleAutoUpdate = async (next: boolean) => {
    const session = sessionRef.current;
    if (!online || !session || session.closed || togglingAuto) return;
    setTogglingAuto(true);
    setUpdateError(null);
    setNote(null);
    try {
      const res = await session.setAutoUpdate(next);
      if (!res || session.closed) return;
      setTools(res.tools);
      if (next && res.managedInstall === false) {
        setUpdateError(`${activeHost.name} 以源码/非托管目录运行，无法自动更新后台服务，请在该电脑手动更新`);
      } else if (res.autoInstall) {
        setNote(res.triggered ? "已开启自动更新，正在后台空闲升级" : "已开启自动更新（空闲时自动安装新版本）");
      } else {
        setNote("已关闭这台电脑的自动更新");
      }
    } catch (err) {
      const raw = (err as Error)?.message || "切换自动更新失败";
      if (/unknown method|unsupported/i.test(raw)) {
        setUpdateError(
          `${activeHost.name} 后台版本（${hostVersion ? `v${hostVersion}` : "旧版"}）暂不支持远程切换自动更新，请先升级该电脑后台至最新版`,
        );
      } else {
        setUpdateError(friendlyError(err));
      }
    } finally {
      setTogglingAuto(false);
    }
  };

  const appVer = currentVersion();
  const fallbackVersion = pickNewerVersion(
    updateReleaseVersion,
    appVer && appVer !== "0.0.0" ? appVer : null,
  );
  const installedTools = tools ? DISPLAY_TOOLS.filter((t) => tools[t.id]) : [];
  const { hostdLatest, hostdUpdatable, updateTargets } = computeHostToolUpdates({
    tools,
    hostVersion,
    fallbackVersion,
  });
  const isJobRunning = Boolean(job?.running);
  const hostdResult = job?.completed.find((c) => c.id === "hostd" && c.status !== "restarting");
  const hostdPending = pendingToolMessage(tools, "hostd");
  const hostdDeferred = isToolDeferred(tools, "hostd");
  const hostdRestartLocked = isHostdRestartLocked(tools);
  const canBatch = supportsGuardedUpdates(tools);
  const managedInstall = tools?.guard?.managedInstall !== false;
  const autoInstallEnabled = managedInstall && tools?.guard?.autoInstall === true;
  const loading = !tools && !error;
  const busy = isJobRunning || checking || loading;
  const restarting = hostdRestartLocked;

  return !online && !isJobRunning && !updateError ? (
    <Card style={{ padding: space.lg }}>
      <Text style={{ color: p.muted, fontSize: 14 }}>{activeHost.name} 当前离线，电脑上线后可检查并更新组件。</Text>
    </Card>
  ) : (
    <>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        <PocketButton
          size="sm"
          variant="ghost"
          icon="refresh"
          loading={checking}
          disabled={busy || !online}
          onPress={refreshHost}
        >
          检查更新
        </PocketButton>
        {canBatch && updateTargets.length > 0 ? (
          <PocketButton
            size="sm"
            variant="primary"
            icon="update"
            loading={isJobRunning}
            disabled={busy || restarting || !online}
            onPress={() => void runUpdate(updateTargets, true)}
          >
            {`一键更新 (${updateTargets.length})`}
          </PocketButton>
        ) : null}
      </View>

      {tools && canBatch ? (
        <Card style={{ padding: space.md }}>
          <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: space.sm }}>
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>
                {!managedInstall
                  ? "源码目录（不支持自动更新）"
                  : autoInstallEnabled
                    ? "本机自动更新：已开启"
                    : "本机自动更新：未开启"}
              </Text>
              <Text style={{ fontSize: 12, color: p.muted }}>
                {!managedInstall
                  ? "当前主机以源码/非托管目录运行，请在该电脑手动更新"
                  : "空闲时自动安装已校验更新，不打断运行中的任务"}
              </Text>
            </View>
            {managedInstall ? (
              <Toggle
                value={autoInstallEnabled}
                disabled={togglingAuto || busy || !online}
                label={`切换 ${activeHost.name} 自动更新`}
                onChange={(next) => void handleToggleAutoUpdate(next)}
              />
            ) : null}
          </View>
        </Card>
      ) : null}

      {tools && !canBatch && updateTargets.length > 0 ? (
        <Text style={{ color: p.muted, fontSize: 13 }}>此电脑暂不支持安全批量更新，可单独更新组件。</Text>
      ) : null}

      {updateError || error ? (
        <Card style={{ padding: space.md, backgroundColor: p.errorContainer, gap: space.sm }}>
          <Text style={{ color: p.error, fontSize: 13.5 }}>{updateError ?? error}</Text>
          {isMobileLegacyBusyError(updateError) ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
              <PocketButton
                size="sm"
                variant="primary"
                loading={recoveringLegacy}
                disabled={busy || recoveringLegacy || !online}
                onPress={() => void handleCloseSpacesAndRetryLegacy()}
              >
                清理空闲空间并重试
              </PocketButton>
            </View>
          ) : null}
        </Card>
      ) : null}

      {note ? (
        <Card style={{ padding: space.md, backgroundColor: p.accentContainer }}>
          <Text style={{ color: p.accentText, fontSize: 13.5 }}>{note}</Text>
        </Card>
      ) : null}

      {loading ? (
        <View style={{ paddingVertical: space.xl, alignItems: "center", gap: space.sm }}>
          <PocketSpinner size={24} />
          <Text style={{ color: p.muted, fontSize: 13 }}>正在读取组件版本…</Text>
        </View>
      ) : (
        <Card style={{ padding: space.md, gap: space.sm }}>
          <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingVertical: 6 }}>
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink }}>Atmamis 后台服务 (hostd)</Text>
              <Text style={{ fontSize: 13, color: p.muted }}>
                当前 {hostVersion || "未知"}
                {hostdLatest ? ` · 最新 ${hostdLatest}` : ""}
              </Text>
              {hostdPending || hostdResult ? (
                <Text style={{ fontSize: 12, color: hostdResult?.status === "failed" ? p.error : p.accentText }}>
                  {hostdPending ?? hostdResult?.message}
                </Text>
              ) : null}
            </View>
            <PocketButton
              size="sm"
              variant={hostdUpdatable || hostdDeferred ? "primary" : "soft"}
              loading={isJobRunning && job?.current === "hostd"}
              disabled={busy || hostdRestartLocked || !online}
              onPress={() => void runUpdate(["hostd"], false, true, !canBatch || isMobileLegacyBusyError(updateError))}
            >
              {hostdDeferred ? "立即强制更新" : hostdUpdatable ? "升级" : "检查/重装"}
            </PocketButton>
          </View>

          {installedTools.map((t) => {
            const ver = tools?.[t.id] ?? "";
            const newer = newerToolVersion(tools, t.id);
            const pending = pendingToolMessage(tools, t.id);
            const busyThis = isJobRunning && job?.current === t.id;
            const done = job?.completed.find((c) => c.id === t.id);
            return (
              <View
                key={t.id}
                style={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  alignItems: "center",
                  paddingTop: space.sm,
                  borderTopWidth: 1,
                  borderTopColor: p.divider,
                  gap: space.sm,
                }}
              >
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink }}>{t.label}</Text>
                  <Text style={{ fontSize: 13, color: newer ? p.accentText : p.muted }}>
                    {newer ? `${ver} → ${newer}` : ver}
                  </Text>
                  {pending || done ? (
                    <Text style={{ fontSize: 12, color: done?.status === "failed" ? p.error : p.accentText }}>
                      {pending ?? done?.message}
                    </Text>
                  ) : null}
                </View>
                <PocketButton
                  size="sm"
                  variant={newer || isToolDeferred(tools, t.id) ? "primary" : "ghost"}
                  loading={busyThis}
                  disabled={busy || restarting || (!!pending && !newer && !isToolDeferred(tools, t.id)) || !online}
                  onPress={() => void runUpdate([t.id], false, true)}
                >
                  {isToolDeferred(tools, t.id) ? "立即强制更新" : newer ? `升级 ${newer}` : "检查/更新"}
                </PocketButton>
              </View>
            );
          })}

          {tools?.latest?.checkedAt ? (
            <Text style={{ fontSize: 11.5, color: p.faint, paddingTop: space.xs }}>
              上次检查：{relTime(tools.latest.checkedAt)}
            </Text>
          ) : null}
        </Card>
      )}
    </>
  );
}
