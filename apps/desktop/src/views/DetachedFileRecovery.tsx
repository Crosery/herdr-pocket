import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, Download, Link2, Save } from "lucide-react";
import type { Agent, FileEncoding } from "@herdr-pocket/protocol";
import { PocketButton, PocketModal, PocketSelect } from "../components/PocketUI";
import { liveStore } from "../lib/store";
import { isOptimisticAgentKey } from "../lib/optimisticAgents";
import {
  findSameHostSameRootWriteCandidates,
  triggerLocalDraftDownload,
} from "./detachedFileDraftRecovery";

export function useDetachedFileRecovery(opts: {
  agentKey?: string;
  agentDeviceId?: string;
  agentCwd?: string;
  canLocalDirectWrite: boolean;
  draft: string;
  fileEncoding: FileEncoding;
  title?: string;
  path: string;
  createUrl: (blob: Blob) => string;
  revokeUrl: (url: string) => void;
  revokeDelayMs: number;
  timers: Set<ReturnType<typeof setTimeout>>;
  toast: (msg: string, err?: boolean) => void;
}) {
  const { agentKey, agentDeviceId, agentCwd, canLocalDirectWrite, draft, fileEncoding, title, path, createUrl, revokeUrl, revokeDelayMs, timers, toast } = opts;
  const [rebindOpen, setRebindOpen] = useState(false);
  const liveAgentPresent = liveStore.use((s) =>
    !agentKey || !agentDeviceId ? true : (s.agents[agentDeviceId] ?? []).some((a) => a.key === agentKey),
  );
  const agentDisconnected = Boolean(agentKey && agentDeviceId && !canLocalDirectWrite && !liveAgentPresent);
  const sameRootSig = liveStore.use((s) =>
    !agentDisconnected
      ? ""
      : findSameHostSameRootWriteCandidates({
          sourceDeviceId: agentDeviceId,
          sourceAgentKey: agentKey,
          sourceCwd: agentCwd,
          agentsByHost: s.agents,
          devices: s.devices,
          isOptimistic: isOptimisticAgentKey,
        })
          .map((a) => `${a.key}:${a.updatedAt}`)
          .join("|"),
  );
  const sameRootCandidates = useMemo(() => {
    if (!agentDisconnected || !sameRootSig) return [] as Agent[];
    const live = liveStore.get();
    return findSameHostSameRootWriteCandidates({
      sourceDeviceId: agentDeviceId,
      sourceAgentKey: agentKey,
      sourceCwd: agentCwd,
      agentsByHost: live.agents,
      devices: live.devices,
      isOptimistic: isOptimisticAgentKey,
    });
  }, [agentCwd, agentDeviceId, agentDisconnected, agentKey, sameRootSig]);
  const handleExportLocalCopy = useCallback(() => {
    const res = triggerLocalDraftDownload({
      draft,
      encoding: fileEncoding,
      title,
      filePath: path,
      createUrl,
      revokeUrl,
      revokeDelayMs,
      timers,
    });
    toast(`已导出本地副本：${res.filename}`);
  }, [createUrl, draft, fileEncoding, path, revokeDelayMs, revokeUrl, timers, title, toast]);
  const hostLabel = agentDeviceId ? `${liveStore.get().devices[agentDeviceId]?.name || agentDeviceId} (${agentDeviceId})` : "-";
  return { agentDisconnected, sameRootCandidates, rebindOpen, setRebindOpen, handleExportLocalCopy, hostLabel };
}

export function DetachedFileRecoveryBanner({
  sourceCwd,
  candidatesCount,
  saving,
  onExportLocalCopy,
  onOpenRebindModal,
}: {
  sourceCwd?: string;
  candidatesCount: number;
  saving: boolean;
  onExportLocalCopy: () => void;
  onOpenRebindModal: () => void;
}) {
  return (
    <div
      className="inline-alert"
      data-testid="file-disconnected-recovery-bar"
      role="status"
      style={{
        margin: "6px 12px",
        padding: "8px 10px",
        borderRadius: 8,
        border: "1px solid var(--divider)",
        background: "var(--surface-2)",
        color: "var(--ink)",
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: "8px 10px",
        fontSize: "calc(12px * var(--ts, 1))",
      }}
    >
      <AlertTriangle size={14} aria-hidden="true" style={{ flexShrink: 0, color: "var(--primary)" }} />
      <div style={{ flex: "1 1 260px", minWidth: 0, lineHeight: 1.45 }}>
        <div style={{ fontWeight: 600 }}>原空间连接已关闭，内容尚未写入磁盘（草稿已保留）</div>
        <div style={{ color: "var(--muted)", marginTop: 2, overflowWrap: "anywhere" }}>
          {candidatesCount > 0 ? (
            <>
              同主机同目录{sourceCwd ? <span className="mono">（{sourceCwd}）</span> : null}存在运行中的连接，可显式确认后重新绑定并保存，或先导出本地副本。
            </>
          ) : (
            <>
              该目录{sourceCwd ? <span className="mono">（{sourceCwd}）</span> : null}暂无运行中连接，请先在该目录重新打开空间，或使用「复制全文 / 导出本地副本」带走草稿。
            </>
          )}
        </div>
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, flexShrink: 0 }}>
        <PocketButton
          size="sm"
          variant="soft"
          disabled={saving}
          data-testid="file-recovery-export-btn"
          onClick={onExportLocalCopy}
        >
          <Download size={12} />
          <span>导出本地副本</span>
        </PocketButton>
        {candidatesCount > 0 ? (
          <PocketButton
            size="sm"
            variant="primary"
            disabled={saving}
            data-testid="file-rebind-same-root-btn"
            onClick={onOpenRebindModal}
          >
            <Link2 size={12} />
            <span>重新绑定到同目录连接并保存</span>
          </PocketButton>
        ) : null}
      </div>
    </div>
  );
}

export function DetachedFileRebindModal({
  open,
  onOpenChange,
  hostLabel,
  sourceCwd,
  writePath,
  fileTitle,
  candidates,
  saving,
  onExportLocalCopy,
  onConfirmRebindSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostLabel: string;
  sourceCwd?: string;
  writePath: string;
  fileTitle: string;
  candidates: readonly Agent[];
  saving: boolean;
  onExportLocalCopy: () => void;
  onConfirmRebindSave: (target: Agent) => void;
}) {
  const [selectedKey, setSelectedKey] = useState<string>("");

  useEffect(() => {
    if (!open) return;
    setSelectedKey((prev) => (candidates.some((c) => c.key === prev) ? prev : (candidates[0]?.key ?? "")));
  }, [candidates, open]);

  const activeTarget = candidates.find((c) => c.key === selectedKey) ?? candidates[0] ?? null;

  return (
    <PocketModal
      open={open}
      onOpenChange={(next) => {
        if (!saving) onOpenChange(next);
      }}
      title="重新绑定到同目录连接并保存"
      subtitle="原空间连接已关闭，内容尚未写入磁盘（草稿已保留）。请核对下方目标主机与工作目录一致后再写入磁盘。"
      width={480}
    >
      <div
        data-testid="file-rebind-modal"
        style={{ display: "flex", flexDirection: "column", gap: 10, fontSize: "calc(12.5px * var(--ts, 1))" }}
      >
        <div
          style={{
            padding: "10px 12px",
            borderRadius: 8,
            border: "1px solid var(--divider)",
            background: "var(--surface-2)",
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", gap: 12 }}>
            <span style={{ color: "var(--muted)", flexShrink: 0 }}>目标主机</span>
            <span className="mono truncate" style={{ minWidth: 0 }}>{hostLabel}</span>
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 12 }}>
            <span style={{ color: "var(--muted)", flexShrink: 0 }}>同根工作目录</span>
            <span className="mono truncate" style={{ minWidth: 0 }}>{sourceCwd || "-"}</span>
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 12 }}>
            <span style={{ color: "var(--muted)", flexShrink: 0 }}>写入文件</span>
            <span className="mono truncate" style={{ minWidth: 0 }}>{writePath || fileTitle}</span>
          </div>
          {activeTarget ? (
            <div style={{ display: "flex", justifyContent: "space-between", gap: 12 }}>
              <span style={{ color: "var(--muted)", flexShrink: 0 }}>绑定连接</span>
              <span className="mono truncate" style={{ minWidth: 0 }}>
                {(activeTarget.title || activeTarget.name || activeTarget.localId)} · {activeTarget.localId}
              </span>
            </div>
          ) : null}
        </div>

        {candidates.length > 1 ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={{ color: "var(--muted)", fontSize: "calc(12px * var(--ts, 1))" }}>选择同目录运行中连接</span>
            <PocketSelect
              size="sm"
              value={activeTarget?.key ?? ""}
              onValueChange={setSelectedKey}
              options={candidates.map((c) => ({
                value: c.key,
                label: `${c.title || c.name || c.localId} (${c.localId})`,
              }))}
            />
          </div>
        ) : null}

        {!activeTarget ? (
          <div style={{ color: "var(--muted)", lineHeight: 1.5 }}>
            该同目录运行连接已下线，请先重新打开对应空间，或导出本地副本保存草稿。
          </div>
        ) : null}

        <div className="file-modal-actions">
          <PocketButton variant="ghost" disabled={saving} onClick={() => onOpenChange(false)}>
            取消
          </PocketButton>
          <PocketButton variant="soft" disabled={saving} onClick={onExportLocalCopy}>
            <Download size={13} />
            <span>导出本地副本</span>
          </PocketButton>
          <PocketButton
            variant="primary"
            disabled={saving || !activeTarget}
            data-testid="file-rebind-confirm-btn"
            onClick={() => {
              if (activeTarget) onConfirmRebindSave(activeTarget);
            }}
          >
            <Save size={13} />
            <span>{saving ? "保存中…" : "确认绑定并保存"}</span>
          </PocketButton>
        </div>
      </div>
    </PocketModal>
  );
}
