import type { ReactNode } from "react";
import { Sparkles } from "lucide-react";
import "../styles/onboarding-unified.css";

export interface EmptyStateChip {
  id: string;
  label: string;
  icon?: ReactNode;
  onClick: () => void;
}

export interface EmptyStateCardProps {
  /** 1 short headline. */
  title: string;
  description?: string;
  icon?: ReactNode;
  /** 1 primary pink CTA. */
  primaryLabel: string;
  onPrimaryAction: () => void;
  /** At most 2 secondary chips (enforced automatically). */
  secondaryChips?: readonly EmptyStateChip[];
  testId?: string;
}

/**
 * Action-first contextual empty state card:
 * 1 short headline + 1 primary pink CTA + max 2 secondary chips.
 */
export function EmptyStateCard({
  title,
  description,
  icon,
  primaryLabel,
  onPrimaryAction,
  secondaryChips = [],
  testId = "empty-state-card",
}: EmptyStateCardProps) {
  const chips = secondaryChips.slice(0, 2);

  return (
    <div className="esc-card" data-testid={testId}>
      <div className="esc-icon-badge" aria-hidden="true">
        {icon ?? <Sparkles size={20} />}
      </div>
      <h3 className="esc-title">{title}</h3>
      {description ? <p className="esc-desc">{description}</p> : null}
      <button
        type="button"
        className="esc-primary-btn"
        data-testid={`${testId}-primary`}
        onClick={onPrimaryAction}
      >
        {primaryLabel}
      </button>
      {chips.length > 0 ? (
        <div className="esc-chips" data-testid={`${testId}-chips`}>
          {chips.map((chip) => (
            <button
              key={chip.id}
              type="button"
              className="esc-chip"
              data-testid={`${testId}-chip-${chip.id}`}
              onClick={chip.onClick}
            >
              {chip.icon}
              <span>{chip.label}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
