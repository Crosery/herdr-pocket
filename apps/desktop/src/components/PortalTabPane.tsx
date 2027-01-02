import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  AppWindow,
  Clock,
  Compass,
  Crosshair,
  ExternalLink,
  Eye,
  FileCode2,
  FolderSearch,
  Globe,
  Hand,
  Lock,
  Maximize2,
  Monitor,
  MousePointer,
  OctagonX,
  Pencil,
  Play,
  RefreshCw,
  Save,
  Smartphone,
  Trash2,
  X,
} from "lucide-react";
import type { Agent, BrowserSpaceOwnership, PortalInputAction, PortalItem } from "@herdr-pocket/protocol";
import { openExternalUrl } from "../lib/bridge";
import { FluidSegThumb } from "./FluidSegThumb";
import { useLocalHostDeviceId } from "../lib/fonts";
import {
  canSendPortalInputForItem,
  capturePortalFrameOnce,
  closePortalSurface,
  formatPortalDisplayTitle,
  formatPortalTooltipTitle,
  ingestPortalStreamEvent,
  makePortalKey,
  portalStore,
  resolvePortalLocalControlPolicy,
  selectPortalFrame,
  selectPortalOpenedAt,
  sendPortalInput,
  subscribeAgentPortalUpdates,
  subscribePortalFrames,
} from "../lib/portalClient";
import { PortalCuOwnershipBar, applyOptimisticCuOwnership, canPerformPortalCuAction, type PortalCuAction } from "./PortalCuOwnershipBar";
import type { ContainedFrameRect } from "../lib/portalStageCoords";
import { rpcCall } from "../lib/relay";
import { isPendingRemotePortalId, remoteLinkPendingStore } from "../lib/remoteLinkPending";
import { describeHostTransport } from "../lib/networkMeta";
import { liveStore, relTime } from "../lib/store";
import { detectPlatform } from "../lib/bridge";
import { FileViewer, type FileViewerHeadState } from "../views/WorkbenchView";
import {
  AiBrowserCursorOverlay,
  isAiCursorOverlayVisible,
} from "./AiBrowserCursorOverlay";
import { AiBrowserCursorTrailLayer, CURSOR_TRAIL_EPHEMERAL_HOLD_MS } from "./AiBrowserCursorTrailLayer";
import { PocketButton, PocketHintButton, PocketIconButton, useToast } from "./PocketUI";
import { PortalRemoteStage, type RemoteControlMode } from "./PortalRemoteStage";

function portalTabIcon(it: PortalItem) {
  if (it.computerUse) {
    return it.computerUse.platform === "android" ? <Smartphone size={13} /> : <Monitor size={13} />;
  }
  if (it.egoSpace) return <Compass size={13} />;
  if (it.kind === "browser") return <Globe size={13} />;
  if (it.kind === "window") return <AppWindow size={13} />;
  if (it.kind === "reveal") return <FolderSearch size={13} />;
  return <FileCode2 size={13} />;
}

/**
 * Unified time-ordered portal workspace tab used when an agent/terminal instance spawns
 * multiple floating windows or when a split pane is too narrow for floating PiP.
 */
export function PortalTabPane({
  hostId,
  agentKey,
  agent,
  activePortalId,
  onSelectPortalId,
  onExpandModal,
}: {
  hostId: string;
  agentKey: string;
  agent?: Agent;
  activePortalId?: string;
  onSelectPortalId: (portalId: string) => void;
  onExpandModal: (portalId: string, hostId: string) => void;
}) {
  const toast = useToast();
  const localHostId = useLocalHostDeviceId();
  const isRemoteHost = !localHostId || hostId !== localHostId;
  const itemsByKey = portalStore.use((s) => s.itemsByKey);
  const framesByKey = portalStore.use((s) => s.framesByKey);
  const openedAtByKey = portalStore.use((s) => s.openedAtByKey);
  const pendingLink = remoteLinkPendingStore.use((s) =>
    activePortalId && isPendingRemotePortalId(activePortalId) ? s.byId[activePortalId] : undefined,
  );
  const hostDeviceName = liveStore.use((s) => s.devices[hostId]?.name ?? hostId);
  const directMap = liveStore.use((s) => s.direct);
  const directMeta = liveStore.use((s) => s.directMeta);
  const [controlMode, setControlMode] = useState<RemoteControlMode>("view");
  const [pointerLockActive, setPointerLockActive] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [retrying, setRetrying] = useState(false);
  const [cuBusy, setCuBusy] = useState(false);
  const [cursorTick, setCursorTick] = useState<number>(() => Date.now());
  const [fileHead, setFileHead] = useState<FileViewerHeadState | null>(null);
  const platform = detectPlatform();

  useEffect(() => subscribeAgentPortalUpdates(hostId, agentKey), [agentKey, hostId]);

  const items = useMemo(() => {
    const cuSessionFromKey = agentKey.startsWith("cu:") ? agentKey.slice(3) : "";
    return Object.values(itemsByKey)
      .filter(
        (it) =>
          it.hostId === hostId &&
          (it.agentKey === agentKey ||
            (activePortalId && it.id === activePortalId) ||
            (cuSessionFromKey && it.computerUse?.sessionId === cuSessionFromKey)),
      )
      .sort(
        (a, b) =>
          (openedAtByKey[makePortalKey(b.hostId, b.id)] ?? b.updatedAt ?? b.createdAt) -
            (openedAtByKey[makePortalKey(a.hostId, a.id)] ?? a.updatedAt ?? a.createdAt) || a.id.localeCompare(b.id),
      );
  }, [activePortalId, agentKey, hostId, itemsByKey, openedAtByKey]);

  const active = useMemo(
    () => (activePortalId ? items.find((i) => i.id === activePortalId) : undefined) ?? items[0],
    [activePortalId, items],
  );
  const frame = active ? (framesByKey[makePortalKey(active.hostId, active.id)] ?? selectPortalFrame(portalStore.get(), active.hostId, active.id)) : undefined;
  const cu = active?.computerUse;
  const cuCursorOwnership: BrowserSpaceOwnership | undefined = cu
    ? cu.ownership === "stoppedByPerson"
      ? "user"
      : cu.ownership
    : undefined;

  useEffect(() => {
    const c = cu?.cursor;
    if (!c || cu?.ownership !== "agentWorking") return;
    setCursorTick(Date.now());
  }, [cu?.cursor?.at, cu?.ownership]);

  const controlPolicy = useMemo(
    () =>
      resolvePortalLocalControlPolicy({
        isRemoteHost,
        item: active,
        narrowViewport: typeof window !== "undefined" && window.innerWidth < 720,
      }),
    [active?.computerUse?.mode, active?.computerUse?.platform, active?.kind, isRemoteHost],
  );

  useEffect(() => {
    setControlMode(controlPolicy.defaultControlMode);
    setPointerLockActive(false);
  }, [active?.id, controlPolicy.defaultControlMode]);

  useEffect(() => {
    setFileHead(null);
  }, [active?.hostId, active?.id, active?.targetPath]);

  useEffect(() => {
    if (!active || (!active.canInteract && !active.egoSpace?.pagePreview)) return;
    return subscribePortalFrames(active.hostId, active.id, { fps: 30, maxWidth: 1440, quality: 68, showCursor: true });
  }, [active?.egoSpace?.pagePreview, active?.canInteract, active?.hostId, active?.id]);

  const effectiveControlMode: RemoteControlMode = !active?.egoSpace?.pagePreview && (!cu || cu.ownership === "user") ? controlMode : "view";

  const handleSendInput = (input: PortalInputAction) => {
    if (!active || !canSendPortalInputForItem(active, input)) return;
    if (effectiveControlMode === "view" && input.type !== "ack" && input.type !== "config" && input.type !== "promptPermission") {
      return;
    }
    return sendPortalInput(active.hostId, active.id, input).catch(() => {});
  };

  const handleCuAction = useCallback(
    async (action: PortalCuAction) => {
      if (!active || !cu || cuBusy || !canPerformPortalCuAction(cu.ownership, action)) return;
      setCuBusy(true);
      try {
        const nextOwnership = action === "takeover" ? "user" : action === "resume" ? "agentWorking" : "stoppedByPerson";
        if (action === "takeover") {
          await rpcCall(active.hostId, "cu.takeover", { sessionId: cu.sessionId, actor: "user" });
        } else if (action === "resume") {
          await rpcCall(active.hostId, "cu.resume", { sessionId: cu.sessionId, actor: "user" });
        } else {
          await rpcCall(active.hostId, "cu.stop", { sessionId: cu.sessionId, actor: "user" });
        }
        ingestPortalStreamEvent(
          { kind: "portal_event", action: "updated", item: applyOptimisticCuOwnership(active, nextOwnership), at: Date.now() },
          active.hostId,
        );
      } catch (err) {
        const verb = action === "takeover" ? "接管" : action === "resume" ? "交还 AI" : "停止";
        toast(`${verb}失败：${err instanceof Error ? err.message : String(err)}`, true);
      } finally {
        setCuBusy(false);
      }
    },
    [active, cu, cuBusy, toast],
  );

  const showCuGhostCursor = Boolean(
    cu &&
      isAiCursorOverlayVisible({
        cursor: cu.cursor,
        ownership: cuCursorOwnership,
        nowMs: cursorTick,
        persistWhileWorking: true,
      }),
  );

  const renderCuCursorOverlay = useCallback(
    (stageRect: ContainedFrameRect) => {
      if (active?.egoSpace?.pagePreview) {
        return (
          <>
            <AiBrowserCursorTrailLayer
              cursor={active.aiBrowserCursor}
              ownership={active.aiBrowserOwnership}
              stageRect={stageRect}
              surface="full"
              portalId={active.id}
              persistWhileWorking={false}
              trailHoldMs={CURSOR_TRAIL_EPHEMERAL_HOLD_MS}
            />
            <AiBrowserCursorOverlay
              cursor={active.aiBrowserCursor}
              ownership={active.aiBrowserOwnership}
              stageRect={stageRect}
              surface="full"
              portalId={active.id}
              persistWhileWorking
            />
          </>
        );
      }
      if (!active?.computerUse) return null;
      const cuState = active.computerUse;
      const effOwnership = cuState.ownership === "stoppedByPerson" ? "user" : cuState.ownership;
      return (
        <>
          <AiBrowserCursorTrailLayer
            cursor={cuState.cursor}
            ownership={effOwnership}
            stageRect={stageRect}
            surface="full"
            spaceId={cuState.sessionId}
            portalId={active.id}
            persistWhileWorking={false}
            trailHoldMs={CURSOR_TRAIL_EPHEMERAL_HOLD_MS}
          />
          <AiBrowserCursorOverlay
            cursor={cuState.cursor}
            ownership={effOwnership}
            stageRect={stageRect}
            surface="full"
            spaceId={cuState.sessionId}
            portalId={active.id}
            persistWhileWorking
          />
        </>
      );
    },
    [active],
  );

  if (pendingLink) {
    const transport = describeHostTransport(directMap[hostId], directMeta[hostId]);
    return (
      <div className="portal-tab-empty" data-testid="portal-tab-pending">
        <RefreshCw size={22} className="pk-spin" />
        <div>正在「{hostDeviceName}」打开远程网页…</div>
        <div className="mono faint">{pendingLink.displayHost}</div>
        <div className="faint">
          {transport.via === "direct" ? `${transport.label} · 正在同步画面` : "通过中继连接来源电脑（后台自动探测直连）"}
        </div>
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <div className="portal-tab-empty">
        <Clock size={24} className="faint" />
        <div>该实例当前没有活动的预览小窗</div>
        <div className="faint">终端打开的网页、窗口和浏览器会话会按时间收录在这里。</div>
      </div>
    );
  }

  return (
    <div className="portal-tab-pane">
      <div className="portal-tab-strip" role="tablist" aria-label="按时间排列的实例预览窗口">
        {items.map((it) => {
          const isOn = active?.id === it.id;
          const ts = selectPortalOpenedAt(portalStore.get(), it.hostId, it.id) ?? it.updatedAt ?? it.createdAt;
          return (
            <PocketHintButton
              key={it.id}
              type="button"
              role="tab"
              aria-selected={isOn}
              className={`portal-tab-pill${isOn ? " active" : ""}`}
              tooltip={formatPortalTooltipTitle(it)}
              onClick={() => onSelectPortalId(it.id)}
            >
              {portalTabIcon(it)}
              <span className="truncate">{formatPortalDisplayTitle(it)}</span>
              <span className="portal-tab-time">{relTime(ts)}</span>
            </PocketHintButton>
          );
        })}
        {active ? (
          <div className="portal-tab-strip-acts">
            {active.url ? (
              <PocketIconButton
                size="sm"
                tooltip="在外部浏览器打开"
                onClick={() => void openExternalUrl(active.url!)}
              >
                <ExternalLink size={13} />
              </PocketIconButton>
            ) : null}
            {active.kind === "window" && effectiveControlMode !== "view" ? (
              <PocketIconButton
                size="sm"
                active={pointerLockActive}
                tooltip={pointerLockActive ? "退出精准相对锁定 (Esc)" : "开启精准相对锁定（零漂移，按 Esc 退出）"}
                onClick={() => {
                  if (controlMode !== "pointer") setControlMode("pointer");
                  setPointerLockActive((v) => !v);
                }}
              >
                <Crosshair size={13} />
              </PocketIconButton>
            ) : null}
            <PocketIconButton
              size="sm"
              tooltip={active.egoSpace?.pagePreview ? "放大查看（只读）" : "放大并操作"}
              onClick={() => onExpandModal(active.id, active.hostId)}
            >
              <Maximize2 size={13} />
            </PocketIconButton>
            <PocketIconButton
              size="sm"
              tooltip="关闭当前回传"
              onClick={() => void closePortalSurface(active.hostId, active.id)}
            >
              <Trash2 size={13} />
            </PocketIconButton>
          </div>
        ) : null}
      </div>

      {cu ? (
        <PortalCuOwnershipBar
          cu={cu}
          testIdPrefix="portal-tab"
          busy={cuBusy}
          isLocalPhysicalWindow={controlPolicy.isLocalPhysicalWindow}
          controlMode={controlMode}
          attributionLabel="Daily-AC/opencu · MIT"
          onToggleLocalPassthrough={() => setControlMode((prev) => (prev === "view" ? "pointer" : "view"))}
          onAction={(action) => void handleCuAction(action)}
        />
      ) : null}

      {active && (active.kind === "browser" || active.kind === "window") ? (
        <div className="portal-tab-stage-wrap">
          <PortalRemoteStage
            item={active}
            frame={frame}
            controlMode={effectiveControlMode}
            showRemoteCursor={!showCuGhostCursor}
            hasExternalGhostPointer={showCuGhostCursor}
            agentCursorActive={showCuGhostCursor || undefined}
            zoom={zoom}
            pan={pan}
            onPanChange={setPan}
            onZoomChange={setZoom}
            latchedMods={[]}
            onConsumeLatchedMods={() => {}}
            onSendInput={handleSendInput}
            pointerLockActive={pointerLockActive && effectiveControlMode === "pointer"}
            onPointerLockChange={setPointerLockActive}
            renderStageOverlay={cu || active?.egoSpace?.pagePreview ? renderCuCursorOverlay : undefined}
            placeholder={
              <div className="portal-stage-placeholder">
                {portalTabIcon(active)}
                <div>{active.streamError ? "暂时无法获取远端画面" : "正在同步实时画面…"}</div>
                {active.streamError ? <div className="faint">{active.streamError}</div> : null}
                <PocketButton
                  size="sm"
                  variant="soft"
                  disabled={retrying}
                  onClick={() => {
                    setRetrying(true);
                    void capturePortalFrameOnce(active.hostId, active.id, { maxWidth: 1440, quality: 68 })
                      .catch((e: Error) => toast(e.message || "重试失败", true))
                      .finally(() => setRetrying(false));
                  }}
                >
                  <RefreshCw size={12} className={retrying ? "pk-spin" : undefined} />
                  <span>重试捕获</span>
                </PocketButton>
              </div>
            }
          />
        </div>
      ) : active ? (
        <div className="portal-tab-stage-wrap">
          <div className="portal-file-head" data-testid="portal-file-head">
            <span className="mono truncate grow" title={active.targetPath || active.title}>
              {active.targetPath || active.title}
            </span>
            <div className="portal-file-head-actions">
              {fileHead?.editing && fileHead.dirty ? (
                <span className="file-head-dirty-pill" data-testid="portal-file-dirty-pill">
                  <span className="file-head-dirty-dot" aria-hidden="true" />
                  <span>未保存</span>
                </span>
              ) : null}
              {fileHead && fileHead.size != null ? (
                <span className="faint num portal-file-head-size">
                  {fileHead.size >= 1024 ? `${Math.round(fileHead.size / 1024)} KB` : `${fileHead.size} B`}
                </span>
              ) : null}
              {(fileHead?.canPreview || fileHead?.isMd) ? (
                <div className="v3-mode-switch" data-fluid-thumb="1" role="group" aria-label="视图">
                  <FluidSegThumb activeKey={fileHead.editing ? "edit" : fileHead.preview ? "preview" : "source"} activeSelector=".v3-mode-btn.on" insetPx={0} className="v3-seg-thumb" />
                  <button
                    type="button"
                    className={`v3-mode-btn v3-pane-mode-text${!fileHead.editing && fileHead.preview ? " on" : ""}`}
                    aria-pressed={!fileHead.editing && fileHead.preview}
                    onClick={() => fileHead.setPreview(true)}
                  >
                    {fileHead.previewLabel || "预览"}
                  </button>
                  {!fileHead.canEdit || !fileHead.startEdit ? (
                    <button
                      type="button"
                      className={`v3-mode-btn v3-pane-mode-text${!fileHead.editing && !fileHead.preview ? " on" : ""}`}
                      aria-pressed={!fileHead.editing && !fileHead.preview}
                      onClick={() => fileHead.setPreview(false)}
                    >
                      源码
                    </button>
                  ) : null}
                  {fileHead.canEdit && fileHead.startEdit ? (
                    <button
                      type="button"
                      className={`v3-mode-btn v3-pane-mode-text${fileHead.editing ? " on" : ""}`}
                      aria-pressed={Boolean(fileHead.editing)}
                      onClick={() => {
                        if (!fileHead.editing) fileHead.startEdit?.();
                      }}
                    >
                      编辑
                    </button>
                  ) : null}
                </div>
              ) : fileHead?.canEdit && !fileHead.editing && fileHead.startEdit ? (
                <button
                  type="button"
                  className="file-head-btn soft"
                  title="在线编辑该文件"
                  onClick={() => fileHead.startEdit?.()}
                >
                  <Pencil size={12} />
                  <span>编辑</span>
                </button>
              ) : null}
              {fileHead?.readOnlyReason ? (
                <button
                  type="button"
                  className="file-head-readonly-pill"
                  data-testid="file-readonly-badge"
                  title={`只读：${fileHead.readOnlyReason}`}
                  aria-label={`只读：${fileHead.readOnlyReason}`}
                  onClick={() => toast(`只读：${fileHead.readOnlyReason}`)}
                >
                  <Lock size={11} aria-hidden="true" />
                  <span>只读</span>
                </button>
              ) : null}
              {fileHead?.editing ? (
                <>
                  {fileHead.dirty ? (
                    <button
                      type="button"
                      className="file-head-btn"
                      disabled={Boolean(fileHead.saving)}
                      title="放弃未保存的修改"
                      onClick={() => fileHead.cancelEdit?.()}
                    >
                      <X size={12} />
                      <span>放弃修改</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="file-head-btn primary"
                    data-testid="portal-file-save-btn"
                    disabled={Boolean(fileHead.saving) || !fileHead.dirty}
                    title={`保存（${platform === "macos" ? "⌘S" : "Ctrl+S"}）`}
                    onClick={() => void fileHead.saveEdit?.()}
                  >
                    <Save size={12} />
                    <span>{fileHead.saving ? "保存中…" : "保存"}</span>
                  </button>
                </>
              ) : null}
            </div>
          </div>
          <FileViewer
            key={`${active.hostId}:${active.targetPath || active.title}`}
            tab={{ path: active.targetPath || active.title, title: active.title, absPath: active.targetPath, deviceId: active.hostId }}
            agent={agent}
            embedded
            onHeadState={setFileHead}
          />
        </div>
      ) : null}
    </div>
  );
}
