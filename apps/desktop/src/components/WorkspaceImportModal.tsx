import { memo, useCallback, useEffect, useId, useMemo, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  FileJson,
  FolderInput,
  FolderOpen,
  Laptop,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import type { Device } from "@herdr-pocket/protocol";
import {
  PocketBadge,
  PocketButton,
  PocketCheckbox,
  PocketInput,
  PocketModal,
  PocketSelect,
  PocketTextarea,
  useToast,
  type SelectOption,
} from "./PocketUI";
import { useLocalHostDeviceId } from "../lib/fonts";
import { createStore, liveStore, settingsStore } from "../lib/store";
import { isMockServer } from "../lib/mock";
import {
  OPEN_WORKSPACE_IMPORT_EVENT,
  WORKSPACE_IMPORT_DEMO_NOTICE,
  WORKSPACE_IMPORT_READONLY_NOTICE,
  closeWorkspaceImportModal,
  discoverImportableWorkspaces,
  formatImportSkipReason,
  formatUndoSkipReason,
  formatWorkspaceImportError,
  hostExplicitlyBlocksWorkspaceWrite,
  importDiscoveredWorkspaces,
  isCandidateSelectable,
  normalizeWorkspaceImportRoots,
  openWorkspaceImportModal,
  selectDefaultImportHostId,
  undoWorkspaceImport,
  validateDiscoverImportableParams,
  workspaceImportModalStore,
  type DiscoverImportableWorkspacesResult,
  type ImportDiscoveredWorkspacesResult,
  type UndoWorkspaceImportResult,
  type WorkspaceImportCandidate,
  type WorkspaceImportRpcCaller,
  type WorkspaceImportSourceKind,
} from "../lib/workspaceImportClient";

/** Tracks mounted modal hosts so only the topmost instance renders a PocketModal (`visibleModalCount <= 1`). */
const importModalHostStackStore = createStore<{ ids: string[] }>({ ids: [] });

function conflictMeta(conflict: WorkspaceImportCandidate["conflict"]): {
  label: string;
  tone: "mint" | "neutral" | "warn" | "blush";
} {
  switch (conflict) {
    case "none":
      return { label: "可导入", tone: "mint" };
    case "same_folder":
      return { label: "已存在", tone: "neutral" };
    case "same_name_diff_folder":
      return { label: "同名异目录", tone: "warn" };
    case "unreadable":
    default:
      return { label: "不可读取", tone: "blush" };
  }
}

export interface WorkspaceImportModalProps {
  /** Optional RPC override for deterministic testing. */
  callRpc?: WorkspaceImportRpcCaller;
}

export const WorkspaceImportModal = memo(function WorkspaceImportModal({
  callRpc,
}: WorkspaceImportModalProps = {}) {
  const hostMountId = useId();
  const mountedIds = importModalHostStackStore.use((s) => s.ids);
  const isActiveHost = mountedIds.length === 0 || mountedIds[mountedIds.length - 1] === hostMountId;

  const toast = useToast();
  const modalState = workspaceImportModalStore.use((s) => s);
  const devices = liveStore.use((s) => s.devices);
  const server = settingsStore.use((s) => s.server);
  const localHostId = useLocalHostDeviceId();
  const demoMode = Boolean(server && isMockServer(server));

  const [selectedHostId, setSelectedHostId] = useState<string>("");
  const [sourceKind, setSourceKind] = useState<WorkspaceImportSourceKind>("directory");
  const [rootsText, setRootsText] = useState<string>("");
  const [archivePath, setArchivePath] = useState<string>("");
  const [scanning, setScanning] = useState(false);
  const [importing, setImporting] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [plan, setPlan] = useState<DiscoverImportableWorkspacesResult | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [renames, setRenames] = useState<Record<string, string>>({});
  const [importResult, setImportResult] = useState<ImportDiscoveredWorkspacesResult | null>(null);
  const [undoResult, setUndoResult] = useState<UndoWorkspaceImportResult | null>(null);

  useEffect(() => {
    importModalHostStackStore.set((prev) => ({
      ids: [...prev.ids.filter((id) => id !== hostMountId), hostMountId],
    }));
    return () => {
      importModalHostStackStore.set((prev) => ({
        ids: prev.ids.filter((id) => id !== hostMountId),
      }));
    };
  }, [hostMountId]);

  useEffect(() => {
    if (typeof window === "undefined" || !isActiveHost) return;
    const onOpenEvent = (event: Event) => {
      const detail = (event as CustomEvent<{ deviceId?: string | null } | string | null>).detail;
      const targetDeviceId =
        typeof detail === "string"
          ? detail
          : detail && typeof detail === "object" && typeof detail.deviceId === "string"
            ? detail.deviceId
            : null;
      openWorkspaceImportModal(targetDeviceId);
    };
    window.addEventListener(OPEN_WORKSPACE_IMPORT_EVENT, onOpenEvent);
    return () => window.removeEventListener(OPEN_WORKSPACE_IMPORT_EVENT, onOpenEvent);
  }, [isActiveHost]);

  const hosts = useMemo(
    () => Object.values(devices).filter((d): d is Device => Boolean(d && d.kind === "host")),
    [devices],
  );

  const hostOptions = useMemo<SelectOption[]>(
    () =>
      hosts.map((host) => ({
        value: host.id,
        label: host.name || host.id,
        badge: host.online ? "在线" : "离线",
      })),
    [hosts],
  );

  useEffect(() => {
    if (!modalState.open) return;
    const nextHost = selectDefaultImportHostId(devices, modalState.deviceId, localHostId);
    setSelectedHostId((cur) => {
      if (modalState.deviceId && devices[modalState.deviceId]?.kind === "host") return modalState.deviceId;
      if (cur && devices[cur]?.kind === "host") return cur;
      return nextHost;
    });
    setErrorMessage(null);
  }, [modalState.open, modalState.deviceId, devices, localHostId]);

  const resetResults = useCallback(() => {
    setPlan(null);
    setSelectedIds([]);
    setRenames({});
    setImportResult(null);
    setUndoResult(null);
    setErrorMessage(null);
  }, []);

  const parsedRoots = useMemo(() => normalizeWorkspaceImportRoots(rootsText), [rootsText]);
  const validation = useMemo(
    () =>
      validateDiscoverImportableParams({
        sourceKind,
        roots: parsedRoots,
        archivePath,
      }),
    [sourceKind, parsedRoots, archivePath],
  );

  const effectiveHostId = selectedHostId || selectDefaultImportHostId(devices, modalState.deviceId, localHostId);
  const selectedHost = effectiveHostId ? devices[effectiveHostId] : undefined;
  const hostOnline = Boolean(selectedHost?.online);
  const writeBlocked = Boolean(selectedHost && hostExplicitlyBlocksWorkspaceWrite(selectedHost));
  const canDiscover = Boolean(effectiveHostId && hostOnline && validation.ok && !scanning && !importing && !undoing);

  const selectableCandidates = useMemo(
    () => (plan ? plan.candidates.filter(isCandidateSelectable) : []),
    [plan],
  );

  const candidateById = useMemo(() => {
    const map = new Map<string, WorkspaceImportCandidate>();
    for (const c of plan?.candidates ?? []) map.set(c.candidateId, c);
    return map;
  }, [plan]);

  const createdSpaceById = useMemo(() => {
    const map = new Map<string, { name: string; folder: string }>();
    for (const item of importResult?.created ?? []) {
      map.set(item.spaceId, { name: item.name, folder: item.folder });
    }
    return map;
  }, [importResult]);

  const handleDiscover = async () => {
    if (!effectiveHostId) {
      setErrorMessage("请先选择一台在线电脑主机");
      return;
    }
    if (!validation.ok) {
      setErrorMessage(validation.reason);
      return;
    }
    setScanning(true);
    setErrorMessage(null);
    setImportResult(null);
    setUndoResult(null);
    try {
      const result = await discoverImportableWorkspaces(effectiveHostId, {
        sourceKind,
        roots: parsedRoots,
        archivePath: sourceKind === "archive" ? archivePath.trim() : undefined,
        callRpc,
      });
      setPlan(result);
      const initialSelected = result.candidates
        .filter((c) => c.conflict === "none" || c.conflict === "same_name_diff_folder")
        .map((c) => c.candidateId);
      setSelectedIds(initialSelected);
      const nextRenames: Record<string, string> = {};
      for (const c of result.candidates) {
        if (c.conflict === "same_name_diff_folder") {
          nextRenames[c.candidateId] = `${c.name}-导入`;
        }
      }
      setRenames(nextRenames);
    } catch (err) {
      setPlan(null);
      setSelectedIds([]);
      setErrorMessage(formatWorkspaceImportError(err));
    } finally {
      setScanning(false);
    }
  };

  const toggleCandidate = (candidate: WorkspaceImportCandidate) => {
    if (!isCandidateSelectable(candidate)) return;
    setSelectedIds((prev) =>
      prev.includes(candidate.candidateId)
        ? prev.filter((id) => id !== candidate.candidateId)
        : [...prev, candidate.candidateId],
    );
  };

  const handleImport = async () => {
    if (!plan || !effectiveHostId || selectedIds.length === 0) return;
    setImporting(true);
    setErrorMessage(null);
    setUndoResult(null);
    try {
      const filteredRenames: Record<string, string> = {};
      for (const id of selectedIds) {
        const candidate = candidateById.get(id);
        const draftName = (renames[id] ?? "").trim();
        if (candidate?.conflict === "same_name_diff_folder" && draftName) {
          filteredRenames[id] = draftName;
        }
      }
      const res = await importDiscoveredWorkspaces(
        effectiveHostId,
        {
          planId: plan.planId,
          candidateIds: selectedIds,
          ...(Object.keys(filteredRenames).length > 0 ? { renames: filteredRenames } : {}),
        },
        callRpc ? { callRpc } : undefined,
      );
      setImportResult(res);
      toast(`已导入 ${res.created.length} 个工作区`);
    } catch (err) {
      setErrorMessage(formatWorkspaceImportError(err));
    } finally {
      setImporting(false);
    }
  };

  const handleUndo = async () => {
    if (!importResult || !effectiveHostId) return;
    setUndoing(true);
    setErrorMessage(null);
    try {
      const res = await undoWorkspaceImport(
        effectiveHostId,
        importResult.importId,
        callRpc ? { callRpc } : undefined,
      );
      setUndoResult(res);
      toast(`已撤销 ${res.undone.length} 个工作区`);
    } catch (err) {
      setErrorMessage(formatWorkspaceImportError(err));
    } finally {
      setUndoing(false);
    }
  };

  if (!isActiveHost || !modalState.open) return null;

  return (
    <PocketModal
      open={modalState.open}
      onOpenChange={(open) => {
        if (!open && !importing && !undoing) {
          closeWorkspaceImportModal();
        }
      }}
      title="从本机已有工作区导入"
      subtitle="只读扫描你指定的目录范围或本机已有工作区档案，仅创建空间条目，不修改原文件也不自动启动终端"
      width={600}
      className="workspace-import-modal"
    >
      <div className="stack" data-testid="workspace-import-modal" style={{ gap: 12 }}>
        {demoMode && !callRpc ? (
          <div
            data-testid="workspace-import-demo-banner"
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: 8,
              padding: "9px 12px",
              borderRadius: 10,
              border: "1px solid var(--divider)",
              background: "var(--surface-2)",
              color: "var(--muted)",
              fontSize: 12,
              lineHeight: 1.5,
            }}
          >
            <AlertCircle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>{WORKSPACE_IMPORT_DEMO_NOTICE}</span>
          </div>
        ) : null}

        {/* Host selector & source mode switcher */}
        <div className="stack" style={{ gap: 8 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
            <span style={{ fontSize: 12, fontWeight: 650, color: "var(--muted)" }}>目标电脑主机</span>
            <div style={{ flex: 1, minWidth: 200 }}>
              <PocketSelect
                size="sm"
                value={effectiveHostId}
                onValueChange={(next) => {
                  setSelectedHostId(next);
                  resetResults();
                }}
                options={hostOptions}
                placeholder={hosts.length === 0 ? "暂无已连接的电脑主机" : "选择电脑主机…"}
                prefixIcon={<Laptop size={13} />}
                ariaLabel="选择目标电脑主机"
                disabled={hosts.length === 0 || scanning || importing || undoing}
              />
            </div>
          </div>

          <div
            role="tablist"
            aria-label="扫描来源方式"
            style={{ display: "flex", gap: 6, flexWrap: "wrap" }}
          >
            <PocketButton
              size="sm"
              variant={sourceKind === "directory" ? "primary" : "soft"}
              role="tab"
              aria-selected={sourceKind === "directory"}
              data-testid="workspace-import-mode-directory"
              disabled={scanning || importing || undoing}
              onClick={() => {
                setSourceKind("directory");
                resetResults();
              }}
            >
              <FolderOpen size={13} />
              <span>扫描本机目录</span>
            </PocketButton>
            <PocketButton
              size="sm"
              variant={sourceKind === "archive" ? "primary" : "soft"}
              role="tab"
              aria-selected={sourceKind === "archive"}
              data-testid="workspace-import-mode-archive"
              disabled={scanning || importing || undoing}
              onClick={() => {
                setSourceKind("archive");
                resetResults();
              }}
            >
              <FileJson size={13} />
              <span>从工作区记录文件导入</span>
            </PocketButton>
          </div>
        </div>

        {/* Explicit scoped input fields (never silently scans whole machine) */}
        {sourceKind === "directory" ? (
          <div className="stack" style={{ gap: 6 }}>
            <label
              htmlFor="workspace-import-roots-input"
              style={{ fontSize: 12, fontWeight: 650, color: "var(--ink)" }}
            >
              目标电脑绝对目录（每行一个）
            </label>
            <PocketTextarea
              id="workspace-import-roots-input"
              mono
              rows={3}
              data-testid="workspace-import-roots-input"
              value={rootsText}
              disabled={scanning || importing || undoing}
              onChange={(e) => {
                setRootsText(e.target.value);
                setErrorMessage(null);
              }}
              placeholder={"/workspace/projects\n/workspace/services"}
            />
            <div style={{ fontSize: 11.5, color: "var(--faint)", lineHeight: 1.5 }} data-testid="workspace-import-scope-note">
              仅扫描你指定的目录范围，不会全盘遍历你的电脑；只读发现工作区元数据，不会修改原目录文件。
            </div>
          </div>
        ) : (
          <div className="stack" style={{ gap: 8 }}>
            <div className="stack" style={{ gap: 4 }}>
              <label
                htmlFor="workspace-import-archive-input"
                style={{ fontSize: 12, fontWeight: 650, color: "var(--ink)" }}
              >
                本机已有工作区记录文件绝对路径
              </label>
              <PocketInput
                id="workspace-import-archive-input"
                mono
                data-testid="workspace-import-archive-input"
                value={archivePath}
                disabled={scanning || importing || undoing}
                onChange={(e) => {
                  setArchivePath(e.target.value);
                  setErrorMessage(null);
                }}
                placeholder="/workspace/workspaces.json"
              />
            </div>
            <div className="stack" style={{ gap: 4 }}>
              <label
                htmlFor="workspace-import-archive-roots-input"
                style={{ fontSize: 12, fontWeight: 650, color: "var(--muted)" }}
              >
                允许解析的根目录范围（可选，每行一个）
              </label>
              <PocketTextarea
                id="workspace-import-archive-roots-input"
                mono
                rows={2}
                data-testid="workspace-import-archive-roots-input"
                value={rootsText}
                disabled={scanning || importing || undoing}
                onChange={(e) => {
                  setRootsText(e.target.value);
                  setErrorMessage(null);
                }}
                placeholder="留空则仅允许解析记录文件所在目录及其子目录"
              />
            </div>
            <div style={{ fontSize: 11.5, color: "var(--faint)", lineHeight: 1.5 }} data-testid="workspace-import-scope-note">
              仅扫描你指定的目录范围（未填写根目录时仅限记录文件父目录），不会全盘遍历你的电脑；越界路径会被主机端拒绝。
            </div>
          </div>
        )}

        <div className="row wrap" style={{ justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <span style={{ fontSize: 11.5, color: "var(--muted)", minWidth: 0 }}>
            {!effectiveHostId
              ? "请先连接一台电脑主机"
              : !hostOnline
                ? "所选电脑主机当前离线，请切换在线主机"
                : !validation.ok
                  ? validation.reason
                  : "已就绪，点击开始只读扫描"}
          </span>
          <PocketButton
            size="sm"
            variant="soft"
            data-testid="workspace-import-discover-btn"
            disabled={!canDiscover}
            onClick={() => void handleDiscover()}
          >
            <RefreshCw size={13} />
            <span>{scanning ? "扫描中…" : "开始只读扫描"}</span>
          </PocketButton>
        </div>

        {errorMessage ? (
          <div
            role="alert"
            data-testid="workspace-import-error"
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: 8,
              padding: "9px 12px",
              borderRadius: 10,
              border: "1px solid var(--line-pink)",
              background: "var(--accent-soft)",
              color: "var(--accent-text)",
              fontSize: 12,
              lineHeight: 1.5,
            }}
          >
            <AlertCircle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>{errorMessage}</span>
          </div>
        ) : null}

        {/* Discovered candidates preview */}
        {plan ? (
          <div
            className="stack"
            data-testid="workspace-import-candidates"
            style={{
              gap: 8,
              padding: 10,
              borderRadius: 12,
              border: "1px solid var(--divider)",
              background: "var(--surface-2)",
            }}
          >
            <div className="row wrap" style={{ justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: 12, fontWeight: 650, color: "var(--ink)" }}>
                共发现 {plan.candidates.length} 个工作区，已选 {selectedIds.length} 个
              </span>
              {selectableCandidates.length > 0 ? (
                <div className="row" style={{ gap: 6 }}>
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    disabled={importing || undoing}
                    onClick={() => setSelectedIds(selectableCandidates.map((c) => c.candidateId))}
                  >
                    全选可导入
                  </PocketButton>
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    disabled={importing || undoing || selectedIds.length === 0}
                    onClick={() => setSelectedIds([])}
                  >
                    清空
                  </PocketButton>
                </div>
              ) : null}
            </div>

            {plan.candidates.length === 0 ? (
              <div style={{ fontSize: 12, color: "var(--muted)", padding: "8px 2px" }}>
                指定范围内未发现可导入的工作区条目。
              </div>
            ) : (
              <div className="stack" style={{ gap: 6, maxHeight: 240, overflowY: "auto" }}>
                {plan.candidates.map((candidate) => {
                  const selectable = isCandidateSelectable(candidate);
                  const checked = selectable && selectedIds.includes(candidate.candidateId);
                  const badge = conflictMeta(candidate.conflict);
                  return (
                    <div
                      key={candidate.candidateId}
                      data-testid="workspace-import-candidate-row"
                      data-candidate-id={candidate.candidateId}
                      data-conflict={candidate.conflict}
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 6,
                        padding: "8px 10px",
                        borderRadius: 10,
                        border: "1px solid var(--divider)",
                        background: "var(--surface)",
                        opacity: selectable ? 1 : 0.72,
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                        <PocketCheckbox
                          checked={checked}
                          disabled={!selectable || importing || undoing}
                          ariaLabel={`选择工作区 ${candidate.name}`}
                          onCheckedChange={() => toggleCandidate(candidate)}
                        />
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", minWidth: 0 }}>
                            <span className="truncate" style={{ fontSize: 12.5, fontWeight: 650, color: "var(--ink)" }}>
                              {candidate.name}
                            </span>
                            {candidate.groupName ? (
                              <PocketBadge tone="lav">{candidate.groupName}</PocketBadge>
                            ) : null}
                            <PocketBadge tone={badge.tone}>{badge.label}</PocketBadge>
                          </div>
                          <div className="mono truncate" style={{ fontSize: 11, color: "var(--faint)", marginTop: 2 }}>
                            {candidate.folder}
                          </div>
                        </div>
                      </div>

                      {candidate.conflict === "same_name_diff_folder" && checked ? (
                        <div style={{ display: "flex", alignItems: "center", gap: 8, paddingLeft: 24 }}>
                          <span style={{ fontSize: 11.5, color: "var(--muted)", flexShrink: 0 }}>导入名称</span>
                          <PocketInput
                            data-testid="workspace-import-rename-input"
                            value={renames[candidate.candidateId] ?? ""}
                            disabled={importing || undoing}
                            onChange={(e) =>
                              setRenames((prev) => ({
                                ...prev,
                                [candidate.candidateId]: e.target.value,
                              }))
                            }
                            placeholder={`输入新的空间名称（原名：${candidate.name}）`}
                          />
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : null}

        {/* Post-import summary with 1-click undo */}
        {importResult ? (
          <div
            className="stack"
            data-testid="workspace-import-summary"
            style={{
              gap: 8,
              padding: 10,
              borderRadius: 12,
              border: "1px solid var(--divider)",
              background: "var(--surface-2)",
            }}
          >
            <div className="row wrap" style={{ justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <div className="row" style={{ gap: 6, alignItems: "center" }}>
                <CheckCircle2 size={14} style={{ color: "var(--mint-text, var(--ink))" }} />
                <span style={{ fontSize: 12.5, fontWeight: 650, color: "var(--ink)" }}>
                  已导入 {importResult.created.length} 个工作区
                  {importResult.skipped.length > 0 ? `，跳过 ${importResult.skipped.length} 个` : ""}
                </span>
              </div>
              {importResult.created.length > 0 && !undoResult ? (
                <PocketButton
                  size="sm"
                  variant="soft"
                  data-testid="workspace-import-undo-btn"
                  disabled={undoing}
                  onClick={() => void handleUndo()}
                >
                  <RotateCcw size={12} />
                  <span>{undoing ? "撤销中…" : "撤销本次导入"}</span>
                </PocketButton>
              ) : null}
            </div>

            {importResult.created.length > 0 ? (
              <div className="stack" style={{ gap: 4 }}>
                {importResult.created.map((item) => (
                  <div
                    key={item.spaceId}
                    data-testid="workspace-import-created-row"
                    style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5, minWidth: 0 }}
                  >
                    <PocketBadge tone="mint">已创建</PocketBadge>
                    <span className="truncate" style={{ fontWeight: 600, color: "var(--ink)" }}>{item.name}</span>
                    {item.groupName ? <PocketBadge tone="lav">{item.groupName}</PocketBadge> : null}
                    <span className="mono truncate" style={{ color: "var(--faint)", flex: 1 }}>{item.folder}</span>
                  </div>
                ))}
              </div>
            ) : null}

            {importResult.skipped.length > 0 ? (
              <div className="stack" data-testid="workspace-import-skipped-list" style={{ gap: 4 }}>
                <span style={{ fontSize: 11.5, fontWeight: 650, color: "var(--muted)" }}>跳过条目</span>
                {importResult.skipped.map((item) => {
                  const matched = candidateById.get(item.candidateId);
                  return (
                    <div
                      key={`${item.candidateId}-${item.reason}`}
                      data-testid="workspace-import-skipped-row"
                      style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5, minWidth: 0 }}
                    >
                      <PocketBadge tone="warn">已跳过</PocketBadge>
                      <span className="mono truncate" style={{ color: "var(--ink)" }}>
                        {matched ? `${matched.name} (${item.candidateId})` : item.candidateId}
                      </span>
                      <span className="truncate" style={{ color: "var(--muted)", flex: 1 }}>
                        {formatImportSkipReason(item.reason)}
                      </span>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Post-undo summary */}
        {undoResult ? (
          <div
            className="stack"
            data-testid="workspace-import-undo-summary"
            style={{
              gap: 6,
              padding: 10,
              borderRadius: 12,
              border: "1px solid var(--divider)",
              background: "var(--surface)",
            }}
          >
            <div style={{ fontSize: 12, fontWeight: 650, color: "var(--ink)" }}>
              已撤销 {undoResult.undone.length} 个工作区
              {undoResult.skipped.length > 0 ? `，保留 ${undoResult.skipped.length} 个未撤销` : ""}
            </div>
            {undoResult.skipped.length > 0 ? (
              <div className="stack" style={{ gap: 4 }}>
                {undoResult.skipped.map((item) => {
                  const created = createdSpaceById.get(item.spaceId);
                  return (
                    <div
                      key={`${item.spaceId}-${item.reason}`}
                      data-testid="workspace-import-undo-skipped-row"
                      style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5, minWidth: 0 }}
                    >
                      <PocketBadge tone="neutral">未撤销</PocketBadge>
                      <span className="mono truncate" style={{ color: "var(--ink)" }}>
                        {created ? `${created.name} (${item.spaceId})` : item.spaceId}
                      </span>
                      <span className="truncate" style={{ color: "var(--muted)", flex: 1 }}>
                        {formatUndoSkipReason(item.reason)}
                      </span>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}

        {writeBlocked ? (
          <div data-testid="workspace-import-readonly-banner" style={{ fontSize: 11.5, color: "var(--muted)", padding: "7px 10px", borderRadius: 10, border: "1px solid var(--divider)", background: "var(--surface-2)", lineHeight: 1.5 }}>
            {WORKSPACE_IMPORT_READONLY_NOTICE}
          </div>
        ) : null}

        {/* Modal footer actions */}
        <div className="row wrap" style={{ justifyContent: "flex-end", gap: 8 }}>
          <PocketButton
            variant="ghost"
            disabled={importing || undoing}
            data-testid="workspace-import-close-btn"
            onClick={() => closeWorkspaceImportModal()}
          >
            关闭
          </PocketButton>
          <PocketButton
            variant="primary"
            data-testid="workspace-import-submit-btn"
            disabled={!plan || selectedIds.length === 0 || importing || undoing || writeBlocked}
            onClick={() => void handleImport()}
          >
            <FolderInput size={14} />
            <span>{importing ? "导入中…" : "导入已选工作区"}</span>
          </PocketButton>
        </div>
      </div>
    </PocketModal>
  );
});
