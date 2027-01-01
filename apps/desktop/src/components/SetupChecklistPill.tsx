import { useState } from "react";
import { CheckCircle2, ChevronDown, ChevronUp, Circle, Compass, X } from "lucide-react";
import {
  buildOnboardingChecklistItems,
  getOnboardingProgress,
  onboardingStateStore,
  setOnboardingChecklistDismissed,
  type OnboardingStepId,
} from "../lib/onboardingState";
import { PocketButton } from "./PocketUI";
import "../styles/onboarding-unified.css";

export interface SetupChecklistPillProps {
  defaultOpen?: boolean;
  onSelectStep?: (step: OnboardingStepId) => void;
  onReplayGuide?: () => void;
}

/**
 * Compact, non-blocking collapsible setup checklist pill.
 * Auto-checks real completed actions, supports 1-click dismiss, and can be
 * restored cleanly from Settings/About via `SetupChecklistRestoreButton`.
 */
export function SetupChecklistPill({
  defaultOpen = false,
  onSelectStep,
  onReplayGuide,
}: SetupChecklistPillProps) {
  const state = onboardingStateStore.use((s) => s);
  const [open, setOpen] = useState(defaultOpen);

  if (state.dismissedChecklist) return null;

  const items = buildOnboardingChecklistItems(state);
  const progress = getOnboardingProgress(state);

  return (
    <div className="scp-root" data-testid="setup-checklist-pill">
      {open ? (
        <div className="scp-card" role="region" aria-label="快速上手清单" data-testid="setup-checklist-card">
          <div className="scp-card-head">
            <span className="scp-card-title">快速上手清单</span>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <span className="scp-pill-count">
                {progress.completed}/{progress.total}
              </span>
              <button
                type="button"
                className="uof-later-link"
                aria-label="收起清单"
                data-testid="setup-checklist-collapse-btn"
                onClick={() => setOpen(false)}
                style={{ padding: 4 }}
              >
                <ChevronDown size={14} />
              </button>
              <button
                type="button"
                className="uof-later-link"
                aria-label="隐藏清单"
                title="隐藏后可在设置/关于中恢复"
                data-testid="setup-checklist-dismiss-btn"
                onClick={() => setOnboardingChecklistDismissed(true)}
                style={{ padding: 4 }}
              >
                <X size={14} />
              </button>
            </div>
          </div>

          <div
            className="scp-progress-track"
            role="progressbar"
            aria-valuenow={progress.percent}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div className="scp-progress-fill" style={{ width: `${progress.percent}%` }} />
          </div>

          <div className="scp-list">
            {items.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`scp-item-btn${item.completed ? " is-done" : ""}`}
                data-testid={`setup-checklist-item-${item.id}`}
                onClick={() => onSelectStep?.(item.id)}
              >
                <span className="scp-item-icon" aria-hidden="true">
                  {item.completed ? <CheckCircle2 size={15} /> : <Circle size={15} />}
                </span>
                <span className="min-w-0">
                  <span className="scp-item-title">
                    {item.title}
                  </span>
                  <div className="scp-item-desc">{item.description}</div>
                </span>
              </button>
            ))}
          </div>

          <div className="scp-card-foot">
            <button
              type="button"
              className="uof-later-link"
              data-testid="setup-checklist-hide-btn"
              onClick={() => setOnboardingChecklistDismissed(true)}
            >
              不再显示
            </button>
            {onReplayGuide ? (
              <PocketButton
                variant="soft"
                size="sm"
                data-testid="setup-checklist-replay-btn"
                onClick={onReplayGuide}
              >
                <Compass size={13} />
                <span>重新看引导</span>
              </PocketButton>
            ) : null}
          </div>
        </div>
      ) : null}

      <button
        type="button"
        className="scp-trigger"
        aria-expanded={open}
        data-testid="setup-checklist-trigger"
        onClick={() => setOpen((v) => !v)}
      >
        <Compass size={14} aria-hidden="true" />
        <span>上手清单</span>
        <span className="scp-pill-count">
          {progress.completed}/{progress.total}
        </span>
        {open ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
      </button>
    </div>
  );
}

/** 1-click restore trigger for Settings / About when user previously dismissed the checklist. */
export function SetupChecklistRestoreButton({
  onRestored,
}: {
  onRestored?: () => void;
}) {
  const dismissed = onboardingStateStore.use((s) => s.dismissedChecklist);
  return (
    <PocketButton
      variant={dismissed ? "soft" : "ghost"}
      size="sm"
      data-testid="setup-checklist-restore-btn"
      onClick={() => {
        setOnboardingChecklistDismissed(false);
        onRestored?.();
      }}
    >
      <Compass size={13} />
      <span>{dismissed ? "恢复上手清单" : "显示上手清单"}</span>
    </PocketButton>
  );
}
