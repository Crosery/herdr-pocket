/**
 * Sandboxed inline micro-widget frame for desktop & H5 chat deliverables.
 *
 * Security invariants:
 * - Renders strictly in `<iframe sandbox="allow-scripts">` (NEVER `allow-same-origin`).
 * - Injects host Light/Dark CSS variables and updates them live on theme change via postMessage.
 * - Clamps `ResizeObserver` height reports within `[minWidgetHeightPx, maxWidgetHeightPx]`.
 * - Verifies `event.source === iframe.contentWindow`, `event.origin === "null"`, widgetId,
 *   and per-mount nonce before accepting resize or `pocketSendPrompt` messages.
 * - Runs authoritative `sanitizeWidgetPromptPayload` on host side before forwarding prompts.
 * - Places Action/Share Bar strictly beneath the Header so native overlays never cover buttons.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Code2, Copy, Eye, LayoutGrid, Maximize2, Minimize2, RotateCcw, ShieldCheck } from "lucide-react";
import {
  CHAT_DELIVERABLE_BRIDGE_NAMESPACE,
  CHAT_DELIVERABLE_LIMITS,
  CHAT_DELIVERABLE_WIDGET_SANDBOX,
  CHAT_WIDGET_THEME_DARK,
  CHAT_WIDGET_THEME_LIGHT,
  buildSandboxedWidgetSrcdoc,
  buildWidgetThemeCssVars,
  clampWidgetHeightPx,
  parseWidgetBridgeMessage,
  sanitizeWidgetPromptPayload,
  type ChatDeliverableCardItem,
  type WidgetThemePalette,
} from "@herdr-pocket/protocol";
import { copyToClipboard } from "../lib/bridge";
import "../styles/chat-deliverables.css";

export interface HostWidgetThemeSnapshot {
  readonly mode: "light" | "dark";
  readonly palette: Partial<WidgetThemePalette>;
  readonly cssVars: Record<string, string>;
}

/** Reads the live Atmamis Light/Dark mode and computed CSS custom properties from `:root`. */
export function readHostWidgetThemeSnapshot(): HostWidgetThemeSnapshot {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return {
      mode: "light",
      palette: CHAT_WIDGET_THEME_LIGHT,
      cssVars: buildWidgetThemeCssVars("light"),
    };
  }
  const root = document.documentElement;
  const attrMode = root.getAttribute("data-theme");
  const mode: "light" | "dark" = attrMode === "dark" ? "dark" : "light";
  const base = mode === "dark" ? CHAT_WIDGET_THEME_DARK : CHAT_WIDGET_THEME_LIGHT;
  const style = typeof window.getComputedStyle === "function" ? window.getComputedStyle(root) : null;
  const readVar = (cssVar: string, fallback: string): string => {
    const v = style?.getPropertyValue(cssVar)?.trim();
    return v || fallback;
  };
  const palette: WidgetThemePalette = {
    page: readVar("--page", base.page),
    surface: readVar("--surface", base.surface),
    surface2: readVar("--surface-2", base.surface2),
    surface3: readVar("--surface-3", base.surface3),
    divider: readVar("--divider", base.divider),
    lineSoft: readVar("--line-soft", base.lineSoft),
    linePink: readVar("--line-pink", base.linePink),
    ink: readVar("--ink", base.ink),
    muted: readVar("--muted", base.muted),
    faint: readVar("--faint", base.faint),
    primary: readVar("--primary", base.primary),
    primaryHover: readVar("--primary-hover", base.primaryHover),
    onPrimary: readVar("--on-primary", base.onPrimary),
    accentText: readVar("--accent-text", base.accentText),
    accentSoft: readVar("--accent-soft", base.accentSoft),
    mintText: readVar("--mint-text", base.mintText),
    mintSoft: readVar("--mint-soft", base.mintSoft),
    warnText: readVar("--warn-text", base.warnText),
    warnSoft: readVar("--warn-soft", base.warnSoft),
    blushText: readVar("--blush-text", base.blushText),
    blushSoft: readVar("--blush-soft", base.blushSoft),
    fontBody: readVar("--font-body", base.fontBody),
    fontMono: readVar("--font-mono", base.fontMono),
  };
  return {
    mode,
    palette,
    cssVars: buildWidgetThemeCssVars(mode, palette),
  };
}

function createWidgetBridgeNonce(): string {
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

export interface WidgetPromptDispatchMeta {
  readonly deliverableId: string;
  readonly redactedFields: readonly string[];
}

export interface ChatMicroWidgetFrameProps {
  readonly item: ChatDeliverableCardItem;
  readonly onSendPrompt?: (promptText: string, meta: WidgetPromptDispatchMeta) => void;
}

export const ChatMicroWidgetFrame = memo(function ChatMicroWidgetFrame({
  item,
  onSendPrompt,
}: ChatMicroWidgetFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const onSendPromptRef = useRef(onSendPrompt);
  onSendPromptRef.current = onSendPrompt;

  const initialHeight = clampWidgetHeightPx(item.heightHintPx, CHAT_DELIVERABLE_LIMITS.defaultWidgetHeightPx);
  const [measuredHeight, setMeasuredHeight] = useState<number>(initialHeight);
  const [expanded, setExpanded] = useState(false);
  const [viewMode, setViewMode] = useState<"preview" | "source">("preview");
  const [copied, setCopied] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [iframeReady, setIframeReady] = useState(false);
  const [bridgeStatus, setBridgeStatus] = useState<string | null>(null);

  const widgetId = useMemo(() => `w-${item.id}`, [item.id]);
  const bridgeNonce = useMemo(() => createWidgetBridgeNonce(), [item.id, reloadNonce]);
  const [initialTheme] = useState<HostWidgetThemeSnapshot>(() => readHostWidgetThemeSnapshot());
  const [appliedTheme, setAppliedTheme] = useState<"light" | "dark">(initialTheme.mode);

  const srcdoc = useMemo(
    () =>
      buildSandboxedWidgetSrcdoc({
        widgetId,
        nonce: bridgeNonce,
        html: item.html,
        mode: initialTheme.mode,
        palette: initialTheme.palette,
        allowPromptBridge: item.allowPromptBridge,
      }),
    [bridgeNonce, initialTheme.mode, initialTheme.palette, item.allowPromptBridge, item.html, widgetId],
  );

  const pushThemeToIframe = useCallback(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    const snap = readHostWidgetThemeSnapshot();
    try {
      win.postMessage(
        {
          namespace: CHAT_DELIVERABLE_BRIDGE_NAMESPACE,
          widgetId,
          nonce: bridgeNonce,
          type: "theme_update",
          mode: snap.mode,
          cssVars: snap.cssVars,
        },
        "*",
      );
    } catch {
      /* Sandboxed iframe may not be attached yet; `onLoad` re-syncs cleanly. */
    }
  }, [bridgeNonce, widgetId]);

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const obs = new MutationObserver(() => {
      pushThemeToIframe();
    });
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "style", "class"],
    });
    return () => obs.disconnect();
  }, [pushThemeToIframe]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onMessage = (ev: MessageEvent) => {
      const iframeWin = iframeRef.current?.contentWindow;
      if (!iframeWin || ev.source !== iframeWin) return;
      // Sandboxed srcdoc iframes without `allow-same-origin` strictly emit opaque origin `"null"`.
      if (ev.origin !== "null") return;
      const parsed = parseWidgetBridgeMessage(ev.data, widgetId, bridgeNonce);
      if (!parsed) return;
      if (parsed.type === "resize") {
        setMeasuredHeight(parsed.height);
        return;
      }
      if (parsed.type === "theme_applied") {
        setAppliedTheme(parsed.mode);
        return;
      }
      if (parsed.type === "send_prompt") {
        if (!item.allowPromptBridge) return;
        const dispatch = onSendPromptRef.current;
        if (!dispatch) return;
        const sanitized = sanitizeWidgetPromptPayload(parsed.prompt, parsed.fields);
        if (!sanitized.ok) return;
        dispatch(sanitized.text, {
          deliverableId: item.id,
          redactedFields: sanitized.redactedFields,
        });
        setBridgeStatus(
          sanitized.redactedFields.length > 0
            ? `已安全发送（自动脱敏 ${sanitized.redactedFields.length} 项敏感字段）`
            : "已发送到当前对话",
        );
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [bridgeNonce, item.allowPromptBridge, item.id, widgetId]);

  useEffect(() => {
    if (!bridgeStatus) return;
    const timer = window.setTimeout(() => setBridgeStatus(null), 3600);
    return () => window.clearTimeout(timer);
  }, [bridgeStatus]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const handleCopyCode = useCallback(() => {
    void copyToClipboard(item.html);
    setCopied(true);
  }, [item.html]);

  const handleReset = useCallback(() => {
    setMeasuredHeight(initialHeight);
    setExpanded(false);
    setViewMode("preview");
    setIframeReady(false);
    setReloadNonce((n) => n + 1);
  }, [initialHeight]);

  const displayHeight = expanded
    ? Math.max(measuredHeight, Math.min(CHAT_DELIVERABLE_LIMITS.maxWidgetHeightPx, 520))
    : clampWidgetHeightPx(measuredHeight, initialHeight);

  return (
    <section
      className="chat-deliv-card"
      data-testid="chat-deliverable-card"
      data-deliverable-kind="card"
      data-deliverable-id={item.id}
      aria-label={`交互微组件：${item.title}`}
    >
      <header className="chat-deliv-head" data-testid="chat-deliverable-header">
        <div className="chat-deliv-head-main">
          <span className="chat-deliv-icon-badge" aria-hidden="true">
            <LayoutGrid size={15} />
          </span>
          <div className="chat-deliv-title-wrap">
            <div className="chat-deliv-title truncate" title={item.title}>
              {item.title}
            </div>
            {item.summary ? <div className="chat-deliv-meta truncate">{item.summary}</div> : null}
          </div>
        </div>
        <span className="chat-deliv-badge" data-testid="chat-widget-sandbox-badge">
          <ShieldCheck size={12} aria-hidden="true" />
          <span>沙箱交互</span>
        </span>
      </header>

      <div className="chat-deliv-actionbar" data-testid="chat-deliverable-actionbar">
        <div className="chat-deliv-actions">
          <button
            type="button"
            className="chat-deliv-btn"
            data-testid="chat-widget-toggle-source-btn"
            onClick={() => setViewMode((m) => (m === "preview" ? "source" : "preview"))}
          >
            {viewMode === "preview" ? <Code2 size={13} aria-hidden="true" /> : <Eye size={13} aria-hidden="true" />}
            <span>{viewMode === "preview" ? "查看源码" : "返回预览"}</span>
          </button>
          <button
            type="button"
            className="chat-deliv-btn"
            data-testid="chat-widget-toggle-expand-btn"
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? <Minimize2 size={13} aria-hidden="true" /> : <Maximize2 size={13} aria-hidden="true" />}
            <span>{expanded ? "收起高度" : "展开高度"}</span>
          </button>
          <button
            type="button"
            className="chat-deliv-btn"
            data-testid="chat-widget-copy-btn"
            onClick={handleCopyCode}
          >
            {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
            <span>{copied ? "已复制" : "复制代码"}</span>
          </button>
          <button
            type="button"
            className="chat-deliv-btn"
            data-testid="chat-widget-reset-btn"
            onClick={handleReset}
          >
            <RotateCcw size={13} aria-hidden="true" />
            <span>重置</span>
          </button>
        </div>
        {bridgeStatus ? (
          <span className="chat-deliv-status-note" role="status" data-testid="chat-widget-bridge-status">
            {bridgeStatus}
          </span>
        ) : null}
      </div>

      <div className="chat-deliv-widget-stage">
        {viewMode === "preview" ? (
          <iframe
            key={reloadNonce}
            ref={iframeRef}
            className="chat-deliv-widget-iframe"
            data-testid="chat-widget-iframe"
            data-widget-ready={iframeReady ? "1" : "0"}
            data-widget-theme={appliedTheme}
            title={item.title}
            sandbox={CHAT_DELIVERABLE_WIDGET_SANDBOX}
            referrerPolicy="no-referrer"
            srcDoc={srcdoc}
            style={{ height: `${displayHeight}px` }}
            onLoad={() => {
              setIframeReady(true);
              pushThemeToIframe();
            }}
          />
        ) : (
          <pre className="chat-deliv-source-pre" data-testid="chat-widget-source-code">
            {item.html}
          </pre>
        )}
      </div>
    </section>
  );
});
