import { memo, type MouseEvent } from "react";
import { Check, Compass, CornerDownLeft, ListChecks, Wrench, X } from "lucide-react";
import type { QuickReplyCategory, QuickReplyChip } from "../lib/turnQuickReplies";

function ChipIcon({ category }: { category: QuickReplyCategory }) {
  switch (category) {
    case "confirm":
      return <Check size={12} aria-hidden="true" />;
    case "fix":
      return <Wrench size={12} aria-hidden="true" />;
    case "verify":
      return <ListChecks size={12} aria-hidden="true" />;
    case "plan":
      return <Compass size={12} aria-hidden="true" />;
    case "option":
    default:
      return <CornerDownLeft size={12} aria-hidden="true" />;
  }
}

export interface QuickReplyChipsBarProps {
  chips: readonly QuickReplyChip[];
  onSelect: (chip: QuickReplyChip, opts: { forceFill: boolean }) => void;
  onDismiss?: () => void;
}

/**
 * Compact 0–3 chip contextual quick-reply bar rendered above the composer once a
 * turn settles. Clicking submits or fills according to chip mode (Shift+Click
 * always fills the composer so the user can edit before sending).
 */
export const QuickReplyChipsBar = memo(function QuickReplyChipsBar({
  chips,
  onSelect,
  onDismiss,
}: QuickReplyChipsBarProps) {
  if (chips.length === 0) return null;

  const handleClick = (chip: QuickReplyChip, ev: MouseEvent<HTMLButtonElement>) => {
    onSelect(chip, { forceFill: ev.shiftKey });
  };

  return (
    <div
      className="quick-reply-bar"
      role="group"
      aria-label="快捷回复建议"
      data-testid="quick-reply-chips-bar"
    >
      {chips.map((chip) => (
        <button
          key={chip.id}
          type="button"
          className="quick-reply-chip"
          data-testid={`quick-reply-chip-${chip.id}`}
          data-mode={chip.mode}
          title={chip.mode === "send" ? `${chip.prompt}（按住 Shift 点击仅填入输入框）` : chip.prompt}
          onClick={(ev) => handleClick(chip, ev)}
        >
          <ChipIcon category={chip.category} />
          <span className="truncate">{chip.label}</span>
        </button>
      ))}
      {onDismiss ? (
        <button
          type="button"
          className="quick-reply-dismiss"
          aria-label="关闭本轮快捷回复"
          title="暂时收起快捷回复"
          data-testid="quick-reply-dismiss-btn"
          onClick={onDismiss}
        >
          <X size={12} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
});
