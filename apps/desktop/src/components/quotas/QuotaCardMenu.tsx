import { useEffect, useRef, useState } from "react";
import { MoreHorizontal } from "lucide-react";

export interface QuotaCardMenuItem {
  key: string;
  label: string;
  icon: React.ReactNode;
  disabled?: boolean;
  danger?: boolean;
  testId?: string;
  hostId?: string;
  onSelect: () => void;
}

export interface QuotaCardMenuProps {
  label: string;
  items: readonly QuotaCardMenuItem[];
  testId?: string;
}

/**
 * Compact accessible overflow popover menu (`⋯`) for quota provider cards.
 * Keeps card headers uncluttered while providing 1-click access to registration & recovery actions.
 */
export function QuotaCardMenu({ label, items, testId }: QuotaCardMenuProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (items.length === 0) return null;

  return (
    <div ref={wrapRef} className="sf-quota-card-menu-wrap">
      <button
        type="button"
        className="pk-icon-btn sm sf-quota-card-more-btn"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        title="更多操作"
        data-testid={testId}
        onClick={() => setOpen((v) => !v)}
      >
        <MoreHorizontal size={14} aria-hidden="true" />
      </button>
      {open ? (
        <div className="sf-quota-card-menu-pop qqs-more-menu" role="menu" aria-label={label}>
          {items.map((item) => (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              className={`qqs-more-item sf-quota-card-menu-item${item.danger ? " is-danger" : ""}`}
              data-testid={item.testId}
              data-host-id={item.hostId}
              disabled={item.disabled}
              onClick={() => {
                setOpen(false);
                item.onSelect();
              }}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
