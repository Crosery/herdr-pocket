import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type KeyboardEvent } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import {
  Bot,
  Brain,
  Command,
  File,
  FileCode2,
  FileCog,
  FileJson,
  FileText,
  Info,
  Loader2,
  MessageSquareText,
  Search,
  User,
  Wrench,
} from "lucide-react";
import "../styles/palette-search.css";
import {
  isModalSuspended,
  modalStackStore,
  overlayStore,
  registerOpenModal,
  unregisterOpenModal,
  useIsTopModal,
} from "../components/PocketUI";
import { VendorIcon } from "../components/MascotAndVendor";
import { useImeKeyGuard } from "../lib/composerKeys";
import { shortAgo } from "./agentInfo";
import {
  highlightPositionsForQuery,
  PALETTE_SEARCH_TIMINGS,
  splitHighlightSegments,
} from "./fuzzySearch";
import {
  createDeepSearchController,
  mergeContentHits,
  PALETTE_CONTENT_GROUP,
  PALETTE_DEDUP_CONFIG,
  PALETTE_FILE_GROUP,
  rankPaletteItems,
  resolveStableSelectionIndex,
  type DeepSearchController,
  type PaletteAgentMeta,
  type PaletteContentHit,
  type PaletteDeepSearchResult,
  type PaletteDeepSearchScope,
  type PaletteFileHit,
  type PaletteSearchScope,
} from "./paletteAgents";
import { SidebarDeviceChip, StatusMark } from "./ShellSidebar";
import { keyChips } from "./shortcuts";

export interface PaletteItem {
  id: string;
  group: string;
  label: string;
  /** Muted text after the label (computer, path). */
  hint?: string;
  /** Shortcut chips, in the table's spelling (["Mod", "P"]). */
  keys?: string[];
  icon?: ComponentType<{ size?: number }>;
  /** Extra words the query matches (pinyin-free aliases, English names). */
  terms?: string;
  /** `agent` and `tab` rows make up the "跳到 Agent 或标签" list. */
  kind?: "agent" | "tab" | "command";
  /** Sidebar-style Agent row (vendor icon, status, age, computer / space / page / cwd). */
  agent?: PaletteAgentMeta;
  run: () => void;
}

export interface PaletteProps {
  mode: false | "command" | "jump";
  onClose: () => void;
  items: PaletteItem[];
  /** Synchronous <2ms search over already-loaded in-memory ChatUI conversations. */
  cachedContentSearch?: (query: string) => PaletteContentHit[];
  /** Async host deep search (`fd` + `fzf` + `rg` / Uniflo), debounced & abortable. */
  onDeepSearch?: (
    query: string,
    opts: { scope: PaletteDeepSearchScope; signal: AbortSignal },
  ) => Promise<PaletteDeepSearchResult>;
}

const PALETTE_LIST_ID = "v3-palette-list";
const RECENT_KEY = "herdr-pocket-palette-recent";
const RECENT_MAX = 4;
const JUMP_PLACEHOLDER = "跳到 Agent、会话内容或文件…（支持 fzf 模糊搜索）";
const COMMAND_PLACEHOLDER = "输入命令…";

const PALETTE_SCOPE_TABS: ReadonlyArray<{ id: PaletteSearchScope; label: string }> = [
  { id: "all", label: "全部" },
  { id: "agent", label: "Agent" },
  { id: "content", label: "会话内容" },
  { id: "files", label: "文件" },
];

const CODE_FILE_EXTS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "rs",
  "go",
  "py",
  "rb",
  "java",
  "kt",
  "swift",
  "c",
  "cc",
  "cpp",
  "h",
  "hpp",
  "cs",
  "css",
  "scss",
  "html",
  "vue",
  "svelte",
  "sh",
  "zsh",
  "bash",
  "sql",
  "ets",
]);

const CONFIG_JSON_EXTS = new Set(["json", "jsonc", "yaml", "yml", "toml"]);
const CONFIG_SPECIAL_NAMES = new Set(["dockerfile", "makefile", "cargo.toml", "package.json", ".env"]);
const DOC_FILE_EXTS = new Set(["md", "mdx", "txt", "rst", "log"]);

function readRecent(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function pushRecent(id: string): void {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify([id, ...readRecent().filter((x) => x !== id)].slice(0, RECENT_MAX)));
  } catch {
    // Storage off: no recent list.
  }
}

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

/** Renders `text` with surrogate-safe `<mark className="v3-fzf-hl">` spans at matched indices. */
export function HighlightedText({
  text,
  positions,
}: {
  text: string;
  positions?: readonly number[];
}) {
  if (!positions || positions.length === 0) return <>{text}</>;
  const segments = splitHighlightSegments(text, positions);
  return (
    <>
      {segments.map((seg, i) =>
        seg.match ? (
          <mark key={i} className="v3-fzf-hl">
            {seg.text}
          </mark>
        ) : (
          <span key={i}>{seg.text}</span>
        ),
      )}
    </>
  );
}

function PaletteAgentRow({
  meta,
  labelPositions,
  spacePositions,
  cwdPositions,
}: {
  meta: PaletteAgentMeta;
  labelPositions?: readonly number[];
  spacePositions?: readonly number[];
  cwdPositions?: readonly number[];
}) {
  return (
    <>
      <VendorIcon harness={meta.harness} isShell={meta.isShell} size={16} />
      <span className="v3-palette-agent">
        <span className="v3-palette-agent-line">
          <span className="v3-palette-label truncate">
            <HighlightedText text={meta.title} positions={labelPositions} />
          </span>
          <span className={`v3-palette-status is-${meta.status}`}>
            <StatusMark group={meta.status} compact />
            <span>{meta.statusLabel}</span>
          </span>
          <span className="grow" />
          <span className="v3-palette-age mono">{meta.ageLabel}</span>
        </span>
        <span className="v3-palette-agent-meta">
          <SidebarDeviceChip label={meta.device.label} fullLabel={meta.device.fullLabel} isLocal={meta.device.isLocal} />
          {meta.spaceName ? (
            <span className="v3-palette-meta-text truncate">
              <HighlightedText text={meta.spaceName} positions={spacePositions} />
            </span>
          ) : null}
          {meta.pageLabel ? <span className="v3-palette-page">{meta.pageLabel}</span> : null}
          {meta.cwdTail ? (
            <span className="v3-palette-meta-text mono truncate" title={meta.cwdTail}>
              <HighlightedText text={meta.cwdTail} positions={cwdPositions} />
            </span>
          ) : null}
        </span>
      </span>
    </>
  );
}

function resolveEventKindVisual(kind: string | undefined): {
  label: string;
  tone: string;
  Icon: ComponentType<{ size?: number }>;
} {
  switch (kind) {
    case "user_message":
      return { label: "用户", tone: "user", Icon: User };
    case "assistant_message":
      return { label: "回复", tone: "assistant", Icon: Bot };
    case "tool_call":
    case "tool_result":
      return { label: "工具", tone: "tool", Icon: Wrench };
    case "reasoning":
      return { label: "思考", tone: "reasoning", Icon: Brain };
    case "system":
      return { label: "系统", tone: "system", Icon: Info };
    default:
      return { label: "消息", tone: "default", Icon: MessageSquareText };
  }
}

function sourceBadgeLabel(source: PaletteContentHit["source"]): string {
  switch (source) {
    case "cache":
      return "缓存";
    case "live":
      return "实时";
    case "uniflo":
      return "历史";
  }
}

function PaletteContentRow({
  hit,
  query,
}: {
  hit: PaletteContentHit;
  query: string;
}) {
  const kindMeta = resolveEventKindVisual(hit.eventKind);
  const KindIcon = kindMeta.Icon;
  const titlePositions = useMemo(
    () => highlightPositionsForQuery(hit.title, query, { allowedFilters: ["agent"] }),
    [hit.title, query],
  );
  const snippetPositions = useMemo(
    () => highlightPositionsForQuery(hit.snippet, query, { allowedFilters: ["chat"], proseMode: true }),
    [hit.snippet, query],
  );

  return (
    <>
      <VendorIcon harness={hit.harness} isShell={false} size={16} />
      <span className="v3-palette-content">
        <span className="v3-palette-content-head">
          <span className="v3-palette-label truncate">
            <HighlightedText text={hit.title} positions={titlePositions} />
          </span>
          <span className={`v3-palette-kind-badge is-${kindMeta.tone}`}>
            <KindIcon size={10} />
            <span>{kindMeta.label}</span>
          </span>
          <SidebarDeviceChip label={hit.deviceLabel} isLocal={hit.isLocal} />
          <span className="grow" />
          {typeof hit.ts === "number" && hit.ts > 0 ? (
            <span className="v3-palette-age mono">{shortAgo(hit.ts)}</span>
          ) : null}
        </span>
        <span className="v3-palette-content-snippet">
          <MessageSquareText size={11} className="v3-palette-snippet-icon" />
          <span className="v3-palette-snippet truncate" title={hit.snippet}>
            <HighlightedText text={hit.snippet} positions={snippetPositions} />
          </span>
          <span className="v3-palette-source-tag mono">{sourceBadgeLabel(hit.source)}</span>
        </span>
      </span>
    </>
  );
}

function resolveFileVisual(relPath: string): {
  tone: "code" | "config" | "doc" | "plain";
  Icon: ComponentType<{ size?: number }>;
} {
  const sep = Math.max(relPath.lastIndexOf("/"), relPath.lastIndexOf("\\"));
  const base = (sep >= 0 ? relPath.slice(sep + 1) : relPath).toLowerCase();
  if (CONFIG_SPECIAL_NAMES.has(base)) return { tone: "config", Icon: FileCog };
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1) : "";
  if (CONFIG_JSON_EXTS.has(ext)) return { tone: "config", Icon: FileJson };
  if (CODE_FILE_EXTS.has(ext)) return { tone: "code", Icon: FileCode2 };
  if (DOC_FILE_EXTS.has(ext)) return { tone: "doc", Icon: FileText };
  return { tone: "plain", Icon: File };
}

function splitFileRelPath(relPath: string): { dir: string; name: string } {
  const sep = Math.max(relPath.lastIndexOf("/"), relPath.lastIndexOf("\\"));
  if (sep < 0) return { dir: "", name: relPath };
  return { dir: relPath.slice(0, sep + 1), name: relPath.slice(sep + 1) };
}

function PaletteFileRow({
  hit,
  query,
}: {
  hit: PaletteFileHit;
  query: string;
}) {
  const visual = resolveFileVisual(hit.relPath);
  const FileIcon = visual.Icon;
  const { dir, name } = splitFileRelPath(hit.relPath);
  const positions = useMemo(
    () => highlightPositionsForQuery(hit.relPath, query, { allowedFilters: ["path"] }),
    [hit.relPath, query],
  );
  const dirPositions = useMemo(
    () => positions.filter((p) => p < dir.length),
    [positions, dir.length],
  );
  const namePositions = useMemo(
    () => positions.filter((p) => p >= dir.length).map((p) => p - dir.length),
    [positions, dir.length],
  );

  return (
    <>
      <span className={`v3-palette-file-icon is-${visual.tone}`}>
        <FileIcon size={13} />
      </span>
      <span className="v3-palette-file">
        <span className="v3-palette-file-head">
          <span className="v3-palette-file-name truncate">
            <HighlightedText text={name} positions={namePositions} />
          </span>
          <span className="grow" />
          <SidebarDeviceChip label={hit.deviceLabel} isLocal={hit.isLocal} />
        </span>
        {dir ? (
          <span className="v3-palette-file-dir mono truncate" title={hit.path}>
            <HighlightedText text={dir} positions={dirPositions} />
          </span>
        ) : null}
      </span>
    </>
  );
}

type PaletteRenderRow =
  | {
      rowKind: "item";
      id: string;
      group: string;
      item: PaletteItem;
      labelPositions: number[];
      hintPositions: number[];
      spacePositions: number[];
      cwdPositions: number[];
      run: () => void;
    }
  | {
      rowKind: "content";
      id: string;
      group: string;
      hit: PaletteContentHit;
      run: () => void;
    }
  | {
      rowKind: "file";
      id: string;
      group: string;
      hit: PaletteFileHit;
      run: () => void;
    };

export interface PalettePanelProps {
  mode: "command" | "jump";
  open: boolean;
  query: string;
  scope: PaletteSearchScope;
  items: PaletteItem[];
  recent: readonly string[];
  cachedContentSearch?: (query: string) => PaletteContentHit[];
  deepResult: PaletteDeepSearchResult | null;
  deepLoading: boolean;
  activeIndex: number;
  activeId: string | null;
  onQueryChange: (next: string) => void;
  onScopeChange: (next: PaletteSearchScope) => void;
  onActiveChange: (index: number, id: string | null) => void;
  onClose: () => void;
}

/**
 * Pure renderable palette surface (also directly SSR-testable without Radix Portal DOM).
 */
export function PalettePanel({
  mode,
  open,
  query,
  scope,
  items,
  recent,
  cachedContentSearch,
  deepResult,
  deepLoading,
  activeIndex,
  activeId,
  onQueryChange,
  onScopeChange,
  onActiveChange,
  onClose,
}: PalettePanelProps) {
  const imeGuard = useImeKeyGuard();
  const trimmedQuery = query.trim();
  const showScopeBar = mode === "jump" && trimmedQuery.length > 0;

  const { rankedItems, cacheContentHits, localElapsedMs } = useMemo(() => {
    const start = nowMs();
    const ranked = rankPaletteItems(items, mode, query, recent);
    let cacheHits: PaletteContentHit[] = [];
    if (mode === "jump" && trimmedQuery.length > 0 && cachedContentSearch) {
      try {
        cacheHits = cachedContentSearch(trimmedQuery) ?? [];
      } catch {
        cacheHits = [];
      }
    }
    const elapsed = Math.max(0, nowMs() - start);
    return { rankedItems: ranked, cacheContentHits: cacheHits, localElapsedMs: elapsed };
  }, [items, mode, query, recent, trimmedQuery, cachedContentSearch]);

  const mergedContentHits = useMemo(() => {
    if (mode !== "jump" || !trimmedQuery) return [];
    const remoteHits = deepResult?.contentHits ?? [];
    return mergeContentHits(cacheContentHits, remoteHits, PALETTE_DEDUP_CONFIG.DEFAULT_MAX_CONTENT_HITS);
  }, [mode, trimmedQuery, cacheContentHits, deepResult]);

  const fileHits = useMemo(() => {
    if (mode !== "jump" || !trimmedQuery) return [];
    return (deepResult?.fileHits ?? []).slice(0, PALETTE_DEDUP_CONFIG.DEFAULT_MAX_FILE_HITS);
  }, [mode, trimmedQuery, deepResult]);

  const deferRun = useCallback(
    (fn: () => void, recordRecentId?: string) => {
      if (recordRecentId) pushRecent(recordRecentId);
      onClose();
      // Run after dialog teardown so focus lands cleanly on the target pane/editor.
      if (typeof window !== "undefined") {
        window.setTimeout(fn, 0);
      } else {
        fn();
      }
    },
    [onClose],
  );

  const rows = useMemo<PaletteRenderRow[]>(() => {
    const list: PaletteRenderRow[] = [];
    const includeItems = mode === "command" || scope === "all" || scope === "agent";
    const includeContent = mode === "jump" && trimmedQuery.length > 0 && (scope === "all" || scope === "content");
    const includeFiles = mode === "jump" && trimmedQuery.length > 0 && (scope === "all" || scope === "files");

    if (includeItems) {
      for (const r of rankedItems) {
        const cleanId = r.item.id.replace(/^recent:/, "");
        list.push({
          rowKind: "item",
          id: r.item.id,
          group: r.item.group,
          item: r.item,
          labelPositions: r.labelPositions,
          hintPositions: r.hintPositions,
          spacePositions: r.spacePositions,
          cwdPositions: r.cwdPositions,
          run: () => deferRun(r.item.run, cleanId),
        });
      }
    }

    if (includeContent) {
      for (const hit of mergedContentHits) {
        list.push({
          rowKind: "content",
          id: `content:${hit.id}`,
          group: PALETTE_CONTENT_GROUP,
          hit,
          run: () => deferRun(hit.run),
        });
      }
    }

    if (includeFiles) {
      for (const hit of fileHits) {
        list.push({
          rowKind: "file",
          id: `file:${hit.id}`,
          group: PALETTE_FILE_GROUP,
          hit,
          run: () => deferRun(hit.run),
        });
      }
    }

    return list;
  }, [mode, scope, trimmedQuery, rankedItems, mergedContentHits, fileHits, deferRun]);

  const rowIds = useMemo(() => rows.map((r) => r.id), [rows]);
  const active = resolveStableSelectionIndex(rowIds, activeIndex, activeId);
  const optionId = (i: number) => `${PALETTE_LIST_ID}-${i}`;

  useEffect(() => {
    if (open && typeof document !== "undefined") {
      document.getElementById(optionId(active))?.scrollIntoView({ block: "nearest" });
    }
  }, [open, active]);

  const groupCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of rows) {
      map.set(r.group, (map.get(r.group) ?? 0) + 1);
    }
    return map;
  }, [rows]);

  const scopeCounts: Record<PaletteSearchScope, number> = {
    all: rankedItems.length + mergedContentHits.length + fileHits.length,
    agent: rankedItems.length,
    content: mergedContentHits.length,
    files: fileHits.length,
  };

  const onInputKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (imeGuard.isBlocked(e)) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!rows.length) return;
      const step = e.key === "ArrowDown" ? 1 : -1;
      const next = (active + step + rows.length) % rows.length;
      onActiveChange(next, rows[next]?.id ?? null);
    } else if (e.key === "Enter") {
      e.preventDefault();
      rows[active]?.run();
    } else if (e.key === "Tab" && showScopeBar) {
      e.preventDefault();
      const idx = PALETTE_SCOPE_TABS.findIndex((s) => s.id === scope);
      const step = e.shiftKey ? -1 : 1;
      const nextTab = PALETTE_SCOPE_TABS[(idx + step + PALETTE_SCOPE_TABS.length) % PALETTE_SCOPE_TABS.length]!;
      onScopeChange(nextTab.id);
    }
  };

  const telemetryText = useMemo(() => {
    if (deepLoading) return "fzf · 搜索中";
    if (deepResult) {
      const engine = deepResult.engine || "fzf";
      const ms =
        typeof deepResult.elapsedMs === "number"
          ? `${Math.max(0, Math.round(deepResult.elapsedMs))}ms`
          : localElapsedMs < 1
            ? "<1ms"
            : `${Math.round(localElapsedMs)}ms`;
      return deepResult.partial ? `${engine} · 部分 · ${ms}` : `${engine} · ${ms}`;
    }
    const localMs = localElapsedMs < 1 ? "<1ms" : `${Math.round(localElapsedMs)}ms`;
    return `fzf · ${localMs}`;
  }, [deepLoading, deepResult, localElapsedMs]);

  const emptyMessage =
    mode === "command"
      ? "没有匹配的命令或 Agent"
      : scope === "content"
        ? "没有匹配的会话内容"
        : scope === "files"
          ? "没有匹配的工作区文件"
          : "没有匹配的 Agent、会话内容或文件";

  return (
    <>
      <div className="v3-palette-input">
        {mode === "jump" ? <Search size={15} /> : <Command size={15} />}
        <input
          autoFocus
          role="combobox"
          aria-expanded={true}
          aria-controls={PALETTE_LIST_ID}
          aria-activedescendant={rows[active] ? optionId(active) : undefined}
          {...imeGuard.compositionProps}
          onKeyDown={onInputKeyDown}
          value={query}
          placeholder={mode === "jump" ? JUMP_PLACEHOLDER : COMMAND_PLACEHOLDER}
          spellCheck={false}
          onChange={(e) => onQueryChange(e.target.value)}
        />
        <span className="v3-chip">Esc</span>
      </div>

      {showScopeBar ? (
        <div className="v3-palette-scopes">
          <div className="v3-palette-scope-tabs" role="tablist" aria-label="搜索范围">
            {PALETTE_SCOPE_TABS.map((tab) => {
              const selected = scope === tab.id;
              const count = scopeCounts[tab.id];
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={`v3-palette-scope-btn${selected ? " is-active" : ""}`}
                  onClick={() => onScopeChange(tab.id)}
                >
                  <span>{tab.label}</span>
                  {count > 0 ? <span className="v3-palette-scope-count mono">{count}</span> : null}
                </button>
              );
            })}
          </div>
          <span className={`v3-palette-telemetry mono${deepLoading ? " is-loading" : ""}`} aria-live="polite">
            {deepLoading ? <Loader2 size={11} className="v3-palette-spin" /> : null}
            <span>{telemetryText}</span>
          </span>
        </div>
      ) : null}

      <div id={PALETTE_LIST_ID} role="listbox" aria-label={mode === "jump" ? "搜索结果" : "命令"} className="v3-palette-list">
        {rows.length === 0 ? (
          <div className="v3-palette-empty">
            {deepLoading ? (
              <span className="v3-palette-empty-loading">
                <Loader2 size={13} className="v3-palette-spin" />
                <span>正在深度搜索会话内容与工作区文件…</span>
              </span>
            ) : (
              emptyMessage
            )}
          </div>
        ) : null}

        {rows.map((row, i) => {
          const head = i === 0 || rows[i - 1]!.group !== row.group;
          const isSelected = i === active;
          const countInGroup = groupCounts.get(row.group) ?? 0;
          const optionAttrs = {
            id: optionId(i),
            role: "option" as const,
            "aria-selected": isSelected,
            tabIndex: -1,
            onMouseMove: () => {
              if (i !== active || activeId !== row.id) onActiveChange(i, row.id);
            },
            onClick: () => row.run(),
          };

          const rowModifier =
            row.rowKind === "content"
              ? " is-content"
              : row.rowKind === "file"
                ? " is-file"
                : row.item.agent
                  ? " is-agent"
                  : "";

          return (
            <div key={row.id}>
              {head ? (
                <div className="v3-palette-group v3-palette-group-row">
                  <span className="truncate">{row.group}</span>
                  {showScopeBar && countInGroup > 0 ? (
                    <span className="v3-palette-group-count mono">{countInGroup}</span>
                  ) : null}
                </div>
              ) : null}
              <div {...optionAttrs} className={`v3-palette-row${rowModifier}${isSelected ? " active" : ""}`}>
                {row.rowKind === "item" ? (
                  row.item.agent ? (
                    <PaletteAgentRow
                      meta={row.item.agent}
                      labelPositions={row.labelPositions}
                      spacePositions={row.spacePositions}
                      cwdPositions={row.cwdPositions}
                    />
                  ) : (
                    <>
                      {row.item.icon ? <row.item.icon size={14} /> : null}
                      <span className="v3-palette-label truncate">
                        <HighlightedText text={row.item.label} positions={row.labelPositions} />
                      </span>
                      {row.item.hint ? (
                        <span className="v3-palette-hint truncate">
                          <HighlightedText text={row.item.hint} positions={row.hintPositions} />
                        </span>
                      ) : (
                        <span className="grow" />
                      )}
                      {row.item.keys ? (
                        <span className="v3-palette-keys">
                          {keyChips(row.item.keys).map((k, j) => (
                            <span key={j} className="v3-chip">
                              {k}
                            </span>
                          ))}
                        </span>
                      ) : null}
                    </>
                  )
                ) : row.rowKind === "content" ? (
                  <PaletteContentRow hit={row.hit} query={query} />
                ) : (
                  <PaletteFileRow hit={row.hit} query={query} />
                )}
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}

/**
 * Herdr-style command & fzf quick-jump palette: a box near the top centre, the input with a ⌘/search
 * mark and an Esc chip, scope pills in jump mode, highlighted fuzzy hits across Agents, Tabs,
 * cached/deep Conversation Content, and Workspace Files. Arrows move, Tab switches scope, Enter runs,
 * Esc closes (R31).
 */
export function Palette({
  mode,
  onClose,
  items,
  cachedContentSearch,
  onDeepSearch,
}: PaletteProps) {
  const open = mode !== false;
  const reactId = useId();
  const modalId = `v3-palette:${reactId}`;
  const isTopModal = useIsTopModal(modalId);
  const isInStack = modalStackStore.use((s) => s.stack.includes(modalId));
  const suspended = open && isInStack && !isTopModal;
  const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

  useIsomorphicLayoutEffect(() => {
    if (!open) return;
    registerOpenModal(modalId);
    return () => {
      unregisterOpenModal(modalId);
    };
  }, [open, modalId]);

  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<PaletteSearchScope>("all");
  const [recent, setRecent] = useState<string[]>(readRecent);
  const [deepLoading, setDeepLoading] = useState(false);
  const [deepState, setDeepState] = useState<{ query: string; result: PaletteDeepSearchResult } | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [activeId, setActiveId] = useState<string | null>(null);

  const deepCtrlRef = useRef<DeepSearchController | null>(null);
  if (!deepCtrlRef.current) {
    deepCtrlRef.current = createDeepSearchController(
      {
        onLoadingChange: setDeepLoading,
        onResult: (resolvedQuery, result) => {
          setDeepState({ query: resolvedQuery, result });
        },
      },
      PALETTE_SEARCH_TIMINGS.DEEP_SEARCH_DEBOUNCE_MS,
    );
  }

  useEffect(() => {
    if (!open) {
      deepCtrlRef.current?.cancel();
      return;
    }
    setQuery("");
    setScope("all");
    setDeepState(null);
    setDeepLoading(false);
    setActiveIndex(0);
    setActiveId(null);
    setRecent(readRecent());
    overlayStore.set((p) => ({ open: p.open + 1 }));
    return () => {
      deepCtrlRef.current?.cancel();
      overlayStore.set((p) => ({ open: Math.max(0, p.open - 1) }));
    };
  }, [open]);

  useEffect(() => {
    const ctrl = deepCtrlRef.current;
    if (!ctrl) return;
    if (!open || mode !== "jump" || !onDeepSearch) {
      ctrl.cancel();
      return;
    }
    const trimmed = query.trim();
    if (!trimmed) {
      ctrl.cancel();
      setDeepState(null);
      return;
    }
    ctrl.schedule(trimmed, scope, onDeepSearch);
  }, [open, mode, query, scope, onDeepSearch]);

  const effectiveDeepResult = useMemo<PaletteDeepSearchResult | null>(() => {
    const trimmed = query.trim();
    if (!trimmed || !deepState) return null;
    if (deepState.query === trimmed) return deepState.result;
    // Anti-flicker narrowing while a refinement query is in flight
    if (deepLoading && trimmed.toLowerCase().startsWith(deepState.query.toLowerCase())) {
      const contentHits = deepState.result.contentHits.filter(
        (h) =>
          highlightPositionsForQuery(h.snippet, trimmed, { allowedFilters: ["chat"], proseMode: true }).length > 0 ||
          highlightPositionsForQuery(h.title, trimmed, { allowedFilters: ["agent"] }).length > 0,
      );
      const fileHits = deepState.result.fileHits.filter(
        (f) => highlightPositionsForQuery(f.relPath, trimmed, { allowedFilters: ["path"] }).length > 0,
      );
      return { ...deepState.result, contentHits, fileHits };
    }
    return null;
  }, [query, deepState, deepLoading]);

  const handleQueryChange = useCallback((next: string) => {
    setQuery(next);
    setActiveIndex(0);
    setActiveId(null);
  }, []);

  const handleScopeChange = useCallback((next: PaletteSearchScope) => {
    setScope(next);
    setActiveIndex(0);
    setActiveId(null);
  }, []);

  const handleActiveChange = useCallback((index: number, id: string | null) => {
    setActiveIndex(index);
    setActiveId(id);
  }, []);

  const activeMode = mode === false ? "command" : mode;
  const isJumpExpanded = mode === "jump" && query.trim().length > 0;

  const preventSuspendedOutside = (e: { preventDefault: () => void }) => {
    if (isModalSuspended(modalId)) {
      e.preventDefault();
    }
  };

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(v) => {
        if (!v && isModalSuspended(modalId)) return;
        if (!v) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay
          className={`v3-palette-backdrop${suspended ? " pk-modal-suspended" : ""}`}
          data-modal-suspended={suspended ? "true" : undefined}
        />
        <Dialog.Content
          className={`v3-palette${isJumpExpanded ? " is-jump-search" : ""}${suspended ? " pk-modal-suspended" : ""}`}
          data-modal-suspended={suspended ? "true" : undefined}
          aria-describedby={undefined}
          onOpenAutoFocus={(e) => e.preventDefault()} onCloseAutoFocus={(e) => e.preventDefault()}
          onPointerDownOutside={preventSuspendedOutside}
          onInteractOutside={preventSuspendedOutside}
          onFocusOutside={preventSuspendedOutside}
          onEscapeKeyDown={(e) => {
            if (isModalSuspended(modalId)) {
              e.preventDefault();
            }
          }}
        >
          <Dialog.Title className="sr-only">
            {mode === "jump" ? "跳到 Agent、会话内容或文件" : "命令面板"}
          </Dialog.Title>
          <PalettePanel
            mode={activeMode}
            open={open}
            query={query}
            scope={scope}
            items={items}
            recent={recent}
            cachedContentSearch={cachedContentSearch}
            deepResult={effectiveDeepResult}
            deepLoading={deepLoading}
            activeIndex={activeIndex}
            activeId={activeId}
            onQueryChange={handleQueryChange}
            onScopeChange={handleScopeChange}
            onActiveChange={handleActiveChange}
            onClose={onClose}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
