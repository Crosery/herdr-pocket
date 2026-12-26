import { PocketCheckbox } from "../components/PocketUI";

export const GUARDED_IDLE_CLOSE_REMEMBER_LABEL = "以后关闭空闲或已完成会话时直接结束，不再询问";

export interface TabCloseGuardedRowProps {
  checked: boolean;
  onCheckedChange: (next: boolean) => void;
  disabled?: boolean;
}

/**
 * Capability-gated preference row rendered inside `TabCloseConfirmModal` ONLY when:
 * - Single live non-bare-shell Agent target with status strictly `idle` or `done`
 * - Zero working subagents and zero unsaved dirty files
 * - Target host explicitly advertises `capabilities.guardedIdleClose === true`
 */
export function TabCloseGuardedRow({
  checked,
  onCheckedChange,
  disabled = false,
}: TabCloseGuardedRowProps) {
  return (
    <div
      data-testid="tab-close-guarded-idle-row"
      onClick={() => {
        if (!disabled) onCheckedChange(!checked);
      }}
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: 8,
        padding: "8px 10px",
        marginBottom: 12,
        borderRadius: 10,
        border: "1px solid var(--divider)",
        background: "var(--surface-2)",
        cursor: disabled ? "default" : "pointer",
        minWidth: 0,
      }}
    >
      <div style={{ paddingTop: 1, flexShrink: 0 }}>
        <PocketCheckbox
          checked={checked}
          onCheckedChange={onCheckedChange}
          disabled={disabled}
          ariaLabel={GUARDED_IDLE_CLOSE_REMEMBER_LABEL}
        />
      </div>
      <span
        style={{
          fontSize: 12,
          lineHeight: 1.45,
          color: "var(--muted)",
          minWidth: 0,
          overflowWrap: "anywhere",
          userSelect: "none",
        }}
      >
        {GUARDED_IDLE_CLOSE_REMEMBER_LABEL}
      </span>
    </div>
  );
}
