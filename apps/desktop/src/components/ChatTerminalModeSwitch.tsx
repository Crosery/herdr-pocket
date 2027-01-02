import { MessageSquare, Terminal } from "lucide-react";
import { FluidSegThumb } from "./FluidSegThumb";
import "../styles/onboarding-unified.css";

export type ChatTerminalMode = "chat" | "term";

export interface ChatTerminalModeSwitchProps {
  mode: ChatTerminalMode;
  onChange: (next: ChatTerminalMode) => void;
  disabled?: boolean;
  shortcutLabel?: string;
  termAttention?: boolean;
  termTitle?: string;
  chatLabel?: string;
  termLabel?: string;
  testId?: string;
}

/**
 * Compact `对话 | 终端` neutral sliding-thumb segmented pill with GPU-composited
 * spring thumb glide, unmistakable active legibility, and shortcut tooltip.
 * Kept hook-free at the top level so direct-call unit tests stay compatible.
 */
export function ChatTerminalModeSwitch({
  mode,
  onChange,
  disabled = false,
  shortcutLabel = "⌘E",
  termAttention = false,
  termTitle,
  chatLabel = "对话",
  termLabel = "终端",
  testId = "chat-term-mode-switch",
}: ChatTerminalModeSwitchProps) {
  const tip = `切换对话 / 终端（${shortcutLabel}）`;

  return (
    <div
      className="ctms-pill v3-act-mode"
      role="tablist"
      aria-label="对话与终端模式切换"
      title={tip}
      data-testid={testId}
      data-mode={mode}
    >
      <FluidSegThumb
        activeKey={mode}
        activeSelector=".ctms-btn.is-active"
        insetPx={1}
        className="ctms-thumb"
        testId={`${testId}-thumb`}
      />
      <button
        type="button"
        role="tab"
        aria-selected={mode === "chat"}
        aria-pressed={mode === "chat"}
        aria-label={mode === "chat" ? "对话模式" : "切换到对话视图"}
        disabled={disabled}
        className={`ctms-btn${mode === "chat" ? " is-active" : ""}`}
        title={mode === "chat" ? `当前：对话模式（${shortcutLabel} 切换终端）` : `切换到对话模式（${shortcutLabel}）`}
        data-testid={`${testId}-chat`}
        onClick={() => {
          if (mode !== "chat") onChange("chat");
        }}
      >
        <MessageSquare size={12} aria-hidden="true" />
        <span>{chatLabel}</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={mode === "term"}
        aria-pressed={mode === "term"}
        aria-label={mode === "term" ? "终端模式" : "切换到终端视图"}
        disabled={disabled}
        className={`ctms-btn${mode === "term" ? " is-active" : ""}`}
        title={
          termTitle ??
          (mode === "term" ? `当前：终端模式（${shortcutLabel} 切换对话）` : `切换到终端模式（${shortcutLabel}）`)
        }
        data-testid={`${testId}-term`}
        onClick={() => {
          if (mode !== "term") onChange("term");
        }}
      >
        <Terminal size={12} aria-hidden="true" />
        <span>{termLabel}</span>
        {termAttention && mode !== "term" ? <span className="term-attn-dot" aria-hidden /> : null}
      </button>
    </div>
  );
}
