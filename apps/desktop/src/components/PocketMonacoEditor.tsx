import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type * as MonacoNs from "monaco-editor";
import {
  AlertTriangle,
  Check,
  Columns2,
  Command,
  RefreshCw,
  Search,
  WrapText,
} from "lucide-react";
import {
  FILE_ENCODING_CATALOG,
  getFileEncodingMeta,
  type FileEncoding,
} from "@herdr-pocket/protocol";
import { copyToClipboard } from "../lib/bridge";
import { useActiveColorScheme } from "../lib/colorScheme";
import { LARGE_EDITOR_FAST_COPY_CHARS } from "../lib/editorLogicalEdit";
import { canAutoFocusDomTarget } from "../lib/focusGuard";
import {
  evaluateLargeFileEditorProfile,
  MONACO_DEFAULT_TAB_SIZE,
  MONACO_LANGUAGE_CHOICES,
  readPocketEditorTypography,
  resolveMonacoLanguageId,
} from "../lib/monacoSetup";
import { getPrewarmedMonacoBundleSync, registerLoadedMonacoBundle } from "../lib/monacoPrewarm";
import type { CodeLanguage } from "../lib/syntaxHighlight";
import { PocketSelect, overlayStore, useToast, type SelectOption } from "./PocketUI";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

type MonacoModule = typeof MonacoNs;
type StatusPopoverKind = "indent" | "eol" | "encoding";

interface PopoverPlacement {
  left: number;
  bottom: number;
  width: number;
  maxHeight: number;
}

const POPOVER_EDGE_MARGIN_PX = 8;
const POPOVER_VERTICAL_GAP_PX = 6;
const POPOVER_MIN_MAX_HEIGHT_PX = 160;
const POPOVER_MAX_HEIGHT_PX = 380;
const POPOVER_WIDTH_BY_KIND: Record<StatusPopoverKind, number> = {
  indent: 248,
  eol: 228,
  encoding: 312,
};

export interface MonacoInitialCursor {
  lineNumber: number;
  column: number;
  scrollTop?: number;
}

export interface PocketMonacoEditorHandle {
  focus(): void;
  openFind(seed?: string): void;
  openReplace(): void;
  openGoToLine(): void;
  openCommandPalette(): void;
  setPositionAndReveal(lineNumber: number, column?: number, scrollTop?: number): void;
  getEditor(): MonacoNs.editor.IStandaloneCodeEditor | null;
}

export interface PocketMonacoEditorProps {
  fileKey: string;
  filePath: string;
  codeLang: CodeLanguage;
  value: string;
  onChange: (nextValue: string) => void;
  onSave: () => void;
  onRequestExit: () => void;
  onAllSelectedChange?: (allSelected: boolean) => void;
  /** O(1) per-keystroke line count & incremental byte size updates (avoids full-buffer TextEncoder/split per key). */
  onDocStatsChange?: (stats: { lineCount: number; byteSize: number }) => void;
  initialCursor?: MonacoInitialCursor | null;
  /** Controls mount focus behavior: `true` always focuses, `"gentle"` focuses only when no other input/modal owns focus, `false` skips auto-focus. */
  autoFocus?: boolean | "gentle";
  /** Active text encoding of the current document. */
  encoding?: FileEncoding;
  /** Auto-detected text encoding reported when the file was opened. */
  detectedEncoding?: FileEncoding;
  /** Whether the file currently carries a BOM marker. */
  bom?: boolean;
  /** Re-opens the file from disk/host using the user-selected encoding. */
  onReopenWithEncoding?: (encoding: FileEncoding) => void;
  /** Transcodes and saves the file using the user-selected encoding. */
  onSaveWithEncoding?: (encoding: FileEncoding) => void;
  /**
   * Controls clicking Indent / EOL status controls:
   * - `"popover"` (used by FileViewer): opens interactive Pocket Popover menus.
   * - `"cycle"` (default for legacy standalone callers): 1-click quick cycles Indent/EOL.
   */
  statusBarMenuMode?: "popover" | "cycle";
  dirty: boolean;
  saving: boolean;
  active: boolean;
}

interface EditorCursorStatus {
  lineNumber: number;
  column: number;
  cursorCount: number;
  selectedChars: number;
  selectedLines: number;
}

interface IndentPreset {
  insertSpaces: boolean;
  tabSize: number;
  label: string;
  testId: string;
}

const LEGACY_CYCLE_INDENT_PRESETS: readonly IndentPreset[] = [
  { insertSpaces: true, tabSize: 2, label: "空格: 2", testId: "monaco-indent-opt-spaces-2" },
  { insertSpaces: true, tabSize: 4, label: "空格: 4", testId: "monaco-indent-opt-spaces-4" },
  { insertSpaces: false, tabSize: 2, label: "Tab: 2", testId: "monaco-indent-opt-tabs-2" },
  { insertSpaces: false, tabSize: 4, label: "Tab: 4", testId: "monaco-indent-opt-tabs-4" },
];

const INDENT_MENU_PRESETS: readonly IndentPreset[] = [
  { insertSpaces: true, tabSize: 2, label: "空格: 2", testId: "monaco-indent-opt-spaces-2" },
  { insertSpaces: true, tabSize: 4, label: "空格: 4", testId: "monaco-indent-opt-spaces-4" },
  { insertSpaces: true, tabSize: 8, label: "空格: 8", testId: "monaco-indent-opt-spaces-8" },
  { insertSpaces: false, tabSize: 2, label: "Tab: 2", testId: "monaco-indent-opt-tabs-2" },
  { insertSpaces: false, tabSize: 4, label: "Tab: 4", testId: "monaco-indent-opt-tabs-4" },
  { insertSpaces: false, tabSize: 8, label: "Tab: 8", testId: "monaco-indent-opt-tabs-8" },
];

const LANGUAGE_SELECT_OPTIONS: SelectOption[] = MONACO_LANGUAGE_CHOICES.map((item) => ({
  value: item.value,
  label: item.label,
  group: item.group,
}));

/** Converts leading indentation on every line to spaces using the configured tab stop width. */
export function convertLeadingIndentationToSpaces(text: string, tabSize: number): string {
  const width = Math.max(1, Math.floor(tabSize || MONACO_DEFAULT_TAB_SIZE));
  return text.replace(/^[ \t]+/gm, (leading) => {
    if (!leading.includes("\t")) return leading;
    let col = 0;
    let out = "";
    for (let i = 0; i < leading.length; i += 1) {
      if (leading[i] === "\t") {
        const pad = width - (col % width);
        out += " ".repeat(pad);
        col += pad;
      } else {
        out += " ";
        col += 1;
      }
    }
    return out;
  });
}

/** Converts leading runs of spaces on every line into tab characters based on `tabSize`. */
export function convertLeadingIndentationToTabs(text: string, tabSize: number): string {
  const width = Math.max(1, Math.floor(tabSize || MONACO_DEFAULT_TAB_SIZE));
  return text.replace(/^[ \t]+/gm, (leading) => {
    if (!leading.includes(" ")) return leading;
    let col = 0;
    for (let i = 0; i < leading.length; i += 1) {
      if (leading[i] === "\t") {
        col += width - (col % width);
      } else {
        col += 1;
      }
    }
    const tabs = Math.floor(col / width);
    const rem = col % width;
    return "\t".repeat(tabs) + " ".repeat(rem);
  });
}

function hasVisibleMonacoOverlay(root: HTMLElement | null): boolean {
  if (!root || typeof window === "undefined") return false;
  const visibleSelectors = [
    ".find-widget.visible",
    ".suggest-widget.visible",
    ".parameter-hints-widget.visible",
    ".rename-box.visible",
    ".monaco-hover:not(.hidden)",
    ".context-view .monaco-menu-container",
  ];
  for (const sel of visibleSelectors) {
    if (root.querySelector(sel)) return true;
  }
  const quickInputs = document.querySelectorAll<HTMLElement>(".quick-input-widget");
  for (let i = 0; i < quickInputs.length; i += 1) {
    const el = quickInputs[i]!;
    if (window.getComputedStyle(el).display !== "none") {
      return true;
    }
  }
  return false;
}

function formatIndentLabel(insertSpaces: boolean, tabSize: number): string {
  return `${insertSpaces ? "空格" : "Tab"}: ${tabSize}`;
}

function canGentleAutoFocusMonaco(stageEl: HTMLElement | null): boolean {
  if (!stageEl || typeof document === "undefined") return false;
  const openOverlays = overlayStore.get().open;
  if (openOverlays > 0) return false;
  if (document.querySelector(".pk-dialog, .v3-palette, [role='dialog'], [role='alertdialog']")) {
    return false;
  }
  return canAutoFocusDomTarget(stageEl, openOverlays);
}

function computePopoverPlacement(trigger: HTMLElement, kind: StatusPopoverKind): PopoverPlacement {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const rect = trigger.getBoundingClientRect();
  const statusBarRect = trigger.closest(".pocket-monaco-status")?.getBoundingClientRect();
  const anchorTop = statusBarRect ? Math.min(rect.top, statusBarRect.top) : rect.top;
  const width = Math.min(POPOVER_WIDTH_BY_KIND[kind], Math.max(180, vw - POPOVER_EDGE_MARGIN_PX * 2));
  const rawLeft = rect.right - width;
  const left = Math.max(POPOVER_EDGE_MARGIN_PX, Math.min(rawLeft, vw - width - POPOVER_EDGE_MARGIN_PX));
  const bottom = Math.max(POPOVER_EDGE_MARGIN_PX, vh - anchorTop + POPOVER_VERTICAL_GAP_PX);
  const availableTop = Math.max(
    POPOVER_MIN_MAX_HEIGHT_PX,
    anchorTop - POPOVER_EDGE_MARGIN_PX - POPOVER_VERTICAL_GAP_PX,
  );
  const maxHeight = Math.min(POPOVER_MAX_HEIGHT_PX, availableTop);
  return { left: Math.round(left), bottom: Math.round(bottom), width: Math.round(width), maxHeight: Math.round(maxHeight) };
}

export const PocketMonacoEditor = forwardRef<PocketMonacoEditorHandle, PocketMonacoEditorProps>(
  function PocketMonacoEditor(
    {
      fileKey,
      filePath,
      codeLang,
      value,
      onChange,
      onSave,
      onRequestExit,
      onAllSelectedChange,
      onDocStatsChange,
      initialCursor,
      autoFocus = true,
      encoding = "utf-8",
      detectedEncoding,
      onReopenWithEncoding,
      onSaveWithEncoding,
      statusBarMenuMode = "cycle",
      active,
    },
    ref,
  ) {
    const toast = useToast();
    const colorScheme = useActiveColorScheme();

    const hostRef = useRef<HTMLDivElement | null>(null);
    const stageRef = useRef<HTMLDivElement | null>(null);
    const popoverRef = useRef<HTMLDivElement | null>(null);
    const indentTriggerRef = useRef<HTMLButtonElement | null>(null);
    const eolTriggerRef = useRef<HTMLButtonElement | null>(null);
    const encodingTriggerRef = useRef<HTMLButtonElement | null>(null);

    const monacoRef = useRef<MonacoModule | null>(null);
    const syncThemesRef = useRef<((monaco: MonacoModule, scheme: "light" | "dark") => string) | null>(null);
    const editorRef = useRef<MonacoNs.editor.IStandaloneCodeEditor | null>(null);
    const modelRef = useRef<MonacoNs.editor.ITextModel | null>(null);
    const modelDisposablesRef = useRef<Array<{ dispose(): void }>>([]);
    const mountedFileKeyRef = useRef<string | null>(null);
    const mountedLangIdRef = useRef<string | null>(null);
    const mountedFilePathRef = useRef<string | null>(null);
    const lastKnownEolRef = useRef<"LF" | "CRLF">(value.includes("\r\n") ? "CRLF" : "LF");
    const lastAppliedTypoRef = useRef<string | null>(null);
    const suppressChangeRef = useRef(false);
    const pendingCursorRef = useRef<MonacoInitialCursor | null>(initialCursor ?? null);
    const initialCursorRef = useRef<MonacoInitialCursor | null>(initialCursor ?? null);
    initialCursorRef.current = initialCursor ?? null;
    const appliedCursorRef = useRef<MonacoInitialCursor | null>(null);

    const fileKeyRef = useRef(fileKey);
    fileKeyRef.current = fileKey;
    const filePathRef = useRef(filePath);
    filePathRef.current = filePath;
    const valueRef = useRef(value);
    valueRef.current = value;
    const onChangeRef = useRef(onChange);
    onChangeRef.current = onChange;
    const onSaveRef = useRef(onSave);
    onSaveRef.current = onSave;
    const onRequestExitRef = useRef(onRequestExit);
    onRequestExitRef.current = onRequestExit;
    const onAllSelectedChangeRef = useRef(onAllSelectedChange);
    onAllSelectedChangeRef.current = onAllSelectedChange;
    const onDocStatsChangeRef = useRef(onDocStatsChange);
    onDocStatsChangeRef.current = onDocStatsChange;
    const colorSchemeRef = useRef(colorScheme);
    colorSchemeRef.current = colorScheme;
    const activeRef = useRef(active);
    activeRef.current = active;
    const autoFocusRef = useRef(autoFocus);
    autoFocusRef.current = autoFocus;

    // Evaluate large-file profile strictly on file load (`fileKey`), never per keystroke (avoids O(N) TextEncoder/split lag).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    const largeProfile = useMemo(() => evaluateLargeFileEditorProfile(valueRef.current), [fileKey]);
    const largeProfileRef = useRef(largeProfile);
    largeProfileRef.current = largeProfile;
    const approxBytesRef = useRef<number>(0);

    const detectedLangId = useMemo(() => resolveMonacoLanguageId(filePath, codeLang), [codeLang, filePath]);
    const detectedLangIdRef = useRef(detectedLangId);
    detectedLangIdRef.current = detectedLangId;

    const [ready, setReady] = useState<boolean>(() => getPrewarmedMonacoBundleSync() !== null);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [languageId, setLanguageId] = useState<string>(detectedLangId);
    const [wordWrap, setWordWrap] = useState<boolean>(false);
    const [minimapEnabled, setMinimapEnabled] = useState<boolean>(() => !largeProfile.disableMinimap);
    const [insertSpaces, setInsertSpaces] = useState<boolean>(true);
    const [tabSize, setTabSize] = useState<number>(MONACO_DEFAULT_TAB_SIZE);
    const [eol, setEol] = useState<"LF" | "CRLF">(() => (value.includes("\r\n") ? "CRLF" : "LF"));
    const [localFallbackEncoding, setLocalFallbackEncoding] = useState<FileEncoding>(encoding);
    const [openMenu, setOpenMenu] = useState<StatusPopoverKind | null>(null);
    const [encodingActionTab, setEncodingActionTab] = useState<"reopen" | "save">("reopen");
    const [menuPlacement, setMenuPlacement] = useState<PopoverPlacement | null>(null);
    const [cursorStatus, setCursorStatus] = useState<EditorCursorStatus>({
      lineNumber: initialCursor?.lineNumber ?? 1,
      column: initialCursor?.column ?? 1,
      cursorCount: 1,
      selectedChars: 0,
      selectedLines: 0,
    });

    const openMenuRef = useRef<StatusPopoverKind | null>(null);
    openMenuRef.current = openMenu;
    const wordWrapRef = useRef(wordWrap);
    wordWrapRef.current = wordWrap;
    const minimapRef = useRef(minimapEnabled);
    minimapRef.current = minimapEnabled;

    const effectiveEncoding = onReopenWithEncoding || onSaveWithEncoding ? encoding : localFallbackEncoding;
    const effectiveDetectedEncoding = detectedEncoding ?? effectiveEncoding;
    const effectiveEncodingMeta = getFileEncodingMeta(effectiveEncoding);
    const detectedEncodingMeta = getFileEncodingMeta(effectiveDetectedEncoding);

    useEffect(() => {
      setLocalFallbackEncoding(encoding);
    }, [encoding]);

    useEffect(() => {
      if (initialCursor) {
        pendingCursorRef.current = initialCursor;
      }
    }, [initialCursor]);

    const closeStatusMenu = useCallback(() => {
      setOpenMenu(null);
      setMenuPlacement(null);
      setEncodingActionTab("reopen");
    }, []);

    const toggleStatusMenu = useCallback((kind: StatusPopoverKind, trigger: HTMLElement | null) => {
      if (openMenuRef.current === kind) {
        setOpenMenu(null);
        setMenuPlacement(null);
        setEncodingActionTab("reopen");
        return;
      }
      if (!trigger) return;
      if (kind === "encoding") {
        setEncodingActionTab("reopen");
      }
      setMenuPlacement(computePopoverPlacement(trigger, kind));
      setOpenMenu(kind);
    }, []);

    // Coordinate open status popovers with overlayStore, Escape, resize, and outside clicks.
    useEffect(() => {
      if (!openMenu) return;
      overlayStore.set((prev) => ({ open: prev.open + 1 }));

      const triggerFor = (kind: StatusPopoverKind): HTMLElement | null => {
        if (kind === "indent") return indentTriggerRef.current;
        if (kind === "eol") return eolTriggerRef.current;
        return encodingTriggerRef.current;
      };

      const onPointerDown = (ev: PointerEvent) => {
        const target = ev.target as Node | null;
        if (!target) return;
        if (popoverRef.current?.contains(target)) return;
        if (triggerFor(openMenu)?.contains(target)) return;
        closeStatusMenu();
      };

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          closeStatusMenu();
          editorRef.current?.focus();
        }
      };

      const onResize = () => {
        const trigger = triggerFor(openMenu);
        if (!trigger) {
          closeStatusMenu();
          return;
        }
        setMenuPlacement(computePopoverPlacement(trigger, openMenu));
      };

      const onGlobalClose = () => {
        closeStatusMenu();
      };

      window.addEventListener("pointerdown", onPointerDown, true);
      window.addEventListener("keydown", onKeyDown, true);
      window.addEventListener("resize", onResize);
      window.addEventListener("pocket:close-popovers", onGlobalClose);

      return () => {
        overlayStore.set((prev) => ({ open: Math.max(0, prev.open - 1) }));
        window.removeEventListener("pointerdown", onPointerDown, true);
        window.removeEventListener("keydown", onKeyDown, true);
        window.removeEventListener("resize", onResize);
        window.removeEventListener("pocket:close-popovers", onGlobalClose);
      };
    }, [closeStatusMenu, openMenu]);

    const scheduleLayout = useCallback(() => {
      const ed = editorRef.current;
      const el = stageRef.current;
      if (!ed || !el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        ed.layout({ width: Math.floor(rect.width), height: Math.floor(rect.height) });
      }
    }, []);

    const applyCursorTarget = useCallback((target: MonacoInitialCursor, shouldFocus = true) => {
      const ed = editorRef.current;
      const model = modelRef.current;
      if (!ed || !model || model.isDisposed()) return;
      const lineCount = Math.max(1, model.getLineCount());
      const clampedLine = Math.max(1, Math.min(lineCount, Math.floor(target.lineNumber || 1)));
      const maxCol = Math.max(1, model.getLineMaxColumn(clampedLine));
      const clampedCol = Math.max(1, Math.min(maxCol, Math.floor(target.column || 1)));
      ed.setPosition({ lineNumber: clampedLine, column: clampedCol });
      if (typeof target.scrollTop === "number" && Number.isFinite(target.scrollTop) && target.scrollTop >= 0) {
        ed.setScrollTop(target.scrollTop);
      }
      ed.revealPositionInCenterIfOutsideViewport({ lineNumber: clampedLine, column: clampedCol });
      if (shouldFocus) ed.focus();
    }, []);

    const openFindWidget = useCallback((seed?: string) => {
      const ed = editorRef.current;
      if (!ed) return;
      ed.focus();
      if (seed) {
        const findCtrl = ed.getContribution("editor.contrib.findController") as
          | {
              start?: (opts: {
                forceRevealReplace?: boolean;
                seedSearchStringFromSelection?: string;
                shouldFocus?: number;
                shouldAnimate?: boolean;
                searchString?: string;
              }) => void;
              setSearchString?: (s: string) => void;
            }
          | null;
        if (findCtrl?.start) {
          findCtrl.start({
            forceRevealReplace: false,
            seedSearchStringFromSelection: "none",
            shouldFocus: 1,
            shouldAnimate: true,
            searchString: seed,
          });
          findCtrl.setSearchString?.(seed);
          return;
        }
      }
      ed.trigger("pocket", "actions.find", null);
    }, []);

    const openReplaceWidget = useCallback(() => {
      const ed = editorRef.current;
      if (!ed) return;
      ed.focus();
      ed.trigger("pocket", "editor.action.startFindReplaceAction", null);
    }, []);

    const openGoToLineWidget = useCallback(() => {
      const ed = editorRef.current;
      if (!ed) return;
      closeStatusMenu();
      ed.focus();
      const action = ed.getAction("editor.action.gotoLine");
      if (action) {
        void action.run();
        return;
      }
      ed.trigger("pocket", "editor.action.gotoLine", null);
    }, [closeStatusMenu]);

    const openCommandPaletteWidget = useCallback(() => {
      const ed = editorRef.current;
      if (!ed) return;
      closeStatusMenu();
      ed.focus();
      ed.trigger("pocket", "editor.action.quickCommand", null);
    }, [closeStatusMenu]);

    useImperativeHandle(
      ref,
      () => ({
        focus() {
          editorRef.current?.focus();
        },
        openFind(seed?: string) {
          openFindWidget(seed);
        },
        openReplace() {
          openReplaceWidget();
        },
        openGoToLine() {
          openGoToLineWidget();
        },
        openCommandPalette() {
          openCommandPaletteWidget();
        },
        setPositionAndReveal(lineNumber: number, column = 1, scrollTop?: number) {
          applyCursorTarget({ lineNumber, column, scrollTop });
        },
        getEditor() {
          return editorRef.current;
        },
      }),
      [applyCursorTarget, openCommandPaletteWidget, openFindWidget, openGoToLineWidget, openReplaceWidget],
    );

    const toggleWordWrap = useCallback(() => {
      setWordWrap((prev) => {
        const next = !prev;
        wordWrapRef.current = next;
        editorRef.current?.updateOptions({ wordWrap: next ? "on" : "off" });
        return next;
      });
    }, []);

    const toggleMinimap = useCallback(() => {
      setMinimapEnabled((prev) => {
        const next = !prev;
        minimapRef.current = next;
        editorRef.current?.updateOptions({ minimap: { enabled: next } });
        return next;
      });
    }, []);

    const applyIndentDisplay = useCallback(
      (nextInsertSpaces: boolean, nextTabSize: number) => {
        const model = modelRef.current;
        setInsertSpaces(nextInsertSpaces);
        setTabSize(nextTabSize);
        if (model && !model.isDisposed()) {
          model.updateOptions({ insertSpaces: nextInsertSpaces, tabSize: nextTabSize });
        }
        closeStatusMenu();
        editorRef.current?.focus();
      },
      [closeStatusMenu],
    );

    const convertDocIndentation = useCallback(
      (target: "spaces" | "tabs") => {
        const ed = editorRef.current;
        const model = modelRef.current;
        if (!ed || !model || model.isDisposed()) return;
        const width = model.getOptions().tabSize || tabSize;
        const current = model.getValue();
        const converted =
          target === "spaces"
            ? convertLeadingIndentationToSpaces(current, width)
            : convertLeadingIndentationToTabs(current, width);
        const nextInsertSpaces = target === "spaces";
        model.updateOptions({ insertSpaces: nextInsertSpaces, tabSize: width });
        setInsertSpaces(nextInsertSpaces);
        if (converted !== current) {
          ed.executeEdits("pocket-indent-convert", [
            {
              range: model.getFullModelRange(),
              text: converted,
              forceMoveMarkers: true,
            },
          ]);
        }
        closeStatusMenu();
        ed.focus();
        toast(target === "spaces" ? "已将文档缩进转换为空格" : "已将文档缩进转换为制表符");
      },
      [closeStatusMenu, tabSize, toast],
    );

    const redetectDocIndentation = useCallback(() => {
      const model = modelRef.current;
      if (!model || model.isDisposed()) return;
      model.detectIndentation(true, MONACO_DEFAULT_TAB_SIZE);
      const opts = model.getOptions();
      setInsertSpaces(opts.insertSpaces);
      setTabSize(opts.tabSize);
      closeStatusMenu();
      editorRef.current?.focus();
      toast(`已按内容重新检测缩进（${formatIndentLabel(opts.insertSpaces, opts.tabSize)}）`);
    }, [closeStatusMenu, toast]);

    const cycleIndentation = useCallback(() => {
      const model = modelRef.current;
      const curIdx = LEGACY_CYCLE_INDENT_PRESETS.findIndex(
        (p) => p.insertSpaces === insertSpaces && p.tabSize === tabSize,
      );
      const next = LEGACY_CYCLE_INDENT_PRESETS[(curIdx + 1) % LEGACY_CYCLE_INDENT_PRESETS.length]!;
      setInsertSpaces(next.insertSpaces);
      setTabSize(next.tabSize);
      if (model && !model.isDisposed()) {
        model.updateOptions({ insertSpaces: next.insertSpaces, tabSize: next.tabSize });
      }
      editorRef.current?.focus();
    }, [insertSpaces, tabSize]);

    const applyEol = useCallback(
      (nextEol: "LF" | "CRLF") => {
        const monaco = monacoRef.current;
        const model = modelRef.current;
        if (!monaco || !model || model.isDisposed()) return;
        const prevEol = model.getEOL() === "\r\n" ? "CRLF" : "LF";
        if (prevEol !== nextEol) {
          model.pushEOL(
            nextEol === "CRLF"
              ? monaco.editor.EndOfLineSequence.CRLF
              : monaco.editor.EndOfLineSequence.LF,
          );
          const nextVal = model.getValue();
          if (nextVal !== valueRef.current) {
            valueRef.current = nextVal;
            const lineBreaks = Math.max(0, model.getLineCount() - 1);
            approxBytesRef.current = Math.max(
              0,
              approxBytesRef.current + (nextEol === "CRLF" ? lineBreaks : -lineBreaks),
            );
            onDocStatsChangeRef.current?.({
              lineCount: model.getLineCount(),
              byteSize: approxBytesRef.current,
            });
            onChangeRef.current(nextVal);
          }
        }
        setEol(nextEol);
        closeStatusMenu();
        editorRef.current?.focus();
      },
      [closeStatusMenu],
    );

    const handleIndentTriggerClick = useCallback(() => {
      if (statusBarMenuMode === "popover") {
        toggleStatusMenu("indent", indentTriggerRef.current);
        return;
      }
      cycleIndentation();
    }, [cycleIndentation, statusBarMenuMode, toggleStatusMenu]);

    const handleEolTriggerClick = useCallback(() => {
      if (statusBarMenuMode === "popover") {
        toggleStatusMenu("eol", eolTriggerRef.current);
        return;
      }
      applyEol(eol === "LF" ? "CRLF" : "LF");
    }, [applyEol, eol, statusBarMenuMode, toggleStatusMenu]);

    const handleEncodingOptionSelect = useCallback(
      (targetEncoding: FileEncoding) => {
        const action = encodingActionTab;
        closeStatusMenu();
        if (action === "reopen") {
          if (onReopenWithEncoding) {
            onReopenWithEncoding(targetEncoding);
          } else {
            setLocalFallbackEncoding(targetEncoding);
          }
        } else {
          if (onSaveWithEncoding) {
            onSaveWithEncoding(targetEncoding);
          } else {
            setLocalFallbackEncoding(targetEncoding);
          }
        }
      },
      [closeStatusMenu, encodingActionTab, onReopenWithEncoding, onSaveWithEncoding],
    );

    const handleLanguageChange = useCallback((nextLang: string) => {
      setLanguageId(nextLang);
      const monaco = monacoRef.current;
      const model = modelRef.current;
      if (monaco && model && !model.isDisposed()) {
        monaco.editor.setModelLanguage(model, nextLang);
      }
      editorRef.current?.focus();
    }, []);

    const disposeModelListeners = useCallback(() => {
      const list = modelDisposablesRef.current;
      for (let i = 0; i < list.length; i += 1) {
        try {
          list[i]!.dispose();
        } catch {
          // ignore
        }
      }
      list.length = 0;
    }, []);

    // Defer detached model disposal across two microtask ticks after editor detach so Monaco's in-flight
    // `WordHighlighter._run()` -> `InMemoryTextModelService._acquire()` (`await Promise.resolve()` + caller
    // continuation) completes and releases its model reference before `model.dispose()` runs (0 errors, 0 leaks).
    const disposeDetachedModel = useCallback((model: MonacoNs.editor.ITextModel | null) => {
      if (!model || model.isDisposed()) return;
      const runDispose = () => {
        if (!model.isDisposed()) {
          try {
            model.dispose();
          } catch {
            // ignore
          }
        }
      };
      if (typeof queueMicrotask === "function") {
        queueMicrotask(() => queueMicrotask(runDispose));
      } else {
        void Promise.resolve().then(() => Promise.resolve().then(runDispose));
      }
    }, []);

    const syncCursorAndSelection = useCallback(() => {
      const editor = editorRef.current;
      const model = modelRef.current;
      if (!editor || !model || model.isDisposed()) return;
      const pos = editor.getPosition() ?? { lineNumber: 1, column: 1 };
      const sels = editor.getSelections() ?? [];
      let selectedChars = 0;
      let selectedLines = 0;
      for (let i = 0; i < sels.length; i += 1) {
        const s = sels[i]!;
        if (!s.isEmpty()) {
          selectedChars += model.getValueLengthInRange(s);
          selectedLines += s.endLineNumber - s.startLineNumber + 1;
        }
      }
      const fullRange = model.getFullModelRange();
      const isAllSelected =
        sels.length === 1 &&
        Boolean(sels[0]) &&
        !sels[0]!.isEmpty() &&
        sels[0]!.equalsRange(fullRange) &&
        model.getValueLength() > 0;
      onAllSelectedChangeRef.current?.(isAllSelected);
      setCursorStatus({
        lineNumber: pos.lineNumber,
        column: pos.column,
        cursorCount: Math.max(1, sels.length),
        selectedChars,
        selectedLines,
      });
    }, []);

    const bindActiveModel = useCallback(
      (model: MonacoNs.editor.ITextModel, initialText: string) => {
        disposeModelListeners();
        modelRef.current = model;
        const utf8Encoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
        approxBytesRef.current = utf8Encoder ? utf8Encoder.encode(initialText).byteLength : initialText.length;

        model.detectIndentation(true, MONACO_DEFAULT_TAB_SIZE);
        const resolvedOpts = model.getOptions();
        setInsertSpaces(resolvedOpts.insertSpaces);
        setTabSize(resolvedOpts.tabSize);
        const initialEol: "LF" | "CRLF" = model.getEOL() === "\r\n" ? "CRLF" : "LF";
        lastKnownEolRef.current = initialEol;
        setEol(initialEol);
        onDocStatsChangeRef.current?.({
          lineCount: model.getLineCount(),
          byteSize: approxBytesRef.current,
        });

        modelDisposablesRef.current.push(
          model.onDidChangeContent((ev) => {
            if (suppressChangeRef.current || model.isDisposed() || modelRef.current !== model) return;
            const nextVal = model.getValue();
            valueRef.current = nextVal;
            const currentEol: "LF" | "CRLF" = model.getEOL() === "\r\n" ? "CRLF" : "LF";
            let byteDelta = 0;
            if (ev.changes.length === 0 && currentEol !== lastKnownEolRef.current) {
              const lineBreaks = Math.max(0, model.getLineCount() - 1);
              byteDelta = currentEol === "CRLF" ? lineBreaks : -lineBreaks;
            } else {
              // O(1) incremental byte delta + O(1) model.getLineCount() — zero full-document scan on keystrokes.
              for (let i = 0; i < ev.changes.length; i += 1) {
                const ch = ev.changes[i]!;
                const addedBytes = utf8Encoder ? utf8Encoder.encode(ch.text).byteLength : ch.text.length;
                byteDelta += addedBytes - ch.rangeLength;
              }
            }
            lastKnownEolRef.current = currentEol;
            setEol(currentEol);
            approxBytesRef.current = Math.max(0, approxBytesRef.current + byteDelta);
            onDocStatsChangeRef.current?.({
              lineCount: model.getLineCount(),
              byteSize: approxBytesRef.current,
            });
            onChangeRef.current(nextVal);
          }),
        );

        modelDisposablesRef.current.push(
          model.onDidChangeOptions(() => {
            if (model.isDisposed() || modelRef.current !== model) return;
            const opts = model.getOptions();
            setInsertSpaces(opts.insertSpaces);
            setTabSize(opts.tabSize);
            const nextEol: "LF" | "CRLF" = model.getEOL() === "\r\n" ? "CRLF" : "LF";
            lastKnownEolRef.current = nextEol;
            setEol(nextEol);
          }),
        );
      },
      [disposeModelListeners],
    );

    // Effect A (Editor Instance Lifecycle): runs ONCE on mount/unmount (never torn down on fileKey/language switches).
    // When Monaco is already prewarmed, synchronously creates model + editor inside useLayoutEffect BEFORE first paint.
    useIsomorphicLayoutEffect(() => {
      let cancelled = false;
      let rafId: number | null = null;
      let resizeObs: ResizeObserver | null = null;
      let editor: MonacoNs.editor.IStandaloneCodeEditor | null = null;
      const editorDisposables: Array<{ dispose(): void }> = [];

      const mountEditorInstance = (
        monaco: MonacoModule,
        syncThemes: (m: MonacoModule, scheme: "light" | "dark") => string,
      ) => {
        if (cancelled) return;
        const stageEl = stageRef.current;
        if (!stageEl) return;

        monacoRef.current = monaco;
        syncThemesRef.current = syncThemes;
        const activeTheme = syncThemes(monaco, colorSchemeRef.current);
        const typo = readPocketEditorTypography();
        lastAppliedTypoRef.current = `${typo.fontSize}|${typo.lineHeight}|${typo.fontFamily}`;

        const currentFileKey = fileKeyRef.current;
        const currentFilePath = filePathRef.current;
        const currentLangId = detectedLangIdRef.current;
        const currentValue = valueRef.current;
        const profile = largeProfileRef.current;

        const initialModel = monaco.editor.createModel(currentValue, currentLangId);
        initialModel.updateOptions({
          tabSize: MONACO_DEFAULT_TAB_SIZE,
          insertSpaces: true,
        });
        modelRef.current = initialModel;

        const effectiveWrap = wordWrapRef.current && !profile.disableWordWrap;
        const effectiveMinimap = minimapRef.current && !profile.disableMinimap;

        suppressChangeRef.current = true;
        try {
          editor = monaco.editor.create(stageEl, {
            model: initialModel,
            theme: activeTheme,
            // Disabled intentionally: automaticLayout polls via 100ms setInterval (triggers WebKit CPU burn).
            // Layout is driven strictly by ResizeObserver coalesced into requestAnimationFrame below.
            automaticLayout: false,
            fontSize: typo.fontSize,
            lineHeight: typo.lineHeight,
            fontFamily: typo.fontFamily,
            fontLigatures: false,
            tabSize: MONACO_DEFAULT_TAB_SIZE,
            insertSpaces: true,
            detectIndentation: true,
            wordWrap: effectiveWrap ? "on" : "off",
            minimap: {
              enabled: effectiveMinimap,
              renderCharacters: false,
              maxColumn: 100,
              showSlider: "mouseover",
            },
            stickyScroll: {
              enabled: !profile.disableStickyScroll,
              maxLineCount: 4,
            },
            folding: !profile.disableFolding,
            foldingHighlight: !profile.disableFolding,
            showFoldingControls: "mouseover",
            bracketPairColorization: {
              enabled: !profile.isLargeFile,
            },
            guides: {
              bracketPairs: !profile.isLargeFile,
              indentation: true,
              highlightActiveIndentation: true,
            },
            autoClosingBrackets: "languageDefined",
            autoClosingQuotes: "languageDefined",
            autoSurround: "languageDefined",
            autoIndent: "full",
            renderLineHighlight: "all",
            occurrencesHighlight: profile.isLargeFile ? "off" : "singleFile",
            selectionHighlight: !profile.isLargeFile,
            cursorBlinking: "smooth",
            cursorSmoothCaretAnimation: "on",
            smoothScrolling: true,
            multiCursorModifier: "alt",
            find: {
              addExtraSpaceOnTop: true,
              autoFindInSelection: "multiline",
              seedSearchStringFromSelection: "selection",
            },
            scrollBeyondLastLine: false,
            roundedSelection: true,
            padding: { top: 10, bottom: 20 },
            fixedOverflowWidgets: true,
            largeFileOptimizations: true,
            maxTokenizationLineLength: profile.maxTokenizationLineLength,
            ariaLabel: `编辑 ${currentFilePath}`,
            scrollbar: {
              verticalScrollbarSize: 10,
              horizontalScrollbarSize: 10,
              useShadows: false,
            },
          });
        } finally {
          suppressChangeRef.current = false;
        }

        editorRef.current = editor;
        mountedFileKeyRef.current = currentFileKey;
        mountedLangIdRef.current = currentLangId;
        mountedFilePathRef.current = currentFilePath;

        bindActiveModel(initialModel, currentValue);

        // Bind core commands directly inside Monaco so platform parity is 100% deterministic.
        editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
          onSaveRef.current();
        });
        editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.KeyZ, () => {
          toggleWordWrap();
        });
        editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyH, () => {
          editorRef.current?.trigger("pocket", "editor.action.startFindReplaceAction", null);
        });

        // Escape hierarchy: close Pocket popover -> close Monaco overlay -> collapse multi-cursor / selection -> exit edit mode.
        editorDisposables.push(
          editor.onKeyDown((ev) => {
            const activeEditor = editorRef.current;
            const activeModel = modelRef.current;
            if (!activeEditor || !activeModel || activeModel.isDisposed()) return;
            const mod = ev.metaKey || ev.ctrlKey;

            // Non-blocking large-selection copy offload.
            if (mod && !ev.altKey && !ev.shiftKey && ev.keyCode === monaco.KeyCode.KeyC) {
              const sel = activeEditor.getSelection();
              if (sel && !sel.isEmpty()) {
                const selectedText = activeModel.getValueInRange(sel);
                if (selectedText.length >= LARGE_EDITOR_FAST_COPY_CHARS) {
                  ev.preventDefault();
                  ev.stopPropagation();
                  void copyToClipboard(selectedText).then((ok) =>
                    toast(ok ? "已复制选中源码" : "复制失败", !ok),
                  );
                  return;
                }
              }
            }

            if (
              ev.keyCode === monaco.KeyCode.Escape &&
              !ev.ctrlKey &&
              !ev.metaKey &&
              !ev.altKey &&
              !ev.shiftKey
            ) {
              if (openMenuRef.current !== null) {
                ev.preventDefault();
                ev.stopPropagation();
                setOpenMenu(null);
                setMenuPlacement(null);
                setEncodingActionTab("reopen");
                return;
              }
              if (hasVisibleMonacoOverlay(hostRef.current)) {
                return;
              }
              const sels = activeEditor.getSelections() ?? [];
              if (sels.length > 1) {
                return;
              }
              if (sels.length === 1 && sels[0] && !sels[0].isEmpty()) {
                return;
              }
              ev.preventDefault();
              ev.stopPropagation();
              onRequestExitRef.current();
            }
          }),
        );

        editorDisposables.push(editor.onDidChangeCursorSelection(syncCursorAndSelection));
        editorDisposables.push(editor.onDidChangeCursorPosition(syncCursorAndSelection));

        // Coalesced ResizeObserver -> requestAnimationFrame layout (zero polling).
        const requestCoalescedLayout = () => {
          if (rafId !== null) return;
          rafId = window.requestAnimationFrame(() => {
            rafId = null;
            if (cancelled || !editor || !stageRef.current) return;
            const rect = stageRef.current.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) {
              editor.layout({ width: Math.floor(rect.width), height: Math.floor(rect.height) });
            }
          });
        };

        if (typeof ResizeObserver !== "undefined") {
          resizeObs = new ResizeObserver(requestCoalescedLayout);
          resizeObs.observe(stageEl);
        }

        scheduleLayout();
        requestCoalescedLayout();
        syncCursorAndSelection();

        const shouldFocusOnMount =
          activeRef.current &&
          (autoFocusRef.current === true ||
            (autoFocusRef.current === "gentle" && canGentleAutoFocusMonaco(stageEl)));
        const initialTarget = pendingCursorRef.current ?? initialCursorRef.current;
        if (initialTarget) {
          pendingCursorRef.current = null;
          appliedCursorRef.current = initialTarget;
          applyCursorTarget(initialTarget, shouldFocusOnMount);
        } else if (shouldFocusOnMount) {
          editor.focus();
        }
      };

      const prewarmed = getPrewarmedMonacoBundleSync();
      if (prewarmed) {
        setLoadError(null);
        mountEditorInstance(prewarmed.monaco, prewarmed.syncPocketMonacoThemes);
        setReady(true);
      } else {
        setReady(false);
        setLoadError(null);
        void import("../lib/monacoLoader")
          .then(async (loader) => {
            const monaco = await loader.loadMonacoEngine();
            registerLoadedMonacoBundle({
              monaco,
              syncPocketMonacoThemes: loader.syncPocketMonacoThemes,
            });
            if (cancelled) return;
            mountEditorInstance(monaco, loader.syncPocketMonacoThemes);
            setReady(true);
          })
          .catch((err) => {
            if (cancelled) return;
            setLoadError(err instanceof Error ? err.message : String(err));
          });
      }

      return () => {
        cancelled = true;
        if (rafId !== null && typeof window !== "undefined") {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
        resizeObs?.disconnect();
        resizeObs = null;
        onAllSelectedChangeRef.current?.(false);
        disposeModelListeners();
        for (const d of editorDisposables) {
          try {
            d.dispose();
          } catch {
            // ignore
          }
        }
        editorDisposables.length = 0;
        const model = modelRef.current;
        if (editor) {
          try {
            editor.dispose();
          } catch {
            // ignore
          }
        }
        disposeDetachedModel(model);
        if (editorRef.current === editor) editorRef.current = null;
        if (modelRef.current === model) modelRef.current = null;
        mountedFileKeyRef.current = null;
        mountedLangIdRef.current = null;
        mountedFilePathRef.current = null;
      };
    }, [
      applyCursorTarget,
      bindActiveModel,
      disposeDetachedModel,
      disposeModelListeners,
      scheduleLayout,
      syncCursorAndSelection,
      toast,
      toggleWordWrap,
    ]);

    // Effect B (In-Place Model Swap & Language Update): runs BEFORE passive value sync so switching files
    // reuses the mounted `.monaco-editor` DOM node with zero loading flash, isolated undo stack, and zero false dirty edits.
    useIsomorphicLayoutEffect(() => {
      const monaco = monacoRef.current;
      const editor = editorRef.current;
      const isFileChange = mountedFileKeyRef.current !== null && mountedFileKeyRef.current !== fileKey;
      const isLangChange = mountedLangIdRef.current !== null && mountedLangIdRef.current !== detectedLangId;

      if (!monaco || !editor) {
        // Editor is still initializing (cold path); keep local UI state and refs synced with latest props.
        const nextMinimap = !largeProfileRef.current.disableMinimap;
        wordWrapRef.current = false;
        minimapRef.current = nextMinimap;
        setLanguageId(detectedLangId);
        setMinimapEnabled(nextMinimap);
        setWordWrap(false);
        setOpenMenu(null);
        setMenuPlacement(null);
        setEncodingActionTab("reopen");
        pendingCursorRef.current = initialCursorRef.current;
        return;
      }

      if (isFileChange) {
        const profile = largeProfileRef.current;
        const nextMinimap = !profile.disableMinimap;
        wordWrapRef.current = false;
        minimapRef.current = nextMinimap;

        setLanguageId(detectedLangId);
        setMinimapEnabled(nextMinimap);
        setWordWrap(false);
        setOpenMenu(null);
        setMenuPlacement(null);
        setEncodingActionTab("reopen");

        editor.updateOptions({
          wordWrap: "off",
          minimap: {
            enabled: nextMinimap,
            renderCharacters: false,
            maxColumn: 100,
            showSlider: "mouseover",
          },
          stickyScroll: {
            enabled: !profile.disableStickyScroll,
            maxLineCount: 4,
          },
          folding: !profile.disableFolding,
          foldingHighlight: !profile.disableFolding,
          bracketPairColorization: {
            enabled: !profile.isLargeFile,
          },
          guides: {
            bracketPairs: !profile.isLargeFile,
            indentation: true,
            highlightActiveIndentation: true,
          },
          occurrencesHighlight: profile.isLargeFile ? "off" : "singleFile",
          selectionHighlight: !profile.isLargeFile,
          maxTokenizationLineLength: profile.maxTokenizationLineLength,
          ariaLabel: `编辑 ${filePath}`,
        });

        disposeModelListeners();
        const currentValue = valueRef.current;
        const nextModel = monaco.editor.createModel(currentValue, detectedLangId);
        nextModel.updateOptions({
          tabSize: MONACO_DEFAULT_TAB_SIZE,
          insertSpaces: true,
        });

        const model = modelRef.current;
        modelRef.current = nextModel;
        mountedFileKeyRef.current = fileKey;
        mountedLangIdRef.current = detectedLangId;
        mountedFilePathRef.current = filePath;

        suppressChangeRef.current = true;
        try {
          editor.setModel(nextModel);
        } finally {
          suppressChangeRef.current = false;
        }

        if (model && model !== nextModel) {
          disposeDetachedModel(model);
        }

        bindActiveModel(nextModel, currentValue);

        const shouldFocusOnSwap =
          activeRef.current &&
          (autoFocusRef.current === true ||
            (autoFocusRef.current === "gentle" && canGentleAutoFocusMonaco(stageRef.current)));
        const swapCursor = initialCursorRef.current;
        if (swapCursor) {
          pendingCursorRef.current = null;
          appliedCursorRef.current = swapCursor;
          applyCursorTarget(swapCursor, shouldFocusOnSwap);
        } else {
          pendingCursorRef.current = null;
          appliedCursorRef.current = null;
          const curPos = editor.getPosition();
          if (!curPos || curPos.lineNumber !== 1 || curPos.column !== 1) {
            editor.setPosition({ lineNumber: 1, column: 1 });
          }
          const curSel = editor.getSelection();
          if (curSel && !curSel.isEmpty()) {
            editor.setSelection(new monaco.Selection(1, 1, 1, 1));
          }
          if (editor.getScrollTop() !== 0) editor.setScrollTop(0);
          if (editor.getScrollLeft() !== 0) editor.setScrollLeft(0);
          if (shouldFocusOnSwap) {
            editor.focus();
          }
        }

        syncCursorAndSelection();
        scheduleLayout();
        return;
      }

      if (isLangChange) {
        mountedLangIdRef.current = detectedLangId;
        setLanguageId(detectedLangId);
        const currentModel = modelRef.current;
        if (currentModel && !currentModel.isDisposed()) {
          monaco.editor.setModelLanguage(currentModel, detectedLangId);
        }
      }

      if (mountedFilePathRef.current !== filePath) {
        mountedFilePathRef.current = filePath;
        editor.updateOptions({ ariaLabel: `编辑 ${filePath}` });
      }
    }, [
      applyCursorTarget,
      bindActiveModel,
      detectedLangId,
      disposeDetachedModel,
      disposeModelListeners,
      fileKey,
      filePath,
      scheduleLayout,
      syncCursorAndSelection,
    ]);

    // Sync external value changes (e.g., reloading from conflict modal, reopening with another encoding, or discarding edits).
    useEffect(() => {
      const model = modelRef.current;
      if (!model || model.isDisposed()) return;
      if (model.getValue() === value) return;
      suppressChangeRef.current = true;
      try {
        model.setValue(value);
        model.detectIndentation(true, MONACO_DEFAULT_TAB_SIZE);
        const opts = model.getOptions();
        setInsertSpaces(opts.insertSpaces);
        setTabSize(opts.tabSize);
        const nextEol: "LF" | "CRLF" = model.getEOL() === "\r\n" ? "CRLF" : "LF";
        lastKnownEolRef.current = nextEol;
        setEol(nextEol);
        const utf8Encoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
        approxBytesRef.current = utf8Encoder ? utf8Encoder.encode(value).byteLength : value.length;
        onDocStatsChangeRef.current?.({
          lineCount: model.getLineCount(),
          byteSize: approxBytesRef.current,
        });
      } finally {
        suppressChangeRef.current = false;
      }
    }, [value]);

    // Keep Monaco theme & typography synced live with color scheme, custom presets, and --ts zoom.
    useEffect(() => {
      const syncVisuals = () => {
        const monaco = monacoRef.current;
        const editor = editorRef.current;
        if (!monaco || !editor) return;
        syncThemesRef.current?.(monaco, colorScheme);
        const typo = readPocketEditorTypography();
        const typoSig = `${typo.fontSize}|${typo.lineHeight}|${typo.fontFamily}`;
        if (lastAppliedTypoRef.current !== typoSig) {
          lastAppliedTypoRef.current = typoSig;
          editor.updateOptions({
            fontSize: typo.fontSize,
            lineHeight: typo.lineHeight,
            fontFamily: typo.fontFamily,
          });
        }
      };

      syncVisuals();

      if (typeof MutationObserver === "undefined" || typeof document === "undefined") return;
      const obs = new MutationObserver(() => {
        syncVisuals();
      });
      obs.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "data-preset", "data-pocket-theme", "style"],
      });
      return () => obs.disconnect();
    }, [colorScheme, ready]);

    // Re-measure cleanly when switching back from a background tab.
    useEffect(() => {
      if (!active || !ready) return;
      const id = window.requestAnimationFrame(() => scheduleLayout());
      return () => window.cancelAnimationFrame(id);
    }, [active, ready, scheduleLayout]);

    // Apply updated initialCursor if editor is already mounted.
    useEffect(() => {
      if (!ready || !initialCursor) return;
      if (appliedCursorRef.current === initialCursor) return;
      pendingCursorRef.current = null;
      appliedCursorRef.current = initialCursor;
      applyCursorTarget(initialCursor);
    }, [applyCursorTarget, initialCursor, ready]);

    const statusPopoverNode =
      openMenu && menuPlacement && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={popoverRef}
              className="pocket-monaco-popover"
              role="menu"
              data-testid={`monaco-popover-${openMenu}`}
              aria-label={
                openMenu === "indent"
                  ? "缩进设置与转换"
                  : openMenu === "eol"
                    ? "选择行尾序列"
                    : "文件编码操作"
              }
              style={{
                left: menuPlacement.left,
                bottom: menuPlacement.bottom,
                width: menuPlacement.width,
                maxHeight: menuPlacement.maxHeight,
              }}
            >
              {openMenu === "indent" ? (
                <>
                  <div className="pocket-monaco-popover-head">
                    <span className="pocket-monaco-popover-title">缩进方式与宽度</span>
                    <span className="pocket-monaco-popover-meta mono">
                      {formatIndentLabel(insertSpaces, tabSize)}
                    </span>
                  </div>
                  <div className="pocket-monaco-popover-body">
                    <div className="pocket-monaco-popover-section">更改缩进显示宽度</div>
                    {INDENT_MENU_PRESETS.map((preset) => {
                      const selected =
                        preset.insertSpaces === insertSpaces && preset.tabSize === tabSize;
                      return (
                        <button
                          key={preset.testId}
                          type="button"
                          role="menuitemradio"
                          aria-checked={selected}
                          data-testid={preset.testId}
                          className={`pocket-monaco-popover-item${selected ? " is-selected" : ""}`}
                          onClick={() => applyIndentDisplay(preset.insertSpaces, preset.tabSize)}
                        >
                          <span className="pocket-monaco-popover-item-main mono">{preset.label}</span>
                          {selected ? <Check size={13} aria-hidden="true" /> : null}
                        </button>
                      );
                    })}
                    <div className="pocket-monaco-popover-sep" role="separator" />
                    <div className="pocket-monaco-popover-section">转换文档缩进</div>
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="monaco-indent-convert-spaces"
                      className="pocket-monaco-popover-item"
                      onClick={() => convertDocIndentation("spaces")}
                    >
                      <span className="pocket-monaco-popover-item-main">将文档缩进转换为空格</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="monaco-indent-convert-tabs"
                      className="pocket-monaco-popover-item"
                      onClick={() => convertDocIndentation("tabs")}
                    >
                      <span className="pocket-monaco-popover-item-main">将文档缩进转换为制表符</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="monaco-indent-redetect"
                      className="pocket-monaco-popover-item"
                      onClick={redetectDocIndentation}
                    >
                      <span className="pocket-monaco-popover-item-main">
                        <RefreshCw size={12} aria-hidden="true" />
                        <span>按内容重新检测缩进</span>
                      </span>
                    </button>
                  </div>
                </>
              ) : openMenu === "eol" ? (
                <>
                  <div className="pocket-monaco-popover-head">
                    <span className="pocket-monaco-popover-title">选择行尾序列</span>
                    <span className="pocket-monaco-popover-meta mono">{eol}</span>
                  </div>
                  <div className="pocket-monaco-popover-body">
                    {(
                      [
                        { id: "LF" as const, label: "LF", desc: "Unix / macOS (\\n)" },
                        { id: "CRLF" as const, label: "CRLF", desc: "Windows (\\r\\n)" },
                      ] as const
                    ).map((opt) => {
                      const selected = eol === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={selected}
                          data-testid={`monaco-eol-opt-${opt.id}`}
                          className={`pocket-monaco-popover-item${selected ? " is-selected" : ""}`}
                          onClick={() => applyEol(opt.id)}
                        >
                          <span className="pocket-monaco-popover-item-copy">
                            <span className="pocket-monaco-popover-item-main mono">{opt.label}</span>
                            <span className="pocket-monaco-popover-item-desc">{opt.desc}</span>
                          </span>
                          {selected ? <Check size={13} aria-hidden="true" /> : null}
                        </button>
                      );
                    })}
                  </div>
                </>
              ) : (
                <>
                  <div className="pocket-monaco-popover-head">
                    <span className="pocket-monaco-popover-title">文件编码</span>
                    <span className="pocket-monaco-popover-meta mono" data-testid="monaco-encoding-detected-meta">
                      自动检测：{detectedEncodingMeta.shortLabel}
                    </span>
                  </div>
                  <div className="pocket-monaco-popover-tabs" role="tablist" aria-label="编码操作方式">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={encodingActionTab === "reopen"}
                      data-testid="monaco-encoding-tab-reopen"
                      className={`pocket-monaco-popover-tab${encodingActionTab === "reopen" ? " is-active" : ""}`}
                      onClick={() => setEncodingActionTab("reopen")}
                    >
                      通过编码重新打开
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={encodingActionTab === "save"}
                      data-testid="monaco-encoding-tab-save"
                      className={`pocket-monaco-popover-tab${encodingActionTab === "save" ? " is-active" : ""}`}
                      onClick={() => setEncodingActionTab("save")}
                    >
                      通过编码保存
                    </button>
                  </div>
                  <div className="pocket-monaco-popover-body">
                    {FILE_ENCODING_CATALOG.map((item) => {
                      const selected = item.id === effectiveEncoding;
                      const isAutoDetected = item.id === effectiveDetectedEncoding;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={selected}
                          data-testid={`monaco-encoding-opt-${item.id}`}
                          className={`pocket-monaco-popover-item${selected ? " is-selected" : ""}`}
                          onClick={() => handleEncodingOptionSelect(item.id)}
                        >
                          <span className="pocket-monaco-popover-item-copy">
                            <span className="pocket-monaco-popover-item-row">
                              <span className="pocket-monaco-popover-item-main mono">{item.label}</span>
                              {isAutoDetected ? (
                                <span className="pocket-monaco-popover-badge">自动检测</span>
                              ) : null}
                            </span>
                            <span className="pocket-monaco-popover-item-desc">{item.description}</span>
                          </span>
                          {selected ? <Check size={13} aria-hidden="true" /> : null}
                        </button>
                      );
                    })}
                  </div>
                </>
              )}
            </div>,
            document.body,
          )
        : null;

    return (
      <div
        ref={hostRef}
        className="pocket-monaco-host"
        data-testid="pocket-monaco-editor"
        data-monaco-ready={ready ? "1" : "0"}
        data-monaco-theme={colorScheme === "dark" ? "pocket-dark" : "pocket-light"}
        data-monaco-lang={languageId}
        data-monaco-encoding={effectiveEncoding}
        data-monaco-large-file={largeProfile.isLargeFile ? "1" : "0"}
      >
        {largeProfile.isLargeFile ? (
          <div className="pocket-monaco-large-banner" data-testid="monaco-large-file-banner" role="status">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>
              {largeProfile.reason === "long-line"
                ? `检测到超长单行（${largeProfile.maxLineLen.toLocaleString()} 字符），已自动关闭缩略图与高耗时分词以保持流畅`
                : `文件体积较大（${(largeProfile.byteSize / (1024 * 1024)).toFixed(1)} MB），已自动开启大文件轻量加速模式`}
            </span>
          </div>
        ) : null}

        <div className="pocket-monaco-stage-wrap">
          <div ref={stageRef} className="pocket-monaco-stage" />
          {!ready && !loadError ? (
            <div className="pocket-monaco-loading" data-testid="pocket-monaco-loading" role="status">
              <div className="pocket-monaco-loading-lines" aria-hidden="true">
                <span style={{ width: "42%" }} />
                <span style={{ width: "68%" }} />
                <span style={{ width: "54%" }} />
              </div>
              <span className="pocket-monaco-loading-text">正在加载专业代码编辑器…</span>
            </div>
          ) : null}
          {loadError ? (
            <div className="pocket-monaco-error" role="alert">
              <AlertTriangle size={15} aria-hidden="true" />
              <span>编辑器初始化失败：{loadError}</span>
            </div>
          ) : null}
        </div>

        <div className="pocket-monaco-status" data-testid="pocket-monaco-status" role="status" aria-label="编辑器状态栏">
          <div className="pocket-monaco-status-group">
            <button
              type="button"
              className="pocket-monaco-status-btn mono"
              data-testid="monaco-status-position"
              title="跳转到指定行 (Ctrl+G)"
              onMouseDown={(ev) => ev.preventDefault()}
              onClick={openGoToLineWidget}
            >
              行 {cursorStatus.lineNumber}, 列 {cursorStatus.column}
              {cursorStatus.cursorCount > 1 ? ` · ${cursorStatus.cursorCount} 光标` : ""}
            </button>

            {cursorStatus.selectedChars > 0 ? (
              <span className="pocket-monaco-status-pill mono" data-testid="monaco-status-selection">
                已选 {cursorStatus.selectedChars} 字符
                {cursorStatus.selectedLines > 1 ? ` / ${cursorStatus.selectedLines} 行` : ""}
              </span>
            ) : null}

            <button
              type="button"
              className="pocket-monaco-status-btn"
              data-testid="monaco-status-find"
              title="查找与替换 (⌘/Ctrl+F, ⌘/Ctrl+H)"
              onClick={() => openFindWidget()}
            >
              <Search size={11.5} aria-hidden="true" />
              <span>查找替换</span>
            </button>

            <button
              type="button"
              className="pocket-monaco-status-btn pocket-monaco-status-cmd"
              data-testid="monaco-status-commands"
              title="命令面板 (F1)"
              onClick={openCommandPaletteWidget}
            >
              <Command size={11.5} aria-hidden="true" />
              <span>命令</span>
            </button>
          </div>

          <div className="pocket-monaco-status-group pocket-monaco-status-right">
            <button
              ref={indentTriggerRef}
              type="button"
              className={`pocket-monaco-status-btn mono${openMenu === "indent" ? " is-active" : ""}`}
              data-testid="monaco-status-indent"
              aria-haspopup={statusBarMenuMode === "popover" ? "menu" : undefined}
              aria-expanded={statusBarMenuMode === "popover" ? openMenu === "indent" : undefined}
              title="点击切换缩进方式、宽度或转换文档缩进"
              onClick={handleIndentTriggerClick}
            >
              {formatIndentLabel(insertSpaces, tabSize)}
            </button>

            <button
              ref={eolTriggerRef}
              type="button"
              className={`pocket-monaco-status-btn mono${openMenu === "eol" ? " is-active" : ""}`}
              data-testid="monaco-status-eol"
              aria-haspopup={statusBarMenuMode === "popover" ? "menu" : undefined}
              aria-expanded={statusBarMenuMode === "popover" ? openMenu === "eol" : undefined}
              title="点击切换行尾序列 (LF / CRLF)"
              onClick={handleEolTriggerClick}
            >
              {eol}
            </button>

            <button
              ref={encodingTriggerRef}
              type="button"
              className={`pocket-monaco-status-btn mono${openMenu === "encoding" ? " is-active" : ""}`}
              data-testid="monaco-status-encoding"
              aria-haspopup="menu"
              aria-expanded={openMenu === "encoding"}
              title={`当前编码：${effectiveEncodingMeta.label}（点击通过编码重新打开或保存）`}
              onClick={() => toggleStatusMenu("encoding", encodingTriggerRef.current)}
            >
              {effectiveEncodingMeta.shortLabel}
            </button>

            <div className="pocket-monaco-lang-select" data-testid="monaco-status-lang-wrap">
              <PocketSelect
                size="sm"
                mono
                value={languageId}
                onValueChange={handleLanguageChange}
                options={LANGUAGE_SELECT_OPTIONS}
                ariaLabel="语言模式"
                className="pocket-monaco-lang-trigger"
              />
            </div>

            <button
              type="button"
              className={`pocket-monaco-status-btn${wordWrap ? " is-active" : ""}`}
              data-testid="monaco-status-wrap"
              aria-pressed={wordWrap}
              title="切换自动换行 (Alt+Z)"
              onClick={toggleWordWrap}
            >
              <WrapText size={11.5} aria-hidden="true" />
              <span>换行</span>
            </button>

            <button
              type="button"
              className={`pocket-monaco-status-btn${minimapEnabled ? " is-active" : ""}`}
              data-testid="monaco-status-minimap"
              aria-pressed={minimapEnabled}
              title="显示或隐藏代码缩略图"
              onClick={toggleMinimap}
            >
              <Columns2 size={11.5} aria-hidden="true" />
              <span>缩略图</span>
            </button>
          </div>
        </div>
        {statusPopoverNode}
      </div>
    );
  },
);
