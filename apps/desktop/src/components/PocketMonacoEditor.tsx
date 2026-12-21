import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import type * as MonacoNs from "monaco-editor";
import { AlertTriangle, Columns2, Command, Search, WrapText } from "lucide-react";
import { copyToClipboard } from "../lib/bridge";
import { useActiveColorScheme } from "../lib/colorScheme";
import { LARGE_EDITOR_FAST_COPY_CHARS } from "../lib/editorLogicalEdit";
import {
  evaluateLargeFileEditorProfile,
  MONACO_DEFAULT_TAB_SIZE,
  MONACO_LANGUAGE_CHOICES,
  readPocketEditorTypography,
  resolveMonacoLanguageId,
} from "../lib/monacoSetup";
import type { CodeLanguage } from "../lib/syntaxHighlight";
import { PocketSelect, useToast, type SelectOption } from "./PocketUI";

type MonacoModule = typeof MonacoNs;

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
}

const INDENT_PRESETS: readonly IndentPreset[] = [
  { insertSpaces: true, tabSize: 2, label: "空格: 2" },
  { insertSpaces: true, tabSize: 4, label: "空格: 4" },
  { insertSpaces: false, tabSize: 2, label: "Tab: 2" },
  { insertSpaces: false, tabSize: 4, label: "Tab: 4" },
];

const LANGUAGE_SELECT_OPTIONS: SelectOption[] = MONACO_LANGUAGE_CHOICES.map((item) => ({
  value: item.value,
  label: item.label,
  group: item.group,
}));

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

function canGentleFocusEditor(): boolean {
  if (typeof document === "undefined") return false;
  const active = document.activeElement as HTMLElement | null;
  if (!active || active === document.body || active === document.documentElement) return true;
  if (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.isContentEditable) {
    return false;
  }
  if (active.closest("[role='dialog'], [role='alertdialog'], .pk-modal, .pane-find-bar, .cv-overlay-bar")) {
    return false;
  }
  return true;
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
      active,
    },
    ref,
  ) {
    const toast = useToast();
    const colorScheme = useActiveColorScheme();

    const hostRef = useRef<HTMLDivElement | null>(null);
    const stageRef = useRef<HTMLDivElement | null>(null);
    const monacoRef = useRef<MonacoModule | null>(null);
    const syncThemesRef = useRef<((monaco: MonacoModule, scheme: "light" | "dark") => string) | null>(null);
    const editorRef = useRef<MonacoNs.editor.IStandaloneCodeEditor | null>(null);
    const modelRef = useRef<MonacoNs.editor.ITextModel | null>(null);
    const suppressChangeRef = useRef(false);
    const pendingCursorRef = useRef<MonacoInitialCursor | null>(initialCursor ?? null);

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

    const [ready, setReady] = useState(false);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [languageId, setLanguageId] = useState<string>(detectedLangId);
    const [wordWrap, setWordWrap] = useState<boolean>(false);
    const [minimapEnabled, setMinimapEnabled] = useState<boolean>(() => !largeProfile.disableMinimap);
    const [insertSpaces, setInsertSpaces] = useState<boolean>(true);
    const [tabSize, setTabSize] = useState<number>(MONACO_DEFAULT_TAB_SIZE);
    const [eol, setEol] = useState<"LF" | "CRLF">(() => (value.includes("\r\n") ? "CRLF" : "LF"));
    const [cursorStatus, setCursorStatus] = useState<EditorCursorStatus>({
      lineNumber: initialCursor?.lineNumber ?? 1,
      column: initialCursor?.column ?? 1,
      cursorCount: 1,
      selectedChars: 0,
      selectedLines: 0,
    });

    const wordWrapRef = useRef(wordWrap);
    wordWrapRef.current = wordWrap;
    const minimapRef = useRef(minimapEnabled);
    minimapRef.current = minimapEnabled;

    // Reset language and initial cursor when switching files.
    useEffect(() => {
      setLanguageId(detectedLangId);
      setMinimapEnabled(!largeProfileRef.current.disableMinimap);
      setWordWrap(false);
      pendingCursorRef.current = initialCursor ?? null;
    }, [detectedLangId, fileKey]);

    useEffect(() => {
      if (initialCursor) {
        pendingCursorRef.current = initialCursor;
      }
    }, [initialCursor]);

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
      ed.focus();
      ed.trigger("pocket", "editor.action.gotoLine", null);
    }, []);

    const openCommandPaletteWidget = useCallback(() => {
      const ed = editorRef.current;
      if (!ed) return;
      ed.focus();
      ed.trigger("pocket", "editor.action.quickCommand", null);
    }, []);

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

    const cycleIndentation = useCallback(() => {
      const model = modelRef.current;
      const curIdx = INDENT_PRESETS.findIndex((p) => p.insertSpaces === insertSpaces && p.tabSize === tabSize);
      const next = INDENT_PRESETS[(curIdx + 1) % INDENT_PRESETS.length]!;
      setInsertSpaces(next.insertSpaces);
      setTabSize(next.tabSize);
      if (model && !model.isDisposed()) {
        model.updateOptions({ insertSpaces: next.insertSpaces, tabSize: next.tabSize });
      }
      editorRef.current?.focus();
    }, [insertSpaces, tabSize]);

    const toggleEol = useCallback(() => {
      const monaco = monacoRef.current;
      const model = modelRef.current;
      if (!monaco || !model || model.isDisposed()) return;
      const nextEol = eol === "LF" ? "CRLF" : "LF";
      model.pushEOL(
        nextEol === "CRLF"
          ? monaco.editor.EndOfLineSequence.CRLF
          : monaco.editor.EndOfLineSequence.LF,
      );
      setEol(nextEol);
      editorRef.current?.focus();
    }, [eol]);

    const handleLanguageChange = useCallback((nextLang: string) => {
      setLanguageId(nextLang);
      const monaco = monacoRef.current;
      const model = modelRef.current;
      if (monaco && model && !model.isDisposed()) {
        monaco.editor.setModelLanguage(model, nextLang);
      }
      editorRef.current?.focus();
    }, []);

    // Lazy-load Monaco and mount the editor + model with ResizeObserver+rAF layout and strict disposal.
    useEffect(() => {
      let cancelled = false;
      let rafId: number | null = null;
      let resizeObs: ResizeObserver | null = null;
      let editor: MonacoNs.editor.IStandaloneCodeEditor | null = null;
      let model: MonacoNs.editor.ITextModel | null = null;
      const disposables: Array<{ dispose(): void }> = [];

      setReady(false);
      setLoadError(null);

      void import("../lib/monacoLoader")
        .then(async (loader) => {
          const monaco = await loader.loadMonacoEngine();
          if (cancelled) return;
          const stageEl = stageRef.current;
          if (!stageEl) return;

          monacoRef.current = monaco;
          syncThemesRef.current = loader.syncPocketMonacoThemes;
          const activeTheme = loader.syncPocketMonacoThemes(monaco, colorSchemeRef.current);
          const typo = readPocketEditorTypography();
          const profile = largeProfileRef.current;

          model = monaco.editor.createModel(valueRef.current, detectedLangId);
          model.updateOptions({
            tabSize: MONACO_DEFAULT_TAB_SIZE,
            insertSpaces: true,
          });
          modelRef.current = model;
          const utf8Encoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
          approxBytesRef.current = utf8Encoder
            ? utf8Encoder.encode(valueRef.current).byteLength
            : valueRef.current.length;
          onDocStatsChangeRef.current?.({
            lineCount: model.getLineCount(),
            byteSize: approxBytesRef.current,
          });

          const effectiveWrap = wordWrapRef.current && !profile.disableWordWrap;
          const effectiveMinimap = minimapRef.current && !profile.disableMinimap;

          editor = monaco.editor.create(stageEl, {
            model,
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
            ariaLabel: `编辑 ${filePath}`,
            scrollbar: {
              verticalScrollbarSize: 10,
              horizontalScrollbarSize: 10,
              useShadows: false,
            },
          });
          editorRef.current = editor;

          // Sync detected indentation & EOL back to status bar.
          const resolvedOpts = model.getOptions();
          setInsertSpaces(resolvedOpts.insertSpaces);
          setTabSize(resolvedOpts.tabSize);
          setEol(model.getEOL() === "\r\n" ? "CRLF" : "LF");

          // Bind core commands directly inside Monaco so platform parity is 100% deterministic.
          editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
            onSaveRef.current();
          });
          editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.KeyZ, () => {
            toggleWordWrap();
          });
          editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyH, () => {
            editor?.trigger("pocket", "editor.action.startFindReplaceAction", null);
          });

          // Escape hierarchy: close Monaco overlay -> collapse multi-cursor / selection -> exit edit mode.
          disposables.push(
            editor.onKeyDown((ev) => {
              if (!editor || !model) return;
              const mod = ev.metaKey || ev.ctrlKey;

              // Non-blocking large-selection copy offload.
              if (mod && !ev.altKey && !ev.shiftKey && ev.keyCode === monaco.KeyCode.KeyC) {
                const sel = editor.getSelection();
                if (sel && !sel.isEmpty()) {
                  const selectedText = model.getValueInRange(sel);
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
                if (hasVisibleMonacoOverlay(hostRef.current)) {
                  return;
                }
                const sels = editor.getSelections() ?? [];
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

          disposables.push(
            model.onDidChangeContent((ev) => {
              if (suppressChangeRef.current || !model || model.isDisposed()) return;
              const nextVal = model.getValue();
              valueRef.current = nextVal;
              // O(1) incremental byte delta + O(1) model.getLineCount() — zero full-document scan on keystrokes.
              let byteDelta = 0;
              for (let i = 0; i < ev.changes.length; i += 1) {
                const ch = ev.changes[i]!;
                const addedBytes = utf8Encoder ? utf8Encoder.encode(ch.text).byteLength : ch.text.length;
                byteDelta += addedBytes - ch.rangeLength;
              }
              approxBytesRef.current = Math.max(0, approxBytesRef.current + byteDelta);
              onDocStatsChangeRef.current?.({
                lineCount: model.getLineCount(),
                byteSize: approxBytesRef.current,
              });
              onChangeRef.current(nextVal);
            }),
          );

          disposables.push(
            model.onDidChangeOptions(() => {
              if (!model || model.isDisposed()) return;
              const opts = model.getOptions();
              setInsertSpaces(opts.insertSpaces);
              setTabSize(opts.tabSize);
              setEol(model.getEOL() === "\r\n" ? "CRLF" : "LF");
            }),
          );

          const syncCursorAndSelection = () => {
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
          };

          disposables.push(editor.onDidChangeCursorSelection(syncCursorAndSelection));
          disposables.push(editor.onDidChangeCursorPosition(syncCursorAndSelection));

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

          requestCoalescedLayout();
          syncCursorAndSelection();

          const shouldFocusOnMount =
            activeRef.current &&
            (autoFocusRef.current === true || (autoFocusRef.current === "gentle" && canGentleFocusEditor()));
          const initialTarget = pendingCursorRef.current;
          if (initialTarget) {
            pendingCursorRef.current = null;
            applyCursorTarget(initialTarget, shouldFocusOnMount);
          } else if (shouldFocusOnMount) {
            editor.focus();
          }

          setReady(true);
        })
        .catch((err) => {
          if (cancelled) return;
          setLoadError(err instanceof Error ? err.message : String(err));
        });

      return () => {
        cancelled = true;
        if (rafId !== null && typeof window !== "undefined") {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
        resizeObs?.disconnect();
        resizeObs = null;
        onAllSelectedChangeRef.current?.(false);
        for (const d of disposables) {
          try {
            d.dispose();
          } catch {
            // ignore
          }
        }
        disposables.length = 0;
        if (editor) {
          try {
            editor.dispose();
          } catch {
            // ignore
          }
        }
        if (model) {
          try {
            model.dispose();
          } catch {
            // ignore
          }
        }
        if (editorRef.current === editor) editorRef.current = null;
        if (modelRef.current === model) modelRef.current = null;
      };
    }, [applyCursorTarget, detectedLangId, fileKey, filePath, toast, toggleWordWrap]);

    // Sync external value changes (e.g., reloading from conflict modal or discarding edits).
    useEffect(() => {
      const model = modelRef.current;
      if (!model || model.isDisposed()) return;
      if (model.getValue() === value) return;
      suppressChangeRef.current = true;
      try {
        model.setValue(value);
        setEol(model.getEOL() === "\r\n" ? "CRLF" : "LF");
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
        editor.updateOptions({
          fontSize: typo.fontSize,
          lineHeight: typo.lineHeight,
          fontFamily: typo.fontFamily,
        });
      };

      syncVisuals();

      if (typeof MutationObserver === "undefined" || typeof document === "undefined") return;
      const obs = new MutationObserver(() => {
        syncVisuals();
      });
      obs.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "data-preset", "style"],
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
      pendingCursorRef.current = null;
      applyCursorTarget(initialCursor);
    }, [applyCursorTarget, initialCursor, ready]);

    return (
      <div
        ref={hostRef}
        className="pocket-monaco-host"
        data-testid="pocket-monaco-editor"
        data-monaco-ready={ready ? "1" : "0"}
        data-monaco-theme={colorScheme === "dark" ? "pocket-dark" : "pocket-light"}
        data-monaco-lang={languageId}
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
              type="button"
              className="pocket-monaco-status-btn mono"
              data-testid="monaco-status-indent"
              title="点击切换缩进方式与宽度"
              onClick={cycleIndentation}
            >
              {formatIndentLabel(insertSpaces, tabSize)}
            </button>

            <button
              type="button"
              className="pocket-monaco-status-btn mono"
              data-testid="monaco-status-eol"
              title="点击切换行尾序列 (LF / CRLF)"
              onClick={toggleEol}
            >
              {eol}
            </button>

            <span className="pocket-monaco-status-tag mono" data-testid="monaco-status-encoding">
              UTF-8
            </span>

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
      </div>
    );
  },
);
