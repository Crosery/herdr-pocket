import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUpCircle,
  Check,
  Clock,
  Copy,
  PackageCheck,
  PauseCircle,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import {
  compareVersions,
  formatHostBusyReasons,
  supportsGuardedUpdates,
  type Device,
  type HostToolId,
  type HostTools,
  type ToolUpdateJobSnapshot,
} from "@herdr-pocket/protocol";
import { PocketButton, PocketSwitch, useToast } from "../../components/PocketUI";
import { appVersion } from "../../lib/bridge";
import { useClientConfig } from "../../lib/config";
import { localHostIdStore } from "../../lib/fonts";
import { native } from "../../lib/native";
import { suspendHostPortalWatcher } from "../../lib/portalClient";
import { checkForUpdate, startUpdateDownload, updateStore } from "../../lib/updates";
import {
  clearLocalHostCoUpgradeEntry,
  closeIdleBrowserSpacesForLegacyUpgrade,
  dispatchFleetUpdates,
  dispatchHostToolUpdate,
  executeSuiteHostUpdate,
  fleetUpdateStore,
  hostUpgradeStore,
  isHostUpgradeActive,
  LEGACY_PORTAL_CLOSE_SETTLE_MS,
  maybeAutoUpgradeLocalHost,
  nextHostInventorySeq,
  runLocalNativeHostdUpgrade,
  toggleHostAutoUpdate,
  type FleetUpdateEntry,
  type FleetUpdateResult,
  type NonHostdToolId,
} from "../../lib/hostUpgrade";
import { rpcCall } from "../../lib/relay";
import { liveStore, relTime } from "../../lib/store";
import { ConfigSwitch, SetHeading, SetRow } from "./rows";
import {
  applyHostInventoryReply,
  bareVersionLabel,
  computeOutdatedToolIds,
  describeFleetResult,
  describeHostGuard,
  describeHostdTerminal,
  describeToolItemResult,
  DISPLAY_TOOLS,
  fleetPlanStore,
  hostUpgradeRefreshKey,
  isFleetResultSupersededByInventory,
  isHostUpgradeTerminalSupersededByInventory,
  isLegacyBusyHostdFailure,
  newerVersionOf,
  recordFleetPlan,
  resolveDisplayedHostVersion,
  stagedVersionOf,
  summarizeFleetBanner,
  summarizeFleetToast,
  summarizeJobToast,
  type HostInventoryAnswer,
  type HostInventoryEntry,
  type HostInventoryState,
  type StatusBadge,
  type StatusTone,
} from "./toolVersionsModel";

const PLATFORM_BADGE: Record<string, string> = {
  darwin: "macOS",
  win32: "Windows",
  linux: "Linux",
};

const TONE_CLASS: Record<StatusTone, string> = {
  ok: "tool-status-ok",
  busy: "tool-status-busy",
  warn: "tool-status-warn",
  staged: "tool-status-staged",
  err: "tool-status-err",
  legacy: "tool-status-legacy",
};

function StatusBadgeView({ badge, testId }: { badge: StatusBadge; testId?: string }) {
  return (
    <span className={TONE_CLASS[badge.tone]} title={badge.title} data-testid={testId}>
      {badge.showCheck ? (
        <Check size={12} />
      ) : badge.tone === "staged" ? (
        <PackageCheck size={12} />
      ) : badge.tone === "warn" ? (
        <Clock size={12} />
      ) : badge.tone === "err" || badge.tone === "legacy" ? (
        <AlertTriangle size={12} />
      ) : null}
      <span>{badge.label}</span>
    </span>
  );
}

function latestSettledSeqForHost(hostId: string): number {
  let floor = hostUpgradeStore.get().byHost[hostId]?.settledSeq ?? 0;
  for (const res of fleetUpdateStore.get().results) {
    if (res.hostId === hostId && typeof res.settledSeq === "number" && res.settledSeq > floor) {
      floor = res.settledSeq;
    }
  }
  return floor;
}

function useDeviceVersionSeqs(hosts: Device[]): Record<string, number> {
  const ref = useRef<Record<string, { version: string; seq: number }>>({});
  const syncDevices = (list: Iterable<Device>) => {
    for (const dev of list) {
      if (dev.kind !== "host") continue;
      const ver = bareVersionLabel(dev.version);
      const prev = ref.current[dev.id];
      if (!prev || prev.version !== ver) {
        ref.current[dev.id] = { version: ver, seq: nextHostInventorySeq() };
      }
    }
  };
  syncDevices(hosts);

  useEffect(() => {
    return liveStore.subscribe(() => {
      syncDevices(Object.values(liveStore.get().devices));
    });
  }, []);

  const seqs: Record<string, number> = {};
  for (const h of hosts) {
    const rec = ref.current[h.id];
    if (rec) seqs[h.id] = rec.seq;
  }
  return seqs;
}

/** Stale threshold (5 min) after which opening Settings › 更新 automatically re-checks upstream tool versions. */
const HOST_TOOLS_STALE_REFRESH_MS = 5 * 60_000;

function useHostTools(hosts: Device[]): {
  byHost: Record<string, HostInventoryAnswer>;
  refreshHost: (hostId: string, activeCheck?: boolean) => Promise<HostInventoryEntry | null>;
} {
  const [stateByHost, setStateByHost] = useState<Record<string, HostInventoryState>>({});
  const ids = hosts.map((h) => h.id).join(",");
  const autoCheckedRef = useRef<Set<string>>(new Set());

  const fetchOne = useCallback(async (id: string, activeCheck = false): Promise<HostInventoryEntry | null> => {
    const reqSeq = nextHostInventorySeq();
    setStateByHost((p) => {
      const prev = p[id];
      if (prev && prev.entry !== "error") return p;
      return { ...p, [id]: { entry: "loading", appliedSeq: prev?.appliedSeq ?? 0 } };
    });
    try {
      if (activeCheck) {
        try {
          const checked = await rpcCall(id, "tools.check", {}, 15_000);
          const floor = latestSettledSeqForHost(id);
          const reply = { seq: reqSeq, ok: true as const, tools: checked.tools ?? {}, hostVersion: checked.hostVersion };
          setStateByHost((p) => {
            const next = applyHostInventoryReply(p[id], reply, floor);
            return next === p[id] || !next ? p : { ...p, [id]: next };
          });
          return { tools: reply.tools, hostVersion: reply.hostVersion, seq: reqSeq };
        } catch {
          // Fall back to host.info on older daemons.
        }
      }
      const r = await rpcCall(id, "host.info", {}, 8_000);
      const floor = latestSettledSeqForHost(id);
      const reply = { seq: reqSeq, ok: true as const, tools: r.tools ?? {}, hostVersion: r.version };
      setStateByHost((p) => {
        const next = applyHostInventoryReply(p[id], reply, floor);
        return next === p[id] || !next ? p : { ...p, [id]: next };
      });
      return { tools: reply.tools, hostVersion: reply.hostVersion, seq: reqSeq };
    } catch {
      const floor = latestSettledSeqForHost(id);
      setStateByHost((p) => {
        const next = applyHostInventoryReply(p[id], { seq: reqSeq, ok: false }, floor);
        return next === p[id] || !next ? p : { ...p, [id]: next };
      });
      return null;
    }
  }, []);

  useEffect(() => {
    const desktopVer = bareVersionLabel(appVersion());
    for (const id of ids ? ids.split(",") : []) {
      void fetchOne(id, false).then((inv) => {
        if (!inv || autoCheckedRef.current.has(id)) return;
        const checkedAt = inv.tools?.latest?.checkedAt ?? 0;
        const stale = !checkedAt || Date.now() - checkedAt > HOST_TOOLS_STALE_REFRESH_MS;
        const hostVer = bareVersionLabel(inv.hostVersion);
        const lagsDesktop = Boolean(desktopVer && hostVer && compareVersions(desktopVer, hostVer) > 0);
        if (stale || lagsDesktop) {
          autoCheckedRef.current.add(id);
          void fetchOne(id, true);
        }
      });
    }
  }, [fetchOne, ids]);

  const byHost: Record<string, HostInventoryAnswer> = {};
  for (const [id, st] of Object.entries(stateByHost)) {
    byHost[id] = st.entry;
  }
  return { byHost, refreshHost: fetchOne };
}

export function HostToolCard({
  host,
  isLocalHost,
  entry,
  deviceVersionSeq,
  fleetRunning,
  fleetResult,
  onRefresh,
}: {
  host: Device;
  isLocalHost?: boolean;
  entry: HostInventoryAnswer | undefined;
  deviceVersionSeq: number | undefined;
  fleetRunning: boolean;
  fleetResult: FleetUpdateResult | undefined;
  onRefresh: (activeCheck?: boolean) => Promise<unknown>;
}) {
  const toast = useToast();
  const [checking, setChecking] = useState(false);
  const [togglingAuto, setTogglingAuto] = useState(false);
  const [recoveringLegacyBusy, setRecoveringLegacyBusy] = useState(false);
  const [optimisticAutoInstall, setOptimisticAutoInstall] = useState<boolean | null>(null);
  const [job, setJob] = useState<ToolUpdateJobSnapshot | null>(null);
  const hostUpgrade = hostUpgradeStore.use((s) => s.byHost[host.id]);
  hostUpgradeStore.use((s) => s.tick);
  const hostUpgradeActive = isHostUpgradeActive(hostUpgrade);
  const pollRef = useRef<number | null>(null);
  const finishedJobIdRef = useRef<string | null>(null);
  const jobSettledSeqRef = useRef(0);
  const pollResolveRef = useRef<(() => void) | null>(null);
  const lastRefreshedTerminalRef = useRef<string | null>(null);
  const terminalRefreshKey = hostUpgradeRefreshKey(hostUpgrade);

  useEffect(() => {
    if (!terminalRefreshKey || lastRefreshedTerminalRef.current === terminalRefreshKey) return;
    lastRefreshedTerminalRef.current = terminalRefreshKey;
    void onRefresh(false);
  }, [onRefresh, terminalRefreshKey]);

  const stopPolling = () => {
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
    const resolve = pollResolveRef.current;
    pollResolveRef.current = null;
    resolve?.();
  };

  useEffect(() => {
    return () => {
      stopPolling();
    };
  }, []);

  const finishJob = (snap: ToolUpdateJobSnapshot) => {
    stopPolling();
    jobSettledSeqRef.current = nextHostInventorySeq();
    setJob(snap);
    if (finishedJobIdRef.current === snap.jobId) return;
    finishedJobIdRef.current = snap.jobId;
    void onRefresh(false);
    const feedback = summarizeJobToast(snap);
    if (feedback) toast(feedback.text, feedback.isError);
  };

  const runNonHostdTargets = async (nonHostdTargets: NonHostdToolId[]): Promise<void> => {
    stopPolling();
    jobSettledSeqRef.current = 0;
    try {
      const snap = await rpcCall(
        host.id,
        "tools.update",
        { targets: nonHostdTargets, waitMs: 12_000, force: true },
        20_000,
      );
      setJob(snap);
      if (!snap.running) {
        finishJob(snap);
        return;
      }
      await new Promise<void>((resolve) => {
        pollResolveRef.current = resolve;
        let pollInFlight = false;
        let missCount = 0;
        pollRef.current = window.setInterval(() => {
          if (pollInFlight) return;
          pollInFlight = true;
          void rpcCall(host.id, "tools.updateStatus", { jobId: snap.jobId }, 8_000)
            .then((next) => {
              missCount = 0;
              if (!next) {
                stopPolling();
                setJob(null);
                return;
              }
              setJob(next);
              if (!next.running) finishJob(next);
            })
            .catch(() => {
              missCount += 1;
              if (missCount < 5) return;
              stopPolling();
              setJob(null);
              void onRefresh(false);
            })
            .finally(() => {
              pollInFlight = false;
            });
        }, 1500);
      });
    } catch (e) {
      const msg = (e as Error).message || "更新失败";
      if (/unknown method|unsupported/i.test(msg)) {
        toast("该电脑的 atma 后台版本较旧，请先在该电脑运行一次 atma update", true);
      } else {
        toast(msg, true);
      }
    }
  };

  /** Explicit single-component manual update: preserves manual semantics (omits mode) and forces past busy deferral. */
  const runSingleTarget = async (id: HostToolId) => {
    if (job?.running || fleetRunning || (id === "hostd" && hostUpgradeActive)) return;
    await dispatchHostToolUpdate({
      hostId: host.id,
      hostName: host.name,
      targets: [id],
      tools,
      fromVersion: hostVer || host.version,
      targetVersion: hostTargetVer,
      force: true,
      onToast: toast,
      runNonHostd: runNonHostdTargets,
    });
  };

  /** Immediate force-install bypassing busy deferral for all outdated components on this host. */
  const runHostForceUpdateNow = async () => {
    const targets: HostToolId[] = outdatedIds.length > 0 ? outdatedIds : ["hostd"];
    if (job?.running || hostUpgradeActive || fleetRunning) return;
    await dispatchHostToolUpdate({
      hostId: host.id,
      hostName: host.name,
      targets,
      tools,
      fromVersion: hostVer || host.version,
      targetVersion: hostTargetVer,
      force: true,
      onToast: toast,
      runNonHostd: runNonHostdTargets,
    });
  };

  /** Per-host batched "一键更新 (N)" (even when 1 target): always routes through guarded fleet dispatch. */
  const runHostBatchUpdate = async () => {
    if (!outdatedIds.length || job?.running || hostUpgradeActive || fleetRunning) return;
    if (!supportsGuardedUpdates(tools)) {
      toast("该电脑后台版本较旧，不支持安全批量更新，请先手动更新后台服务", true);
      return;
    }
    const batchEntry: FleetUpdateEntry = {
      hostId: host.id,
      hostName: host.name,
      tools,
      targets: outdatedIds,
      fromVersion: hostVer || host.version,
      targetVersion: hostTargetVer,
    };
    recordFleetPlan([batchEntry]);
    const results = await dispatchFleetUpdates([batchEntry], {
      onResult(res) {
        if (res.status === "completed" || res.status === "deferred") {
          void onRefresh(false);
        }
      },
    });
    const feedback = summarizeFleetToast(results);
    if (feedback) toast(feedback.text, feedback.isError);
  };

  const handleCheck = async () => {
    setChecking(true);
    try {
      await onRefresh(true);
    } finally {
      setChecking(false);
    }
  };

  const platLabel = PLATFORM_BADGE[host.platform ?? ""] ?? host.platform ?? "";
  const data = entry && entry !== "loading" && entry !== "error" ? entry : null;
  const tools = data?.tools;
  const hostTargetVer = tools?.latest?.hostd ?? appVersion();
  const effectiveHostUpgrade = isHostUpgradeTerminalSupersededByInventory(
    hostUpgrade,
    data ?? undefined,
    hostTargetVer,
  )
    ? undefined
    : hostUpgrade;
  const effectiveFleetResult = isFleetResultSupersededByInventory(
    fleetResult,
    data ?? undefined,
    hostTargetVer,
  )
    ? undefined
    : fleetResult;
  const hostVer = resolveDisplayedHostVersion({
    entryHostVersion: data?.hostVersion,
    deviceVersion: host.version,
    tools,
    hostUpgrade: effectiveHostUpgrade,
    fleetResult: effectiveFleetResult,
    inventorySeq: data?.seq,
    deviceVersionSeq,
  });
  const hostOutdated = Boolean(
    hostVer &&
      hostTargetVer &&
      compareVersions(bareVersionLabel(hostTargetVer), bareVersionLabel(hostVer)) > 0,
  );
  const installed = tools ? DISPLAY_TOOLS.filter((t) => tools[t.id]) : [];
  const outdatedIds = computeOutdatedToolIds(tools, hostVer, hostTargetVer);
  const guardView = describeHostGuard(tools);
  const effectiveAutoInstall = optimisticAutoInstall ?? guardView.autoInstall;
  const fleetBadge = effectiveFleetResult ? describeFleetResult(effectiveFleetResult) : null;
  const showLegacyBusyHint = isLegacyBusyHostdFailure(effectiveHostUpgrade);

  useEffect(() => {
    if (optimisticAutoInstall !== null && guardView.autoInstall === optimisticAutoInstall) {
      setOptimisticAutoInstall(null);
    }
  }, [guardView.autoInstall, optimisticAutoInstall]);

  const handleToggleAutoUpdate = async (next: boolean) => {
    if (togglingAuto || !guardView.supported || !guardView.managedInstall) return;
    setTogglingAuto(true);
    setOptimisticAutoInstall(next);
    try {
      const outcome = await toggleHostAutoUpdate({
        hostId: host.id,
        hostName: host.name,
        hostVersion: hostVer || host.version,
        next,
      });
      if (outcome.ok && typeof outcome.autoInstall === "boolean") {
        setOptimisticAutoInstall(outcome.autoInstall);
        void onRefresh(false);
      } else {
        setOptimisticAutoInstall(null);
        if (outcome.managedInstall === false) void onRefresh(false);
      }
      toast(outcome.toastText, outcome.isError);
    } finally {
      setTogglingAuto(false);
    }
  };

  const canDirectLocalCliUpgrade = Boolean(isLocalHost && native.available() && guardView.managedInstall);

  const handleLocalCliLegacyUpgrade = async () => {
    if (recoveringLegacyBusy || hostUpgradeActive || fleetRunning) return;
    setRecoveringLegacyBusy(true);
    try {
      await runLocalNativeHostdUpgrade(host.id, host.name, {
        fromVersion: hostVer || host.version,
        targetVersion: hostTargetVer,
        tools,
        onToast: toast,
      });
    } finally {
      setRecoveringLegacyBusy(false);
    }
  };

  const handleCloseSpacesAndRetryLegacy = async () => {
    if (recoveringLegacyBusy || hostUpgradeActive || fleetRunning) return;
    setRecoveringLegacyBusy(true);
    const resumePortal = suspendHostPortalWatcher(host.id);
    try {
      const res = await closeIdleBrowserSpacesForLegacyUpgrade(host.id);
      if (res.error) {
        toast(`${host.name} 暂停预览并尝试清理浏览器空间失败：${res.error}`, true);
      } else if (res.skippedActiveCount > 0 && res.closedCount === 0) {
        toast(`${host.name} 仍有 ${res.skippedActiveCount} 个运行中的浏览器空间，请等待完成后重试`, true);
        return;
      } else {
        toast(
          res.closedCount > 0
            ? `${host.name} 已暂停预览并关闭 ${res.closedCount} 个空闲浏览器空间，正在重试升级…`
            : `${host.name} 已暂停本机预览流，正在重试升级…`,
        );
      }
      await new Promise<void>((r) => setTimeout(r, LEGACY_PORTAL_CLOSE_SETTLE_MS));
      await runSingleTarget("hostd");
    } finally {
      resumePortal();
      setRecoveringLegacyBusy(false);
    }
  };

  const handleCopyManualUpgradeCmd = async () => {
    try {
      await navigator.clipboard?.writeText("atma update");
      toast(`已复制 atma update，可在「${host.name}」终端粘贴运行`);
    } catch {
      toast(`请在「${host.name}」终端运行：atma update`);
    }
  };

  const renderStatus = (id: HostToolId, newer: string | null, known: string | undefined) => {
    const jobItem =
      job &&
      (!job.running &&
      data &&
      jobSettledSeqRef.current > 0 &&
      data.seq > jobSettledSeqRef.current &&
      outdatedIds.includes(id)
        ? undefined
        : job.completed.find((c) => c.id === id));
    const done = jobItem ?? effectiveFleetResult?.snapshot?.completed.find((c) => c.id === id);
    const active = (job?.running && job.current === id) || (id === "hostd" && hostUpgradeActive);
    const queued = job?.running && job.targets.includes(id) && !done && !active;
    const busyText =
      id === "hostd" && hostUpgradeActive
        ? hostUpgrade?.message || "正在更新…"
        : job?.running && job.current === id
          ? job.currentMessage || "正在更新…"
          : "正在更新…";
    const hostdTerminal = id === "hostd" && !hostUpgradeActive ? effectiveHostUpgrade : undefined;
    const stagedVer = stagedVersionOf(tools, id);
    const deferredInGuard = Boolean(tools?.guard?.deferred?.includes(id));
    const hasNewerBeyondStaged = Boolean(
      newer && (!stagedVer || compareVersions(newer, stagedVer) > 0),
    );

    const showStaticStatus = !active && !queued && !hostdTerminal && !done;
    return (
      <span className="tool-actions">
        {showStaticStatus ? (
          <>
            {deferredInGuard ? (
              <span className="tool-status-warn" title="该组件因电脑繁忙已延后，空闲后自动重试">
                <Clock size={12} />
                <span>已延后</span>
              </span>
            ) : null}
            {stagedVer ? (
              <span
                className="tool-status-staged"
                title={`v${stagedVer} 已校验并暂存，下次启动生效，不中断当前运行中的进程`}
              >
                <PackageCheck size={12} />
                <span>已暂存 v{stagedVer}（下次启动生效）</span>
              </span>
            ) : null}
            {hasNewerBeyondStaged && newer ? (
              <span className="tool-newer">可更新到 {newer}</span>
            ) : !stagedVer && !deferredInGuard && known ? (
              <span className="faint">最新</span>
            ) : null}
          </>
        ) : null}
        {active ? (
          <span className="tool-status-busy" title={busyText}>
            {busyText}
          </span>
        ) : queued ? (
          <span className="faint">排队中…</span>
        ) : hostdTerminal ? (
          <StatusBadgeView badge={describeHostdTerminal(hostdTerminal)} />
        ) : done ? (
          <StatusBadgeView badge={describeToolItemResult(done)} />
        ) : null}
        <PocketButton
          size="sm"
          variant={hasNewerBeyondStaged ? "primary" : "soft"}
          disabled={Boolean(job?.running) || checking || fleetRunning || (id === "hostd" && hostUpgradeActive)}
          onClick={() => void runSingleTarget(id)}
          title={hasNewerBeyondStaged && newer ? `手动更新 ${id} 到 ${newer}` : `手动检查并更新 ${id}`}
        >
          <ArrowUpCircle size={12} className={active ? "pk-spin" : undefined} />
          <span>{active ? "升级中…" : hasNewerBeyondStaged ? "更新" : "检查/更新"}</span>
        </PocketButton>
      </span>
    );
  };

  return (
    <div className="tool-host" data-testid={`tool-host-card-${host.id}`}>
      <div className="tool-host-head">
        <div className="tool-host-title-wrap">
          <span className="tool-host-name">{host.name}</span>
          {isLocalHost ? (
            <span className="tool-local-chip" data-testid={`host-local-badge-${host.id}`}>
              本机
            </span>
          ) : null}
          {platLabel ? <span className="tool-platform-chip">{platLabel}</span> : null}
          {data ? (
            guardView.supported ? (
              !guardView.managedInstall ? (
                <span
                  className="tool-guard-chip is-legacy"
                  data-testid={`host-guard-unmanaged-${host.id}`}
                  title="当前主机以源码/非托管目录运行，不支持后台自动更新，请在该电脑手动更新"
                >
                  <AlertTriangle size={11.5} />
                  <span>源码目录（不支持自动更新）</span>
                </span>
              ) : (
                <div
                  className={`tool-guard-chip is-interactive ${effectiveAutoInstall ? "is-auto" : "is-manual"}`}
                  data-testid={`host-guard-auto-${host.id}`}
                  title={
                    effectiveAutoInstall
                      ? "该电脑已开启本机空闲自动更新，点击开关可关闭"
                      : "点击开关即可开启该电脑的空闲自动更新"
                  }
                >
                  <ShieldCheck size={11.5} />
                  <span>{effectiveAutoInstall ? "本机自动更新：已开启" : "本机自动更新：未开启"}</span>
                  <PocketSwitch
                    checked={effectiveAutoInstall}
                    disabled={togglingAuto || fleetRunning}
                    label={`切换 ${host.name} 自动更新`}
                    data-testid={`host-auto-update-toggle-${host.id}`}
                    onCheckedChange={(next) => void handleToggleAutoUpdate(next)}
                  />
                </div>
              )
            ) : (
              <span
                className="tool-guard-chip is-legacy"
                data-testid={`host-guard-legacy-${host.id}`}
                title="旧版后台未提供安全更新能力，批量更新会自动跳过此电脑"
              >
                <AlertTriangle size={11.5} />
                <span>旧版后台</span>
              </span>
            )
          ) : null}
        </div>
        <div className="tool-host-btns">
          <PocketButton
            size="sm"
            variant="ghost"
            disabled={checking || Boolean(job?.running) || fleetRunning}
            onClick={() => void handleCheck()}
          >
            <RefreshCw size={12} className={checking ? "pk-spin" : undefined} />
            <span>{checking ? "检查中…" : "检查更新"}</span>
          </PocketButton>
          {outdatedIds.length > 0 ? (
            <PocketButton
              size="sm"
              variant="primary"
              data-testid={`host-batch-update-btn-${host.id}`}
              disabled={Boolean(job?.running) || hostUpgradeActive || fleetRunning || !guardView.supported}
              title={
                !guardView.supported
                  ? "旧版后台不支持安全批量更新，请先手动更新「Atmamis 后台」或在本机运行 atma update（兼容 hrp update）"
                  : `通过安全批量队列更新 ${outdatedIds.length} 个过期组件`
              }
              onClick={() => void runHostBatchUpdate()}
            >
              <ArrowUpCircle size={12} className={fleetRunning && hostUpgradeActive ? "pk-spin" : undefined} />
              <span>一键更新 ({outdatedIds.length})</span>
            </PocketButton>
          ) : null}
        </div>
      </div>

      {fleetBadge && effectiveFleetResult ? (
        <div
          className={`tool-host-fleet-note is-${fleetBadge.tone}`}
          data-testid={`host-fleet-result-${host.id}`}
        >
          <StatusBadgeView badge={fleetBadge} />
          <span className="tool-host-fleet-msg">{effectiveFleetResult.message}</span>
          {effectiveFleetResult.status === "deferred" ? (
            <PocketButton
              size="sm"
              variant="primary"
              data-testid={`host-force-update-btn-${host.id}`}
              disabled={Boolean(job?.running) || hostUpgradeActive || fleetRunning}
              onClick={() => void runHostForceUpdateNow()}
            >
              <span>立即强制更新</span>
            </PocketButton>
          ) : null}
        </div>
      ) : null}

      {showLegacyBusyHint && effectiveHostUpgrade ? (
        <div className="tool-guard-strip is-legacy" data-testid={`host-legacy-busy-hint-${host.id}`}>
          <AlertTriangle size={12.5} />
          <span>{effectiveHostUpgrade.message}</span>
          <div className="row wrap" style={{ gap: 6, marginLeft: "auto" }}>
            {canDirectLocalCliUpgrade ? (
              <PocketButton
                size="sm"
                variant="primary"
                disabled={recoveringLegacyBusy || hostUpgradeActive || fleetRunning}
                data-testid={`host-legacy-local-cli-upgrade-${host.id}`}
                onClick={() => void handleLocalCliLegacyUpgrade()}
              >
                <ArrowUpCircle size={11.5} className={recoveringLegacyBusy ? "pk-spin" : undefined} />
                <span>{recoveringLegacyBusy ? "正在直连升级…" : "本机直连升级"}</span>
              </PocketButton>
            ) : null}
            <PocketButton
              size="sm"
              variant={canDirectLocalCliUpgrade ? "soft" : "primary"}
              disabled={recoveringLegacyBusy || hostUpgradeActive || fleetRunning}
              data-testid={`host-legacy-close-retry-${host.id}`}
              onClick={() => void handleCloseSpacesAndRetryLegacy()}
            >
              <RefreshCw size={11.5} className={recoveringLegacyBusy ? "pk-spin" : undefined} />
              <span>{recoveringLegacyBusy ? "正在暂停预览并重试…" : "暂停预览/关闭空闲空间并重试"}</span>
            </PocketButton>
            <PocketButton
              size="sm"
              variant="soft"
              data-testid={`host-copy-upgrade-cmd-${host.id}`}
              onClick={() => void handleCopyManualUpgradeCmd()}
            >
              <Copy size={11.5} />
              <span>复制 atma update</span>
            </PocketButton>
          </div>
        </div>
      ) : null}

      {data && !guardView.supported ? (
        <div className="tool-guard-strip is-legacy" data-testid={`host-legacy-hint-${host.id}`}>
          <AlertTriangle size={12.5} />
          <span>
            该电脑后台版本较旧，不支持安全批量更新与回执核验。请先手动点击下方「Atmamis 后台」更新，或在该电脑运行{" "}
            <span className="mono">atma update</span>。
          </span>
        </div>
      ) : null}

      {data &&
      guardView.supported &&
      (guardView.hostdReceipt ||
        guardView.stagedEntries.length > 0 ||
        guardView.deferredEntries.length > 0) ? (
        <div className="tool-guard-strip" data-testid={`host-guard-details-${host.id}`}>
          {guardView.hostdReceipt ? (
            <div className="tool-guard-item" data-testid={`host-guard-receipt-${host.id}`}>
              <StatusBadgeView badge={guardView.hostdReceipt} />
              <span className="faint">{guardView.hostdReceipt.title}</span>
            </div>
          ) : null}
          {guardView.stagedEntries.length > 0 ? (
            <div className="tool-guard-item" data-testid={`host-guard-staged-${host.id}`}>
              <span className="tool-status-staged">
                <PackageCheck size={12} />
                <span>
                  待下次启动生效：
                  {guardView.stagedEntries.map((s) => `${s.label} v${s.version}`).join("、")}
                </span>
              </span>
            </div>
          ) : null}
          {guardView.deferredEntries.length > 0 ? (
            <div className="tool-guard-item" data-testid={`host-guard-deferred-${host.id}`}>
              <span className="tool-status-warn">
                <Clock size={12} />
                <span>
                  繁忙已推迟（待空闲重试）：
                  {guardView.deferredEntries.map((d) => d.label).join("、")}
                  {guardView.busyReasons.length > 0
                    ? `（当前占用：${formatHostBusyReasons(guardView.busyReasons)}）`
                    : ""}
                </span>
              </span>
              {effectiveFleetResult?.status !== "deferred" ? (
                <PocketButton
                  size="sm"
                  variant="soft"
                  data-testid={`host-force-update-btn-${host.id}`}
                  disabled={Boolean(job?.running) || hostUpgradeActive || fleetRunning}
                  onClick={() => void runHostForceUpdateNow()}
                >
                  <span>立即强制更新</span>
                </PocketButton>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {entry === undefined || entry === "loading" ? (
        <SetRow title="正在读取…" />
      ) : entry === "error" ? (
        <SetRow title="读不到" about="这台电脑没回答，可能是它的后台服务正在重启或离线。" />
      ) : !installed.length && !hostVer ? (
        <SetRow title="没有找到" about="这台电脑上没装 hc、Herdr 或 uniflo。" />
      ) : (
        <>
          {hostVer ? (
            <SetRow title="Atmamis 后台">
              <span className="tool-version">
                <span className="mono">{hostVer}</span>
                {renderStatus(
                  "hostd",
                  hostOutdated ? bareVersionLabel(hostTargetVer) : null,
                  bareVersionLabel(hostTargetVer),
                )}
              </span>
            </SetRow>
          ) : null}
          {installed.map((t) => {
            const newer = tools ? newerVersionOf(tools, t.id) : null;
            const known = tools?.latest?.[t.id];
            return (
              <SetRow key={t.id} title={t.label}>
                <span className="tool-version">
                  <span className="mono">{tools?.[t.id]}</span>
                  {renderStatus(t.id, newer, known)}
                </span>
              </SetRow>
            );
          })}
          <div className="tool-checked faint">
            {tools?.latest?.checkedAt ? `上次检查 ${relTime(tools.latest.checkedAt)}` : "还没检查上游版本"}
          </div>
        </>
      )}
    </div>
  );
}

/**
 * Settings › 更新: inspect & directly update host tools across macOS, Windows, and Linux.
 */
export function ToolVersionsSection() {
  const toast = useToast();
  const [suiteUpdating, setSuiteUpdating] = useState(false);
  const devices = liveStore.use((s) => s.devices);
  const localHostId = localHostIdStore.use((s) => s);
  const updateCfg = useClientConfig().update;
  const autoCheck = updateCfg.autoCheck;
  const fleetRunning = fleetUpdateStore.use((s) => s.running);
  const fleetResults = fleetUpdateStore.use((s) => s.results);
  const hostUpgrades = hostUpgradeStore.use((s) => s.byHost);
  const fleetPlan = fleetPlanStore.use((s) => s);
  const hosts = Object.values(devices)
    .filter((d) => d.kind === "host" && d.online)
    .sort((a, b) => a.name.localeCompare(b.name));
  const deviceVersionSeqByHost = useDeviceVersionSeqs(hosts);
  const { byHost, refreshHost } = useHostTools(hosts);

  const fleetResultByHost = new Map<string, FleetUpdateResult>();
  for (const res of fleetResults) {
    fleetResultByHost.set(res.hostId, res);
  }

  const hostNamesFallback: Record<string, string> = {};
  for (const h of hosts) hostNamesFallback[h.id] = h.name;

  const fleetOutdated = hosts
    .map((h) => {
      const entry = byHost[h.id];
      if (!entry || entry === "loading" || entry === "error") return null;
      const tools = entry.tools;
      const hostTargetVer = tools.latest?.hostd ?? appVersion();
      const rawHostUpgrade = hostUpgrades[h.id];
      const rawFleetResult = fleetResultByHost.get(h.id);
      const effectiveHostUpgrade = isHostUpgradeTerminalSupersededByInventory(
        rawHostUpgrade,
        entry,
        hostTargetVer,
      )
        ? undefined
        : rawHostUpgrade;
      const effectiveFleetResult = isFleetResultSupersededByInventory(
        rawFleetResult,
        entry,
        hostTargetVer,
      )
        ? undefined
        : rawFleetResult;
      const hostVer = resolveDisplayedHostVersion({
        entryHostVersion: entry.hostVersion,
        deviceVersion: h.version,
        tools,
        hostUpgrade: effectiveHostUpgrade,
        fleetResult: effectiveFleetResult,
        inventorySeq: entry.seq,
        deviceVersionSeq: deviceVersionSeqByHost[h.id],
      });
      const targets = computeOutdatedToolIds(tools, hostVer, hostTargetVer);
      if (!targets.length) return null;
      return {
        host: h,
        tools,
        targets,
        hostVer,
        hostTargetVer,
        guarded: supportsGuardedUpdates(tools),
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  const guardedFleetOutdated = fleetOutdated.filter((item) => item.guarded);
  const legacyFleetOutdated = fleetOutdated.filter((item) => !item.guarded);
  const banner = summarizeFleetBanner(fleetRunning, fleetResults, fleetPlan, hostNamesFallback);

  const handleUpdateAllHosts = async () => {
    if (fleetRunning || fleetOutdated.length === 0) return;
    if (guardedFleetOutdated.length === 0) {
      toast("当前待更新电脑的后台版本均较旧，不支持安全批量更新，请先手动升级各电脑后台服务", true);
      return;
    }
    const entries: FleetUpdateEntry[] = fleetOutdated.map(
      ({ host, tools, targets, hostVer, hostTargetVer }) => ({
        hostId: host.id,
        hostName: host.name,
        tools,
        targets,
        fromVersion: hostVer || host.version,
        targetVersion: hostTargetVer,
      }),
    );
    recordFleetPlan(entries);
    const results = await dispatchFleetUpdates(entries, {
      onResult(res) {
        if (res.status === "completed" || res.status === "deferred") {
          void refreshHost(res.hostId, false);
        }
      },
    });
    const feedback = summarizeFleetToast(results);
    if (feedback) toast(feedback.text, feedback.isError);
  };

  /**
   * Full-suite zero-lag sync ("全家桶全部更新"):
   * 1. Force-refreshes Desktop release metadata (`refresh=1`) and runs live `tools.check` on EVERY online host.
   * 2. Immediately updates ALL outdated components (`hc`, `herdr`, `app`, `uniflo`, `hostd`) on EVERY online host,
   *    including legacy hosts and busy-deferred hosts without silently skipping them.
   * 3. Starts Desktop App update download if a newer Desktop release exists.
   */
  const handleSuiteUpdateAll = async () => {
    if (suiteUpdating || fleetRunning) return;
    setSuiteUpdating(true);
    try {
      const desktopCheckPromise = checkForUpdate("manual", undefined, updateCfg.channel).catch(() => null);
      const hostChecks = await Promise.all(
        hosts.map(async (h) => ({
          host: h,
          inv: await refreshHost(h.id, true),
        })),
      );
      const desktopInfo = await desktopCheckPromise;
      const latestAppVer = desktopInfo?.latest || appVersion();

      let updatedHosts = 0;
      let completedComponents = 0;
      let inProgressComponents = 0;
      let deferredHosts = 0;
      const errors: string[] = [];

      for (const { host, inv } of hostChecks) {
        if (!inv) {
          errors.push(`${host.name}: 无法读取组件状态`);
          continue;
        }
        const tools = inv.tools;
        const hostTargetVer =
          tools.latest?.hostd && compareVersions(tools.latest.hostd, latestAppVer) > 0
            ? tools.latest.hostd
            : latestAppVer;
        const hostVer = bareVersionLabel(inv.hostVersion) || bareVersionLabel(host.version);
        const targets = computeOutdatedToolIds(tools, hostVer, hostTargetVer);
        if (targets.length === 0) continue;
        const outcome = await executeSuiteHostUpdate({
          hostId: host.id,
          hostName: host.name,
          targets,
          tools,
          fromVersion: hostVer || host.version,
          targetVersion: hostTargetVer,
          onToast: toast,
        });
        void refreshHost(host.id, false);
        if (outcome.ok) {
          if (outcome.updatedCount > 0) {
            updatedHosts += 1;
            completedComponents += outcome.completedCount;
            inProgressComponents += outcome.inProgressCount;
          }
          if (outcome.deferred) deferredHosts += 1;
        } else {
          for (const errMsg of outcome.errors) {
            errors.push(`${host.name}: ${errMsg}`);
          }
        }
      }

      const desktopState = updateStore.get();
      let startedDesktop = false;
      if (desktopInfo?.hasUpdate && desktopState.installPhase === "idle") {
        startedDesktop = true;
        inProgressComponents += 1;
        void startUpdateDownload();
      }

      const totalComponents = completedComponents + inProgressComponents;
      if (errors.length > 0) {
        toast(`全家桶更新失败：${errors.slice(0, 2).join("；")}`, true);
      } else if (updatedHosts === 0 && deferredHosts === 0 && !startedDesktop) {
        toast("全家桶所有端与组件均已是最新版本");
      } else {
        const parts: string[] = [];
        if (startedDesktop && desktopInfo?.latest) parts.push(`桌面端 v${desktopInfo.latest}`);
        if (updatedHosts > 0) parts.push(`${updatedHosts} 台电脑共 ${totalComponents - (startedDesktop ? 1 : 0)} 项组件`);
        if (deferredHosts > 0) parts.push(`${deferredHosts} 台繁忙推迟`);
        toast(
          inProgressComponents > 0
            ? `已启动全家桶同步更新：${parts.join(" + ")}`
            : `全家桶同步更新完成：${parts.join(" + ")}`,
        );
      }
    } finally {
      setSuiteUpdating(false);
    }
  };

  return (
    <>
      <div className="between wrap" style={{ gap: 8, alignItems: "center" }}>
        <SetHeading>电脑端组件（hc、Herdr、uniflo）</SetHeading>
        <div className="row wrap" style={{ gap: 6 }}>
          {hosts.length > 0 ? (
            <PocketButton
              size="sm"
              variant="primary"
              disabled={suiteUpdating || fleetRunning}
              data-testid="suite-update-all-btn"
              title="强制拉取最新上游版本，并立即同步更新桌面端与全部在线电脑的 hostd、hc、Herdr、uniflo（含旧版与已延后主机）"
              onClick={() => void handleSuiteUpdateAll()}
            >
              <RefreshCw size={12.5} className={suiteUpdating ? "pk-spin" : undefined} />
              <span>{suiteUpdating ? "全家桶同步更新中…" : "全家桶全部更新"}</span>
            </PocketButton>
          ) : null}
          {fleetRunning || fleetOutdated.length > 1 ? (
            <PocketButton
              size="sm"
              variant="soft"
              disabled={fleetRunning || suiteUpdating || guardedFleetOutdated.length === 0}
              data-testid="fleet-update-all-btn"
              title={
                fleetRunning
                  ? "安全批量更新正在按金丝雀与每批最多 3 台的节奏执行"
                  : guardedFleetOutdated.length === 0
                    ? "所有待更新电脑均为旧版后台，请先手动升级后台服务"
                    : legacyFleetOutdated.length > 0
                      ? `先验证 1 台金丝雀，通过后每批最多 3 台；${legacyFleetOutdated.length} 台旧版后台将自动跳过并标记为不支持`
                      : "先验证 1 台金丝雀，通过后每批最多 3 台；任一失败将暂停后续批次"
              }
              onClick={() => void handleUpdateAllHosts()}
            >
              <ArrowUpCircle size={12.5} className={fleetRunning ? "pk-spin" : undefined} />
              <span>
                {fleetRunning
                  ? "正在分批安全更新…"
                  : legacyFleetOutdated.length > 0 && guardedFleetOutdated.length > 0
                    ? `一键更新全部设备 (${guardedFleetOutdated.length}/${fleetOutdated.length} 台)`
                    : `一键更新全部设备 (${fleetOutdated.length} 台)`}
              </span>
            </PocketButton>
          ) : null}
        </div>
      </div>

      {banner ? (
        <div
          className={`tool-fleet-banner is-${banner.tone}`}
          data-testid="fleet-update-banner"
          data-kind={banner.kind}
          role="status"
        >
          {banner.kind === "paused_on_failure" || banner.kind === "paused" ? (
            <PauseCircle size={15} />
          ) : banner.tone === "err" ? (
            <AlertTriangle size={15} />
          ) : banner.tone === "warn" ? (
            <Clock size={15} />
          ) : banner.tone === "ok" ? (
            <ShieldCheck size={15} />
          ) : (
            <RefreshCw size={15} className="pk-spin" />
          )}
          <div className="tool-fleet-banner-body">
            <div className="tool-fleet-banner-title">{banner.title}</div>
            {banner.detail ? <div className="tool-fleet-banner-detail">{banner.detail}</div> : null}
          </div>
        </div>
      ) : null}

      {hosts.length === 0 ? (
        <SetRow title="没有在线电脑" />
      ) : (
        hosts.map((h) => (
          <HostToolCard
            key={h.id}
            host={h}
            isLocalHost={Boolean(localHostId && h.id === localHostId)}
            entry={byHost[h.id]}
            deviceVersionSeq={deviceVersionSeqByHost[h.id]}
            fleetRunning={fleetRunning}
            fleetResult={fleetResultByHost.get(h.id)}
            onRefresh={(active) => refreshHost(h.id, active)}
          />
        ))
      )}
      <ConfigSwitch
        k="update.checkTools"
        disabled={!autoCheck}
        about={autoCheck ? "每日自动检查各台电脑上的组件新版本" : "需开启自动检查更新"}
      />
      <ConfigSwitch
        k="update.autoInstall"
        disabled={!autoCheck}
        onChanged={(enabled) => {
          const targetLocal = localHostId?.trim();
          if (targetLocal) {
            if (enabled) clearLocalHostCoUpgradeEntry(targetLocal);
            void rpcCall(targetLocal, "tools.setAutoUpdate", { autoInstall: enabled }, 8_000)
              .catch(() => undefined)
              .finally(() => {
                void refreshHost(targetLocal, false);
                if (enabled) maybeAutoUpgradeLocalHost();
              });
          } else if (enabled) {
            maybeAutoUpgradeLocalHost();
          }
        }}
        about={
          autoCheck
            ? "仅对当前这台电脑生效：空闲时自动安装已校验更新，不打断运行中的会话；不会联动其他电脑"
            : "需开启自动检查更新（仅对当前这台电脑生效，不联动其他电脑）"
        }
      />
    </>
  );
}
