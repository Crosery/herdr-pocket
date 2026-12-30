import { memo, useMemo, type ReactNode } from "react";
import {
  AppWindow,
  ArrowUpDown,
  BookOpen,
  Bot,
  Brain,
  CalendarCheck,
  Camera,
  FileEdit,
  FileText,
  Globe,
  Info,
  Keyboard,
  MessageCircle,
  MousePointerClick,
  ScanEye,
  Search,
  SquareX,
  Terminal,
  Timer,
  Wifi,
  Wrench,
} from "lucide-react";
import { extractInlineEditDiff, prettyMaybeJson, toolInputFilePath, type ToolStep, type TurnEntry } from "../lib/chatFold";
import type { TraceActionIconKind } from "../lib/compactTraceMode";
import { looksLikeClickableFilePath } from "../lib/openFileTarget";
import { normalizeReasoningText } from "../lib/smoothStream";

const TRACE_IO_PREVIEW_LIMIT = 3600;
/** Cap raw JSON payload string length before pretty-printing on click to prevent 80-100ms main-thread jank. */
const TRACE_RAW_JSON_FORMAT_MAX_CHARS = TRACE_IO_PREVIEW_LIMIT * 2;

/**
 * Single-layer trace label: renders concrete solid foreground glyphs ONCE (never
 * duplicated via `::before { content: attr(data-text) }`, never shifted by opposing
 * transforms, never `background-clip: text`, and never painting an underline bar
 * across streaming thinking pills). Preserves the zero-height aria-hidden shimmer
 * container for pause/reduced-motion guardrails without remounting per token.
 */
export const TraceShimmerText = memo(function TraceShimmerText({
  active,
  className = "",
  title,
  children,
}: {
  active: boolean;
  className?: string;
  title?: string;
  children: string;
}) {
  if (!active || !children) {
    return (
      <span className={className || undefined} title={title}>
        {children}
      </span>
    );
  }
  return (
    <span
      className={`ctv-shimmer-root is-shimmer${className ? ` ${className}` : ""}`}
      title={title}
      data-shimmer="true"
    >
      <span className="ctv-shimmer-base">{children}</span>
      <span className="ctv-shimmer-decor" aria-hidden="true">
        <span className="ctv-shimmer-sweep" aria-hidden="true">
          <span className="ctv-shimmer-hi" aria-hidden="true" />
        </span>
      </span>
    </span>
  );
});

export function TraceActionIcon({ kind, size = 13 }: { kind: TraceActionIconKind; size?: number }) {
  switch (kind) {
    case "shell":
      return <Terminal size={size} />;
    case "thinking":
      return <Brain size={size} />;
    case "read":
      return <FileText size={size} />;
    case "edit":
      return <FileEdit size={size} />;
    case "search":
      return <Search size={size} />;
    case "cancel":
      return <SquareX size={size} />;
    case "web":
      return <Globe size={size} />;
    case "screenshot":
      return <Camera size={size} />;
    case "click":
      return <MousePointerClick size={size} />;
    case "wait":
      return <Timer size={size} />;
    case "input":
      return <Keyboard size={size} />;
    case "scroll":
      return <ArrowUpDown size={size} />;
    case "inspect":
      return <ScanEye size={size} />;
    case "tabs":
      return <AppWindow size={size} />;
    case "network":
      return <Wifi size={size} />;
    case "memory":
      return <BookOpen size={size} />;
    case "schedule":
      return <CalendarCheck size={size} />;
    case "social":
      return <MessageCircle size={size} />;
    case "subagent":
      return <Bot size={size} />;
    case "note":
      return <Info size={size} />;
    default:
      return <Wrench size={size} />;
  }
}

function truncateTraceIo(raw: string): string {
  if (raw.length <= TRACE_IO_PREVIEW_LIMIT) return raw;
  return `${raw.slice(0, TRACE_IO_PREVIEW_LIMIT)}\n…（已省略其余 ${raw.length - TRACE_IO_PREVIEW_LIMIT} 字符）`;
}

function formatTraceIoFast(raw: unknown): string {
  if (raw === undefined || raw === null || raw === "") return "";
  if (typeof raw === "string" && raw.length > TRACE_RAW_JSON_FORMAT_MAX_CHARS) {
    return truncateTraceIo(raw);
  }
  return truncateTraceIo(prettyMaybeJson(raw));
}

function InlineToolDetail({
  step,
  onOpenFile,
}: {
  step: ToolStep;
  onOpenFile?: (target: string) => void;
}) {
  const filePath = useMemo(() => {
    const p = toolInputFilePath(step.input);
    if (!p) return null;
    if (looksLikeClickableFilePath(p) || /^(?:\/|~\/|[A-Za-z]:[\\/])/.test(p)) return p;
    return null;
  }, [step.input]);
  const diffLines = useMemo(() => extractInlineEditDiff(step), [step]);
  const formattedInput = useMemo(() => formatTraceIoFast(step.input), [step.input]);
  const formattedOutput = useMemo(() => (step.result ? formatTraceIoFast(step.result.output) : ""), [step.result]);
  // Avoid repeating identical strings across IN and OUT when host/relay detail mirrors output
  const showInput = Boolean(formattedInput && formattedInput !== formattedOutput);
  const showOutput = Boolean(formattedOutput);

  return (
    <div className="ctv-ds-detail is-tool" data-testid="compact-trace-expanded-detail">
      {filePath && onOpenFile ? (
        <div className="ctv-ds-detail-head">
          <button
            type="button"
            className="ctv-ds-open-file-btn"
            onClick={() => onOpenFile(filePath)}
          >
            打开文件 · {filePath.split(/[\\/]/).pop() || filePath}
          </button>
        </div>
      ) : null}
      {diffLines.length > 0 ? (
        <div className="chat-edit-diff mono">
          {diffLines.slice(0, 60).map((dl, idx) => (
            <div key={idx} className={`chat-edit-diff-line ${dl.kind}`}>
              <span>{dl.kind === "del" ? "-" : "+"}</span>
              <span>{dl.text}</span>
            </div>
          ))}
        </div>
      ) : null}
      {showInput || showOutput || step.running ? (
        <div className="ctv-ds-io-card">
          {showInput ? (
            <div className="ctv-ds-io-section">
              <span className="ctv-ds-io-label">IN</span>
              <pre className="ctv-ds-io-text">{formattedInput}</pre>
            </div>
          ) : null}
          {showInput && (showOutput || step.running) ? <div className="ctv-ds-io-divider" /> : null}
          {showOutput ? (
            <div className="ctv-ds-io-section">
              <span className="ctv-ds-io-label">OUT</span>
              <pre className={`ctv-ds-io-text${step.isError ? " is-error" : ""}`}>
                {formattedOutput}
              </pre>
            </div>
          ) : step.running ? (
            <div className="ctv-ds-io-section">
              <span className="ctv-ds-io-label">OUT</span>
              <span className="ctv-ds-io-text is-running">正在执行…</span>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function InlineEntryDetail({
  entry,
  onOpenFile,
  renderThinkingBody,
}: {
  entry: TurnEntry;
  onOpenFile?: (target: string) => void;
  renderThinkingBody?: (text: string, streaming: boolean) => ReactNode;
}) {
  if (entry.kind === "thinking") {
    const normalizedText = normalizeReasoningText(entry.text);
    return (
      <div className="ctv-ds-detail is-thinking" data-testid="compact-trace-expanded-detail">
        {renderThinkingBody ? (
          renderThinkingBody(entry.text, Boolean(entry.streaming))
        ) : (
          <div className="ctv-ds-thinking-body">{normalizedText}</div>
        )}
      </div>
    );
  }
  if (entry.kind === "note") {
    return (
      <div className="ctv-ds-detail" data-testid="compact-trace-expanded-detail">
        <div style={{ whiteSpace: "pre-wrap" }}>{entry.text || entry.summary}</div>
      </div>
    );
  }
  return <InlineToolDetail step={entry.step} onOpenFile={onOpenFile} />;
}
