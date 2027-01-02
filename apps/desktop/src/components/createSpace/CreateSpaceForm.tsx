import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Folder, FolderGit2, FolderOpen, FolderTree, GitBranch } from "lucide-react";
import type { Device, LaunchOption, SpaceInfo } from "@herdr-pocket/protocol";
import { PocketBadge, PocketButton, PocketInput, PocketModal, PocketSelect, PocketSwitch, useToast } from "../PocketUI";
import { FolderExplorerModal, normalizeFolderKey } from "../FolderExplorerModal";
import { useImeKeyGuard } from "../../lib/composerKeys";
import { resolveLocalDirectLauncherArgv } from "../../lib/fastLocalCreate";
import { useLocalHostDeviceId } from "../../lib/fonts";
import { native } from "../../lib/native";
import { ensureDirectLinkNow, rpcCall } from "../../lib/relay";
import { liveStore } from "../../lib/store";
import { CreateSpaceHostBar } from "./CreateSpaceHostBar";
import type { OptimisticCreateSpaceRequest } from "./optimisticSpaceCreate";
import {
  DEFAULT_SPACE_LAUNCHERS,
  LAST_LAUNCHER_KEY,
  buildProjectQuickRows,
  canSubmitCreateSpaceNow,
  deriveWorktreeBranchSlug,
  formatMoreOptionsSummary,
  prewarmOnlineHostCreateSnapshots,
  resolveInitialLauncher,
  resolvePrimaryInputIntent,
  seedHostCreateSnapshot,
  shouldDirectCreateOnFolderPick,
  spaceFolderBasename,
  suggestUniqueSpaceName,
  writeHostCreateSnapshot,
  type CreatedAgentInfo,
} from "./spaceCreateCache";
import "../../styles/create-space.css";

export interface CreateSpaceFormProps {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  hosts: Device[];
  defaultHost: string | null;
  defaultSpace: string | null;
  preferNewSpace?: boolean;
  dataTour?: string;
  onCreated: (info: CreatedAgentInfo) => void;
  onStartOptimisticCreate?: (req: OptimisticCreateSpaceRequest) => boolean;
  onOpenExistingSpace?: (hostId: string, space: SpaceInfo) => void;
}

function readSavedLauncher(): string {
  try {
    return localStorage.getItem(LAST_LAUNCHER_KEY) || "";
  } catch {
    return "";
  }
}

export function CreateSpaceForm({
  open,
  onOpenChange,
  hosts,
  defaultHost,
  defaultSpace,
  preferNewSpace = false,
  dataTour = "create-agent-modal",
  onCreated,
  onStartOptimisticCreate,
  onOpenExistingSpace,
}: CreateSpaceFormProps) {
  const toast = useToast();
  const primaryIme = useImeKeyGuard();
  const spaceNameIme = useImeKeyGuard();
  const taskIme = useImeKeyGuard();
  const localHostId = useLocalHostDeviceId();
  const onlineHosts = useMemo(() => hosts.filter((h) => h.online), [hosts]);
  const hostsSig = useMemo(() => hosts.map((h) => `${h.id}:${h.online ? 1 : 0}`).join(","), [hosts]);

  const initialHostId = defaultHost || onlineHosts[0]?.id || hosts[0]?.id || "";
  const [hostId, setHostId] = useState(initialHostId);
  const isLocalHost = native.available() && Boolean(localHostId) && hostId === localHostId;

  const [spaces, setSpaces] = useState<SpaceInfo[]>([]);
  const [launchers, setLaunchers] = useState<LaunchOption[]>([...DEFAULT_SPACE_LAUNCHERS]);
  const [folders, setFolders] = useState<string[]>([]);
  const [spaceId, setSpaceId] = useState("");
  const [primaryInput, setPrimaryInput] = useState("");
  const [primaryTouched, setPrimaryTouched] = useState(false);
  const [spaceName, setSpaceName] = useState(defaultSpace || "");
  const [spaceNameTouched, setSpaceNameTouched] = useState(Boolean(defaultSpace));
  const [launcher, setLauncher] = useState("shell");
  const [launcherTouched, setLauncherTouched] = useState(false);
  const [moreOptionsOpen, setMoreOptionsOpen] = useState(false);
  const [browseOpen, setBrowseOpen] = useState(false);
  const [useWorktree, setUseWorktree] = useState(false);
  const [worktreeBranch, setWorktreeBranch] = useState("");
  const [branchTouched, setBranchTouched] = useState(false);
  const [task, setTask] = useState("");
  const [busy, setBusy] = useState(false);
  const [spaceState, setSpaceState] = useState<{ refreshing: boolean; error: string | null; canCreate: boolean; reason?: string }>({
    refreshing: false,
    error: null,
    canCreate: true,
  });

  // Reset modal session state on open; recover hostId automatically when hosts connect.
  useEffect(() => {
    if (!open) return;
    const h = defaultHost || onlineHosts[0]?.id || hosts[0]?.id || "";
    setHostId((prev) => (prev && hosts.some((x) => x.id === prev) ? prev : h));
  }, [open, defaultHost, hostsSig, hosts, onlineHosts]);

  useEffect(() => {
    if (!open) return;
    const h = defaultHost || onlineHosts[0]?.id || hosts[0]?.id || "";
    setHostId(h);
    setPrimaryInput("");
    setPrimaryTouched(false);
    setSpaceName(defaultSpace || "");
    setSpaceNameTouched(Boolean(defaultSpace));
    setLauncherTouched(false);
    setMoreOptionsOpen(!preferNewSpace && Boolean(defaultSpace));
    setUseWorktree(false);
    setWorktreeBranch("");
    setBranchTouched(false);
    setTask("");
    setBrowseOpen(false);
  }, [open, defaultHost, defaultSpace, preferNewSpace]);

  // Pre-warm online peer hosts' spaces/folders cache and nudge NetBird/LAN direct links on modal open.
  useEffect(() => {
    if (!open || onlineHosts.length <= 1) return;
    const peerIds = onlineHosts.map((h) => h.id).filter((id) => id !== hostId);
    if (peerIds.length === 0) return;
    for (const id of peerIds) {
      if (!localHostId || id !== localHostId) ensureDirectLinkNow(id, false);
    }
    void prewarmOnlineHostCreateSnapshots(peerIds, (id) => rpcCall(id, "spaces.list", {}));
  }, [open, hostsSig, hostId, localHostId, onlineHosts]);

  // 0ms SWR seed + non-blocking background spaces.list refresh (never wipes user input or disables submit).
  useEffect(() => {
    if (!open || !hostId) return;
    let cancelled = false;
    const seed = seedHostCreateSnapshot(hostId, liveStore.get().spaces);
    setSpaces(seed.spaces);
    setLaunchers(seed.launchers);
    setFolders(seed.folders);

    const saved = readSavedLauncher();
    setLauncher((prev) =>
      launcherTouched && prev
        ? prev
        : resolveInitialLauncher({
            preferNewSpace,
            hasExplicitSpace: Boolean(defaultSpace),
            launchers: seed.launchers,
            savedLauncher: saved,
          }),
    );

    const matchedSeed = defaultSpace ? seed.spaces.find((s) => s.name === defaultSpace) : undefined;
    if (preferNewSpace && !defaultSpace) {
      setSpaceId("");
    } else if (matchedSeed) {
      setSpaceId(matchedSeed.id);
      if (!primaryTouched && matchedSeed.folder) setPrimaryInput(matchedSeed.folder);
    } else if (!preferNewSpace && seed.spaces[0]) {
      setSpaceId(seed.spaces[0].id);
      if (!primaryTouched && seed.spaces[0].folder) setPrimaryInput(seed.spaces[0].folder);
    } else {
      setSpaceId("");
    }

    setSpaceState({ refreshing: true, error: null, canCreate: seed.canCreate, reason: seed.reason });
    void rpcCall(hostId, "spaces.list", {})
      .then((res) => {
        if (cancelled) return;
        const fresh = writeHostCreateSnapshot(hostId, res);
        setSpaces(fresh.spaces);
        setLaunchers(fresh.launchers);
        setFolders(fresh.folders);
        setLauncher((prev) => {
          if (launcherTouched && prev && fresh.launchers.some((l) => l.id === prev)) return prev;
          return resolveInitialLauncher({
            preferNewSpace,
            hasExplicitSpace: Boolean(defaultSpace),
            launchers: fresh.launchers,
            savedLauncher: readSavedLauncher(),
          });
        });
        if (!preferNewSpace || defaultSpace) {
          const matched = defaultSpace ? fresh.spaces.find((s) => s.name === defaultSpace) : undefined;
          const initialSpace = matched ?? fresh.spaces[0];
          setSpaceId((prev) => prev || initialSpace?.id || "");
          setPrimaryInput((prev) => {
            if (prev.trim()) return prev;
            return initialSpace?.folder || fresh.folders[0] || "";
          });
        }
        setSpaceState({ refreshing: false, error: null, canCreate: fresh.canCreate, reason: fresh.reason });
      })
      .catch((e: Error) => {
        if (cancelled) return;
        // Keep seeded launchers/spaces usable on transient refresh error; surface non-blocking notice only.
        setSpaceState((prev) => ({
          refreshing: false,
          error: e.message || "目录列表刷新失败，仍可直接命名创建",
          canCreate: prev.canCreate,
          reason: prev.reason,
        }));
      });
    return () => {
      cancelled = true;
    };
  }, [open, hostId, defaultSpace, preferNewSpace]);

  const knownFolders = useMemo(
    () => [...folders, ...spaces.map((s) => s.folder).filter((x): x is string => Boolean(x))],
    [folders, spaces],
  );
  const inputIntent = useMemo(
    () => resolvePrimaryInputIntent(primaryInput, knownFolders, spaces),
    [primaryInput, knownFolders, spaces],
  );
  const effectiveFolder = inputIntent.folder;

  const isCreatingSpace = preferNewSpace || !spaceId;
  const matchedSpaceObj = spaceId ? spaces.find((s) => s.id === spaceId) : undefined;
  const folderMatchesSpace = useMemo(() => {
    const norm = normalizeFolderKey(effectiveFolder);
    if (!norm) return undefined;
    return spaces.find((s) => s.folder && normalizeFolderKey(s.folder) === norm);
  }, [effectiveFolder, spaces]);

  const projectRows = useMemo(
    () => buildProjectQuickRows({ folders, spaces, query: primaryInput }),
    [folders, spaces, primaryInput],
  );

  const applyChosenFolder = (nextFolder: string, markTouched = true) => {
    setPrimaryInput(nextFolder);
    if (markTouched) setPrimaryTouched(true);
    const norm = normalizeFolderKey(nextFolder);
    const baseName = spaceFolderBasename(nextFolder);
    if (!norm) return;
    if (preferNewSpace && !defaultSpace) {
      setSpaceId("");
      if (!spaceNameTouched && baseName) {
        const nextName = suggestUniqueSpaceName(baseName, spaces);
        setSpaceName(nextName);
        if (!branchTouched) setWorktreeBranch(deriveWorktreeBranchSlug(nextName));
      }
      return;
    }
    const matched = spaces.find((s) => s.folder && normalizeFolderKey(s.folder) === norm);
    if (matched) {
      setSpaceId(matched.id);
    } else {
      setSpaceId("");
      if (!spaceNameTouched && baseName) setSpaceName(baseName);
    }
  };

  const submit = async (override?: { folder?: string; spaceName?: string; forceNewSpace?: boolean }) => {
    if (!canSubmitCreateSpaceNow({ hostId, launcher, busy, canCreate: spaceState.canCreate })) return;
    const effectiveSpaceId = override?.forceNewSpace ? "" : spaceId;
    const resolvedInput =
      override?.folder !== undefined
        ? {
            folder: override.folder.trim(),
            inferredSpaceName:
              override.spaceName?.trim() ||
              suggestUniqueSpaceName(spaceFolderBasename(override.folder.trim()) || "workspace", spaces),
          }
        : {
            folder: effectiveFolder,
            inferredSpaceName: inputIntent.inferredSpaceName,
          };

    if (useWorktree && !effectiveSpaceId && !resolvedInput.folder) {
      toast("创建独立 Git Worktree 需要先选择仓库目录", true);
      return;
    }
    setBusy(true);
    try {
      const cleanFolder = resolvedInput.folder;
      const folderBase = spaceFolderBasename(cleanFolder);
      const customName = spaceNameTouched ? spaceName.trim() : "";
      const resolvedSpaceName =
        (effectiveSpaceId ? matchedSpaceObj?.name : undefined) ||
        override?.spaceName?.trim() ||
        customName ||
        resolvedInput.inferredSpaceName ||
        spaceName.trim() ||
        folderBase ||
        "workspace";

      // Isolate launcher persistence: New Space default shell never overwrites New Agent's preference.
      if (!preferNewSpace || launcher !== "shell") {
        try {
          localStorage.setItem(LAST_LAUNCHER_KEY, launcher);
        } catch {
          // ignore storage restrictions
        }
      }
      const trimmedTask = launcher !== "shell" && task.trim() ? task.trim() : undefined;
      const directArgv = resolveLocalDirectLauncherArgv({
        launcher,
        isLocalDesktop: isLocalHost,
        useWorktree: !effectiveSpaceId && useWorktree && Boolean(worktreeBranch.trim()),
        hasTask: Boolean(trimmedTask),
      });
      if (directArgv !== null && effectiveSpaceId) {
        try {
          const localTabId = `tb${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
          const targetDir = cleanFolder || matchedSpaceObj?.folder || undefined;
          if (directArgv.length > 0 && targetDir) {
            await Promise.race([
              rpcCall(hostId, "workspace.preTrust", { folder: targetDir, launcher }).catch(() => undefined),
              new Promise<void>((r) => window.setTimeout(r, 320)),
            ]);
          }
          const created = await native.localTermCreateShell({
            cwd: targetDir,
            cols: 120,
            rows: 36,
            spaceName: resolvedSpaceName || undefined,
            spaceId: effectiveSpaceId,
            tabId: localTabId,
            ...(directArgv.length > 0 ? { argv: directArgv } : {}),
          });
          onOpenChange(false);
          setTask("");
          onCreated({
            agentKey: `${hostId}/hc:${created.terminal}`,
            terminalId: created.terminal,
            hostId,
            spaceId: effectiveSpaceId,
            tabId: localTabId,
            spaceName: resolvedSpaceName,
            folder: created.cwd || targetDir,
            launcher,
          });
          return;
        } catch {
          // Fall through seamlessly to hostd `agent.create` RPC.
        }
      }
      if (onStartOptimisticCreate) {
        const started = onStartOptimisticCreate({
          hostId,
          spaceId: effectiveSpaceId || undefined,
          spaceName: resolvedSpaceName,
          folder: cleanFolder || undefined,
          launcher,
          task: trimmedTask,
          ...(!effectiveSpaceId && useWorktree && worktreeBranch.trim() ? { worktreeBranch: worktreeBranch.trim() } : {}),
        });
        if (started) {
          onOpenChange(false);
          setTask("");
          return;
        }
      }
      const res = await rpcCall(
        hostId,
        "agent.create",
        {
          space: effectiveSpaceId || undefined,
          spaceName: effectiveSpaceId ? undefined : resolvedSpaceName,
          folder: cleanFolder || undefined,
          launcher,
          task: trimmedTask,
          ...(!effectiveSpaceId && useWorktree && worktreeBranch.trim() ? { worktreeBranch: worktreeBranch.trim() } : {}),
        },
        30_000,
      );
      if (!res || typeof res.agent !== "string" || !res.agent.trim()) {
        throw new Error("创建失败：服务端未返回有效实例标识");
      }
      onOpenChange(false);
      setTask("");
      onCreated({
        agentKey: res.agent,
        terminalId: res.terminal,
        hostId,
        spaceId: res.space || effectiveSpaceId || undefined,
        tabId: res.tab || undefined,
        spaceName: resolvedSpaceName,
        folder: res.folder || cleanFolder || matchedSpaceObj?.folder || undefined,
        launcher,
      });
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };

  const handlePickedDirectory = (picked: string) => {
    const clean = picked.trim();
    if (!clean) return;
    applyChosenFolder(clean);
    if (
      shouldDirectCreateOnFolderPick({
        isCreatingSpace,
        moreOptionsOpen,
        useWorktree,
        launcher,
        hasTask: Boolean(task.trim()),
      })
    ) {
      void submit({ folder: clean, forceNewSpace: preferNewSpace && !defaultSpace });
    }
  };

  const pickSystemFolder = async () => {
    try {
      const picked = await native.pickFolder(effectiveFolder || undefined);
      if (picked) handlePickedDirectory(picked);
    } catch (e) {
      toast((e as Error).message, true);
    }
  };

  const isShellLauncher = launcher === "shell";
  const selectedHost = hosts.find((h) => h.id === hostId);
  const selectedLauncherLabel = launchers.find((l) => l.id === launcher)?.label || "终端";
  const summary = formatMoreOptionsSummary({
    hostLabel: isLocalHost ? "本机" : selectedHost?.name,
    showHost: hosts.length > 1,
    launcherId: launcher,
    launcherLabel: selectedLauncherLabel,
    useWorktree: !spaceId && useWorktree,
    hasCustomName: Boolean(spaceNameTouched && spaceName.trim()),
    hasTask: Boolean(!isShellLauncher && task.trim()),
  });
  const canSubmit = canSubmitCreateSpaceNow({
    hostId,
    launcher,
    busy,
    canCreate: spaceState.canCreate,
  });

  return (
    <>
      <PocketModal
        open={open}
        onOpenChange={onOpenChange}
        title={isCreatingSpace ? "新建空间" : "新建终端 / Agent"}
        subtitle={
          isCreatingSpace
            ? "选择文件夹直接创建，或输入空间名按回车秒建"
            : `${matchedSpaceObj ? `在「${matchedSpaceObj.name}」` : ""}添加新终端或 Agent 标签`
        }
        width={isCreatingSpace ? 468 : 520}
        dataTour={dataTour}
      >
        <div className="stack cs-form">
          {spaceState.error ? (
            <div className="cs-notice" role="status">{spaceState.error}</div>
          ) : !spaceState.canCreate && spaceState.reason ? (
            <div className="cs-notice is-warn" role="alert">{spaceState.reason}</div>
          ) : null}

          <CreateSpaceHostBar
            hosts={hosts}
            hostId={hostId}
            localHostId={localHostId}
            onSelectHost={(nextId) => {
              setHostId(nextId);
              if (!localHostId || nextId !== localHostId) ensureDirectLinkNow(nextId, false);
            }}
          />

          <div className="cs-primary-block">
            <div className="cs-input-row">
              <PocketInput
                autoFocus
                style={{ flex: 1, minWidth: 0 }}
                placeholder={isCreatingSpace ? "输入空间名回车直建，或筛选/粘贴项目目录…" : "筛选最近项目，或输入工作目录…"}
                value={primaryInput}
                onChange={(e) => {
                  const val = e.target.value;
                  setPrimaryInput(val);
                  setPrimaryTouched(true);
                  const intent = resolvePrimaryInputIntent(val, knownFolders, spaces);
                  if (intent.isPath) applyChosenFolder(val, true);
                  else if (preferNewSpace && !defaultSpace) setSpaceId("");
                }}
                {...primaryIme.compositionProps}
                onKeyDown={(e) => {
                  if (primaryIme.isBlocked(e)) return;
                  if (e.key === "Enter" && canSubmit) {
                    e.preventDefault();
                    void submit();
                  }
                }}
              />
              {isLocalHost ? (
                <PocketButton
                  size="sm"
                  variant="soft"
                  data-testid="create-space-pick-folder"
                  onClick={() => void pickSystemFolder()}
                >
                  <FolderOpen size={14} /> 选择文件夹…
                </PocketButton>
              ) : (
                <PocketButton
                  size="sm"
                  variant="soft"
                  data-testid="create-space-browse-folder"
                  onClick={() => setBrowseOpen(true)}
                >
                  <FolderTree size={14} /> 浏览目录…
                </PocketButton>
              )}
            </div>

            {isCreatingSpace && folderMatchesSpace && onOpenExistingSpace ? (
              <div className="cs-inline-hint">
                <span>目录已有空间「{folderMatchesSpace.name}」</span>
                <button
                  type="button"
                  className="v3-mini-btn"
                  onClick={() => {
                    onOpenChange(false);
                    onOpenExistingSpace(hostId, folderMatchesSpace);
                  }}
                >
                  直接进入
                </button>
              </div>
            ) : !isCreatingSpace && matchedSpaceObj ? (
              <div className="cs-inline-hint is-active">
                <span>将在「{matchedSpaceObj.name}」新建标签</span>
              </div>
            ) : null}

            {projectRows.length > 0 ? (
              <div className="cs-recent-list" data-testid="create-space-recent-list">
                {projectRows.map((row) => {
                  const selected = normalizeFolderKey(primaryInput) === normalizeFolderKey(row.path);
                  return (
                    <div
                      key={row.path}
                      role="button"
                      tabIndex={0}
                      className={`cs-recent-row${selected ? " is-selected" : ""}`}
                      onClick={() => applyChosenFolder(row.path)}
                      onDoubleClick={() => {
                        applyChosenFolder(row.path);
                        void submit({ folder: row.path, forceNewSpace: preferNewSpace && !defaultSpace });
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          applyChosenFolder(row.path);
                          void submit({ folder: row.path, forceNewSpace: preferNewSpace && !defaultSpace });
                        }
                      }}
                    >
                      {row.existing ? (
                        <FolderGit2 size={14} className="cs-row-ico is-space" />
                      ) : (
                        <Folder size={14} className="cs-row-ico" />
                      )}
                      <span className="cs-row-name">{row.name}</span>
                      <span className="mono truncate cs-row-path">{row.path}</span>
                      {row.existing && onOpenExistingSpace ? (
                        <button
                          type="button"
                          className="cs-row-action is-enter"
                          data-testid="create-space-quick-enter"
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenChange(false);
                            onOpenExistingSpace(hostId, row.existing!);
                          }}
                        >
                          进入
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="cs-row-action"
                          data-testid="create-space-quick-create"
                          disabled={!canSubmit}
                          onClick={(e) => {
                            e.stopPropagation();
                            applyChosenFolder(row.path);
                            void submit({ folder: row.path, forceNewSpace: preferNewSpace && !defaultSpace });
                          }}
                        >
                          创建
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : spaceState.refreshing ? (
              <div className="cs-refresh-note">正在同步常用目录（可直接输入名称回车创建）…</div>
            ) : null}
          </div>

          {moreOptionsOpen ? (
            <div className="cs-advanced-panel" data-testid="create-space-advanced-panel">
              {!preferNewSpace && spaces.length > 0 ? (
                <div className="cs-field">
                  <div className="cs-label">所属空间</div>
                  <PocketSelect
                    value={spaceId}
                    onValueChange={(nextId) => {
                      setSpaceId(nextId);
                      if (!primaryTouched) {
                        const sp = spaces.find((s) => s.id === nextId);
                        if (sp?.folder) setPrimaryInput(sp.folder);
                      }
                    }}
                    options={[
                      { value: "", label: "新建独立空间" },
                      ...spaces.map((s) => ({ value: s.id, label: s.folder ? `${s.name} (${s.folder})` : s.name })),
                    ]}
                  />
                </div>
              ) : null}

              {!spaceId ? (
                <div className="cs-field">
                  <div className="cs-name-worktree-row">
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div className="cs-label">自定义空间名称</div>
                      <PocketInput
                        placeholder={inputIntent.inferredSpaceName || spaceFolderBasename(effectiveFolder) || "留空自动命名"}
                        value={spaceName}
                        onChange={(e) => {
                          const val = e.target.value;
                          setSpaceName(val);
                          setSpaceNameTouched(true);
                          if (!branchTouched && val.trim()) {
                            setWorktreeBranch(deriveWorktreeBranchSlug(val));
                          }
                        }}
                        {...spaceNameIme.compositionProps}
                        onKeyDown={(e) => {
                          if (spaceNameIme.isBlocked(e)) return;
                          if (e.key === "Enter" && canSubmit) {
                            e.preventDefault();
                            void submit();
                          }
                        }}
                      />
                    </div>
                    <div className={`cs-worktree-chip${useWorktree ? " is-on" : ""}`}>
                      <GitBranch size={13} />
                      <span>Worktree</span>
                      <PocketSwitch
                        label="创建独立 Git Worktree"
                        checked={useWorktree}
                        onCheckedChange={(checked) => {
                          setUseWorktree(checked);
                          if (checked && !worktreeBranch.trim()) {
                            setWorktreeBranch(deriveWorktreeBranchSlug(spaceName.trim() || effectiveFolder || "work"));
                          }
                        }}
                      />
                    </div>
                  </div>
                  {useWorktree ? (
                    <div style={{ marginTop: 8 }}>
                      <div className="cs-label">隔离分支名</div>
                      <PocketInput
                        mono
                        placeholder="feat/new-space"
                        value={worktreeBranch}
                        onChange={(e) => {
                          setWorktreeBranch(e.target.value);
                          setBranchTouched(true);
                        }}
                      />
                    </div>
                  ) : null}
                </div>
              ) : null}

              <div className="cs-field">
                <div className="between" style={{ marginBottom: 4 }}>
                  <span className="cs-label" style={{ marginBottom: 0 }}>启动程序</span>
                  {isLocalHost ? (
                    <button
                      type="button"
                      className="v3-mini-btn"
                      onClick={() => setBrowseOpen(true)}
                    >
                      在弹窗内浏览目录…
                    </button>
                  ) : null}
                </div>
                <div className="row wrap" style={{ gap: 6 }}>
                  {launchers.map((l) => (
                    <PocketButton
                      key={l.id}
                      size="sm"
                      variant={launcher === l.id ? "primary" : "ghost"}
                      onClick={() => {
                        setLauncher(l.id);
                        setLauncherTouched(true);
                      }}
                    >
                      {l.label}
                    </PocketButton>
                  ))}
                </div>
              </div>

              {!isShellLauncher ? (
                <div className="cs-field">
                  <div className="cs-label">第一条任务（可选）</div>
                  <PocketInput
                    placeholder="要交给它做什么…"
                    value={task}
                    onChange={(e) => setTask(e.target.value)}
                    {...taskIme.compositionProps}
                    onKeyDown={(e) => {
                      if (taskIme.isBlocked(e)) return;
                      if (e.key === "Enter" && canSubmit) {
                        e.preventDefault();
                        void submit();
                      }
                    }}
                  />
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="cs-footer-bar">
            <button
              type="button"
              className={`cs-more-toggle${moreOptionsOpen ? " is-open" : ""}`}
              data-testid="create-space-more-toggle"
              aria-expanded={moreOptionsOpen}
              onClick={() => setMoreOptionsOpen((v) => !v)}
            >
              {moreOptionsOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <span>更多选项</span>
              <PocketBadge tone={summary.highlighted ? "pink" : "neutral"}>{summary.text}</PocketBadge>
            </button>
            <div className="row" style={{ gap: 8, flexShrink: 0 }}>
              <PocketButton variant="ghost" onClick={() => onOpenChange(false)}>取消</PocketButton>
              <PocketButton
                variant="primary"
                data-testid="create-space-submit"
                disabled={!canSubmit}
                onClick={() => void submit()}
              >
                {busy
                  ? "正在创建…"
                  : !spaceId && useWorktree
                    ? "创建 Worktree 空间"
                    : !spaceId && isShellLauncher
                      ? "创建空间"
                      : isShellLauncher
                        ? "打开终端"
                        : "创建并启动 Agent"}
              </PocketButton>
            </div>
          </div>
        </div>
      </PocketModal>

      <FolderExplorerModal
        open={open && browseOpen}
        onOpenChange={setBrowseOpen}
        hostId={hostId}
        isLocalHost={isLocalHost}
        spaces={spaces}
        recentFolders={folders}
        initialPath={effectiveFolder || undefined}
        onSelect={(picked) => handlePickedDirectory(picked)}
      />
    </>
  );
}
