import type { SelectOption } from "../lib/selectOption";
import * as React from "react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ComponentPropsWithRef,
  type CSSProperties,
  type ErrorInfo,
  type InputHTMLAttributes,
  type ReactNode,
  type TextareaHTMLAttributes,
} from "react";
const Component = (React.Component ?? class { props: unknown; state: unknown; constructor(p: unknown) { this.props = p; } }) as typeof React.Component;
const createContext = (React.createContext ?? ((v: unknown) => ({ Provider: ({ children }: { children?: ReactNode }) => children, _default: v }))) as typeof React.createContext;
const useContext = (React.useContext ?? ((ctx: { _default?: unknown }) => ctx?._default)) as typeof React.useContext;
const useLayoutEffect = React.useLayoutEffect ?? useEffect;
const useId = typeof React.useId === "function" ? React.useId : () => "pocket-ui";
import * as Dialog from "@radix-ui/react-dialog";
import * as Select from "@radix-ui/react-select";
import * as Tooltip from "@radix-ui/react-tooltip";
import * as LucideIcons from "lucide-react";
const { Check, ChevronDown, X } = LucideIcons;
const AlertCircle = LucideIcons.AlertCircle ?? X;
const CheckCircle2 = LucideIcons.CheckCircle2 ?? Check;
const PhoneOff = LucideIcons.PhoneOff ?? X;
import { XiaoyangOrb, type MascotMood } from "./MascotAndVendor";
import { recordControlChange } from "../lib/actionTelemetry";
import * as assistantMod from "../lib/assistant";
const acquireAssistantWatchPause = assistantMod.acquireAssistantWatchPause ?? (() => () => {});
import { logger } from "../lib/log";
import { getCurrentPageContext, popL3Surface, pushL3Surface } from "../lib/pageTelemetry";
import * as storeMod from "../lib/store";
import { makeFallbackStore } from "../shell/dirtyFilePanes";
const createStore = typeof storeMod.createStore === "function" ? storeMod.createStore : makeFallbackStore;
import * as overlayStoreMod from "../lib/overlayStore";
import type { ModalStackState } from "../lib/overlayStore";
const { dismissTransientToasts, modalStackStore, overlayStore, registerOpenModal, subscribeTransientToastDismiss, unregisterOpenModal } = overlayStoreMod;
const dismissScopedToasts = overlayStoreMod.dismissScopedToasts ?? (() => {});
const subscribeScopedToastDismiss = overlayStoreMod.subscribeScopedToastDismiss ?? (() => () => {});

/** How many dialogs are open: native layers drawn over the page (the embedded browser) hide meanwhile. */
export { dismissScopedToasts, dismissTransientToasts, modalStackStore, overlayStore, registerOpenModal, unregisterOpenModal, type ModalStackState };

/**
 * Overlay depth inherited by children inside an active `<PocketModal>` (0 outside any modal,
 * 1 inside a top-level modal such as `PortalViewerModal`, 2+ for nested modals). Allows native
 * child WebViews mounted inside a modal to remain visible while that modal is topmost and hide
 * immediately whenever a higher-layer modal, confirm dialog, or dropdown opens above it.
 */
export const ModalOverlayDepthContext = createContext<number>(0);

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

/**
 * Global exclusive single-modal stack helpers (`modalStackStore`, `registerOpenModal`,
 * `unregisterOpenModal`) live in `../lib/overlayStore` and are re-exported above.
 */

export function isTopModalId(stack: readonly string[], id: string): boolean {
  return stack.length > 0 && stack[stack.length - 1] === id;
}

export function isModalSuspended(
  id: string,
  stack: readonly string[] = modalStackStore.get().stack,
): boolean {
  return stack.length > 1 && stack.includes(id) && stack[stack.length - 1] !== id;
}

export function useIsTopModal(id: string): boolean {
  return modalStackStore.use((s) => s.stack.length === 0 || isTopModalId(s.stack, id));
}

/** Coordinates `.toast-viewport` with the top-center quota banner without CSS `:has()`. */
export const topBannerVisibilityStore = createStore<{ active: boolean; assistantMode: boolean }>({
  active: false,
  assistantMode: false,
});

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastOptions {
  tone?: "info" | "error" | "hangup" | "warning";
  duration?: number;
  action?: ToastAction;
  scopeKey?: string;
}

interface ToastEntry {
  id: number;
  message: string;
  tone: "info" | "error" | "hangup" | "warning";
  scopeKey?: string;
}

const ToastCtx = createContext<(msg: string, opts?: ToastOptions | boolean) => void>(() => {});

export function ToastProvider({ children }: { children: ReactNode }) {
  const [list, setList] = useState<ToastEntry[]>([]);
  const [activeAction, setActiveAction] = useState<{ toastId: number; action: ToastAction } | null>(null);
  const activeActionRef = useRef<{ toastId: number; action: ToastAction } | null>(null);
  activeActionRef.current = activeAction;
  const activeScopeRef = useRef<{ toastId: number; scopeKey: string } | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const topBanner = topBannerVisibilityStore.use((s) => s);
  const hasOpenOverlay = overlayStore.use((s) => s.open > 0);
  const hasOpenModal = modalStackStore.use((s) => s.stack.length > 0);
  const dodgeOverlay = hasOpenOverlay || hasOpenModal;

  useEffect(() => {
    const unsub = subscribeTransientToastDismiss(() => {
      setList((prev) => {
        const kept = prev.filter((t) => t.tone === "error" || t.tone === "warning" || activeActionRef.current?.toastId === t.id);
        if (kept.length === prev.length) return prev;
        if (kept.length === 0 && timerRef.current !== null) { clearTimeout(timerRef.current); timerRef.current = null; }
        return kept;
      });
    });
    const unsubScoped = subscribeScopedToastDismiss((scopeKey) => {
      const scoped = activeScopeRef.current;
      if (!scoped || scoped.scopeKey !== scopeKey) return;
      activeScopeRef.current = null;
      setList((prev) => {
        const kept = prev.filter((t) => t.id !== scoped.toastId);
        if (kept.length === prev.length) return prev;
        setActiveAction((cur) => (cur && !kept.some((t) => t.id === cur.toastId) ? null : cur));
        if (kept.length === 0 && timerRef.current !== null) { clearTimeout(timerRef.current); timerRef.current = null; }
        return kept;
      });
    });
    return () => {
      unsub();
      unsubScoped();
      if (timerRef.current !== null) { clearTimeout(timerRef.current); timerRef.current = null; }
    };
  }, []);

  const push = useCallback(
    (message: string, opts?: ToastOptions | boolean) => {
      const tone: ToastEntry["tone"] =
        typeof opts === "boolean" ? (opts ? "error" : "info") : (opts?.tone ?? "info");
      const action = typeof opts === "object" ? opts?.action : undefined;
      const scopeKey = typeof opts === "object" ? opts?.scopeKey : undefined;
      const ms = typeof opts === "object" && opts?.duration ? opts.duration : tone === "hangup" ? 1100 : tone === "error" ? 2800 : 2100;
      const id = Date.now() + Math.random();
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
      // Strictly cap generic toasts to 1 at a time (never stack multiple cards).
      activeScopeRef.current = scopeKey ? { toastId: id, scopeKey } : null;
      setList([{ id, message, tone }]);
      setActiveAction(action ? { toastId: id, action } : null);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setList((prev) => prev.filter((t) => t.id !== id));
        setActiveAction((prev) => (prev?.toastId === id ? null : prev));
      }, ms);
    },
    [],
  );

  const viewportCls = `toast-viewport pk-toast-hud${dodgeOverlay ? " has-open-overlay" : ""}${topBanner.active ? " has-top-banner" : ""}${topBanner.active && topBanner.assistantMode ? " is-assistant-banner" : ""}`;

  return (
    <Tooltip.Provider delayDuration={240}>
      <ToastCtx.Provider value={push}>
        {children}
        <div className={viewportCls} data-toast-placement={dodgeOverlay ? "top-overlay" : "default"} aria-live="polite">
          {list.map((t) => {
            const toastAction = activeAction && activeAction.toastId === t.id ? activeAction.action : null;
            return (
              <div
                key={t.id}
                className={`toast-item${t.tone === "error" ? " error" : ""}`}
                onClick={() => {
                  setList((prev) => prev.filter((x) => x.id !== t.id));
                  setActiveAction((prev) => (prev?.toastId === t.id ? null : prev));
                }}
              >
                <span className={`toast-badge ${t.tone}`}>
                  {t.tone === "error" || t.tone === "warning" ? <AlertCircle size={14} /> : t.tone === "hangup" ? <PhoneOff size={14} /> : <CheckCircle2 size={14} />}
                </span>
                <span>{t.message}</span>
                {toastAction ? (
                  <button
                    type="button"
                    className="toast-action-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      const fn = toastAction.onClick;
                      if (timerRef.current !== null) {
                        clearTimeout(timerRef.current);
                        timerRef.current = null;
                      }
                      setList((prev) => prev.filter((x) => x.id !== t.id));
                      setActiveAction((prev) => (prev?.toastId === t.id ? null : prev));
                      fn();
                    }}
                  >
                    {toastAction.label}
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      </ToastCtx.Provider>
    </Tooltip.Provider>
  );
}

export function useToast() {
  return useContext(ToastCtx);
}

export function PocketButton({
  variant = "primary",
  size = "md",
  className = "",
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "soft" | "ghost" | "danger";
  size?: "sm" | "md" | "lg";
}) {
  const sizeCls = size === "md" ? "" : ` ${size}`;
  return (
    <button type={rest.type ?? "button"} className={`pk-btn ${variant}${sizeCls}${className ? ` ${className}` : ""}`} {...rest}>
      {children}
    </button>
  );
}

export function PocketIconButton({
  tooltip,
  size = "md",
  active = false,
  className = "",
  children,
  ...rest
}: ComponentPropsWithRef<"button"> & {
  tooltip?: string;
  size?: "sm" | "md";
  active?: boolean;
}) {
  const btn = (
    <button
      type={rest.type ?? "button"}
      aria-label={rest["aria-label"] ?? tooltip}
      className={`pk-icon-btn${size === "sm" ? " sm" : ""}${active ? " active" : ""}${className ? ` ${className}` : ""}`}
      {...rest}
    >
      {children}
    </button>
  );
  return tooltip ? <PocketTooltip label={tooltip}>{btn}</PocketTooltip> : btn;
}

/** Keep the original trigger in its layout; the hint escapes clipped split panes. */
export function PocketTooltip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Tooltip.Root disableHoverableContent>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content className="pk-tooltip" sideOffset={6} collisionPadding={8} hideWhenDetached>
          {label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

export function PocketHintButton({ tooltip, ...props }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "title"> & { tooltip: string }) {
  return <PocketTooltip label={tooltip}><button type="button" {...props} /></PocketTooltip>;
}

export function PocketCard({
  soft = false,
  className = "",
  children,
}: {
  soft?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return <div className={`pk-card${soft ? " soft" : ""}${className ? ` ${className}` : ""}`}>{children}</div>;
}

export function PocketBadge({
  tone = "neutral",
  pulse = false,
  className = "",
  style,
  children,
}: {
  tone?: "pink" | "lav" | "mint" | "sky" | "blush" | "danger" | "warn" | "neutral";
  pulse?: boolean;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  return (
    <span className={`pk-badge ${tone}${className ? ` ${className}` : ""}`} style={style}>
      {pulse ? <span className="status-dot breathe" /> : null}
      {children}
    </span>
  );
}

/** A font size that follows the text-size setting (--ts, set by App). */
export const fs = (px: number): string => `calc(${px}px * var(--ts, 1))`;

export function PocketInput({
  mono = false,
  className = "",
  ...rest
}: InputHTMLAttributes<HTMLInputElement> & { mono?: boolean }) {
  return <input className={`pk-input${mono ? " mono" : ""}${className ? ` ${className}` : ""}`} {...rest} />;
}

export function PocketTextarea({
  mono = false,
  className = "",
  ...rest
}: TextareaHTMLAttributes<HTMLTextAreaElement> & { mono?: boolean }) {
  return <textarea className={`pk-textarea${mono ? " mono" : ""}${className ? ` ${className}` : ""}`} {...rest} />;
}

export function PocketSwitch({
  checked,
  onCheckedChange,
  disabled,
  label,
  "data-testid": testId,
}: {
  checked: boolean;
  onCheckedChange: (v: boolean) => void;
  disabled?: boolean;
  label?: string;
  "data-testid"?: string;
}) {
  const state = checked ? "checked" : "unchecked";
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      data-state={state}
      data-disabled={disabled ? "" : undefined}
      data-testid={testId}
      disabled={disabled}
      aria-label={label}
      className="pk-switch"
      onClick={() => {
        if (!disabled) {
          const next = !checked;
          recordControlChange({ control: "switch", label, checked: next });
          onCheckedChange(next);
        }
      }}
    >
      <span className="pk-switch-thumb" data-state={state} />
    </button>
  );
}

export function PocketCheckbox({
  checked,
  onCheckedChange,
  disabled,
  ariaLabel,
  className = "",
  "data-testid": testId,
}: {
  checked: boolean;
  onCheckedChange: (next: boolean) => void;
  disabled?: boolean;
  ariaLabel?: string;
  className?: string;
  "data-testid"?: string;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={ariaLabel}
      data-testid={testId}
      disabled={disabled}
      className={`pk-checkbox${checked ? " checked" : ""}${className ? ` ${className}` : ""}`}
      onClick={(e) => {
        e.stopPropagation();
        if (!disabled) {
          const next = !checked;
          recordControlChange({ control: "checkbox", label: ariaLabel, checked: next });
          onCheckedChange(next);
        }
      }}
    >
      {checked ? <Check size={11} strokeWidth={3} /> : null}
    </button>
  );
}

export type { SelectOption } from "../lib/selectOption";

const EMPTY_SENTINEL = "__pk_empty__";

export function PocketSelect({
  value,
  onValueChange,
  options,
  placeholder = "请选择…",
  size = "md",
  prefixIcon,
  mono = false,
  className,
  ariaLabel,
  disabled,
  onCloseAutoFocus,
}: {
  value: string;
  onValueChange: (v: string) => void;
  options: SelectOption[];
  placeholder?: string;
  size?: "sm" | "md";
  prefixIcon?: ReactNode;
  mono?: boolean;
  className?: string;
  ariaLabel?: string;
  disabled?: boolean;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const [open, setOpen] = useState(false);
  useIsomorphicLayoutEffect(() => {
    if (!open) return;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("pocket:close-popovers", { detail: "modal" }));
    }
    overlayStore.set((p) => ({ open: p.open + 1 }));
    return () => overlayStore.set((p) => ({ open: Math.max(0, p.open - 1) }));
  }, [open]);

  // An explicit blank option (e.g. automatic device) is a selection. With
  // no such option, leave the value empty for Radix to render the placeholder.
  const safeValue = value === "" && options.some(o => o.value === "") ? EMPTY_SENTINEL : value;
  const safeOptions = useMemo(
    () =>
      options.map((o) => ({
        value: o.value === "" ? EMPTY_SENTINEL : o.value,
        raw: o.value,
        label: o.label,
        badge: o.badge,
        tone: o.tone,
        group: o.group,
        swatches: o.swatches,
      })),
    [options],
  );
  const selectedOpt = safeOptions.find((o) => o.value === safeValue);
  const hasGroups = useMemo(() => safeOptions.some((o) => Boolean(o.group)), [safeOptions]);
  const groupedOptions = useMemo(() => {
    if (!hasGroups) return null;
    const order: Array<{ group: string; items: typeof safeOptions }> = [];
    const byName = new Map<string, typeof safeOptions>();
    for (const opt of safeOptions) {
      const key = opt.group || "";
      let list = byName.get(key);
      if (!list) {
        list = [];
        byName.set(key, list);
        order.push({ group: key, items: list });
      }
      list.push(opt);
    }
    return order;
  }, [hasGroups, safeOptions]);

  const renderSwatches = (swatches?: readonly string[]) =>
    swatches && swatches.length > 0 ? (
      <span className="pk-select-swatches" aria-hidden="true">
        {swatches.slice(0, 4).map((color, idx) => (
          <i key={`${color}-${idx}`} className="pk-select-swatch" style={{ backgroundColor: color }} />
        ))}
      </span>
    ) : null;

  const renderItem = (o: (typeof safeOptions)[number]) => (
    <Select.Item key={o.value} value={o.value} className="pk-select-item">
      {renderSwatches(o.swatches)}
      <span className={`pk-select-item-text${o.tone === "accent" ? " accent" : ""}${mono && o.tone !== "accent" ? " mono" : ""}`}>
        <Select.ItemText>{o.label}</Select.ItemText>
      </span>
      {o.badge ? <span className="pk-select-item-badge mono">{o.badge}</span> : null}
      <Select.ItemIndicator className="pk-select-item-check">
        <Check size={14} />
      </Select.ItemIndicator>
    </Select.Item>
  );

  return (
    <Select.Root
      open={open}
      onOpenChange={setOpen}
      value={safeValue}
      disabled={disabled}
      onValueChange={(v) => {
        const hit = safeOptions.find((o) => o.value === v);
        recordControlChange({
          control: "combobox",
          label: ariaLabel || placeholder,
          option: hit?.label,
        });
        onValueChange(hit ? hit.raw : v === EMPTY_SENTINEL ? "" : v);
      }}
    >
      <Select.Trigger
        className={`pk-select-trigger${size === "sm" ? " sm" : ""}${mono ? " mono" : ""}${className ? ` ${className}` : ""}`}
        aria-label={ariaLabel}
        disabled={disabled}
      >
        {prefixIcon ? <span className="pk-select-prefix">{prefixIcon}</span> : null}
        {renderSwatches(selectedOpt?.swatches)}
        <span className="pk-select-value">
          <Select.Value placeholder={placeholder} />
        </span>
        {selectedOpt?.badge ? <span className="pk-select-trigger-badge mono">{selectedOpt.badge}</span> : null}
        <Select.Icon className="pk-select-icon">
          <ChevronDown size={size === "sm" ? 13 : 15} />
        </Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Content
          className="pk-select-content"
          position="popper"
          sideOffset={6}
          collisionPadding={12}
          onCloseAutoFocus={onCloseAutoFocus}
        >
          <Select.Viewport className="pk-select-viewport">
            {groupedOptions
              ? groupedOptions.map((grp, idx) => (
                  <Select.Group key={grp.group || `g-${idx}`} className="pk-select-group">
                    {idx > 0 ? <Select.Separator className="pk-select-sep" /> : null}
                    {grp.group ? <Select.Label className="pk-select-group-label">{grp.group}</Select.Label> : null}
                    {grp.items.map(renderItem)}
                  </Select.Group>
                ))
              : safeOptions.map(renderItem)}
          </Select.Viewport>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  );
}

export function PocketModal({
  open,
  onOpenChange,
  title,
  subtitle,
  icon,
  tone,
  width = 520,
  className = "",
  overlayClassName = "",
  hideHeader = false,
  dataTour,
  onOpenAutoFocus,
  containedIn,
  children,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  title: string;
  subtitle?: string;
  icon?: ReactNode;
  tone?: "danger" | "warn";
  width?: number;
  className?: string;
  /** Extra class on the backdrop, so layered modals can pin an explicit z-index pair. */
  overlayClassName?: string;
  hideHeader?: boolean;
  dataTour?: string;
  /** Optional contained sheet. A detached target must not fall back to the document. */
  containedIn?: HTMLElement | null;
  onOpenAutoFocus?: (event: Event) => void;
  children: ReactNode;
}) {
  const embedded = containedIn !== undefined;
  const nested = Boolean(containedIn?.closest('[role="dialog"]'));
  const reactId = useId();
  const modalId = `pk-modal:${reactId}`;
  const parentOverlayDepth = useContext(ModalOverlayDepthContext);
  const stackIndex = modalStackStore.use((s) => s.stack.indexOf(modalId));
  const isTopModal = useIsTopModal(modalId);
  const isInStack = stackIndex >= 0;
  const suspended = open && isInStack && !isTopModal;
  const ownOverlayDepth = !open
    ? parentOverlayDepth
    : suspended
      ? 0
      : Math.max(parentOverlayDepth + 1, stackIndex + 1);

  useIsomorphicLayoutEffect(() => {
    if (!open) return;
    // A sheet already lives inside its parent surface. Suspending the parent
    // would also hide the sheet and disable its only return path.
    if (!embedded) registerOpenModal(modalId);
    const releaseWatchPause = !embedded ? acquireAssistantWatchPause() : null;
    overlayStore.set((p) => ({ open: p.open + 1 }));
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("pocket:close-popovers", { detail: "modal" }));
    }
    return () => {
      releaseWatchPause?.();
      if (!embedded) unregisterOpenModal(modalId);
      overlayStore.set((p) => ({ open: Math.max(0, p.open - 1) }));
    };
  }, [open, modalId, embedded]);
  useIsomorphicLayoutEffect(() => {
    if (!open || !containedIn) return;
    const previous = document.activeElement;
    containedIn.setAttribute("data-sheet-active", "");
    return () => {
      containedIn.removeAttribute("data-sheet-active");
      if (previous instanceof HTMLElement && containedIn.contains(previous)) previous.focus({ preventScroll: true });
    };
  }, [open, containedIn]);
  useEffect(() => {
    if (!open) return;
    const surface = `modal:${title?.trim() || "dialog"}`;
    pushL3Surface(surface, dataTour ? { dataTour } : undefined);
    return () => {
      popL3Surface(surface);
    };
  }, [open, title, dataTour]);
  const preventTourOrSuspendedOutside = (e: { target: EventTarget | null; preventDefault: () => void }) => {
    if (isModalSuspended(modalId)) {
      e.preventDefault();
      return;
    }
    if ((e.target as HTMLElement | null)?.closest?.('[data-tour-ui="true"]')) {
      e.preventDefault();
    }
  };
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && isModalSuspended(modalId)) {
      return;
    }
    onOpenChange(nextOpen);
  };
  return (
    <Dialog.Root open={open && containedIn !== null} modal={!embedded} onOpenChange={handleOpenChange}>
      <Dialog.Portal container={containedIn}>
        {embedded ? null : suspended ? (
          <Dialog.Overlay
            className={`pk-overlay${overlayClassName ? ` ${overlayClassName}` : ""} pk-modal-suspended`}
            data-modal-suspended="true"
          />
        ) : (
          <Dialog.Overlay className={`pk-overlay${overlayClassName ? ` ${overlayClassName}` : ""}`} />
        )}
        <Dialog.Content
          {...(embedded ? { "data-contained": "", role: nested ? "region" : "dialog" } : {})}
          className={`pk-dialog${className ? ` ${className}` : ""}${suspended ? " pk-modal-suspended" : ""}`}
          style={{ maxWidth: embedded ? "100%" : width }}
          data-tour={dataTour}
          data-modal-suspended={suspended ? "true" : undefined}
          onOpenAutoFocus={onOpenAutoFocus}
          onPointerDownOutside={preventTourOrSuspendedOutside}
          onInteractOutside={preventTourOrSuspendedOutside}
          onFocusOutside={preventTourOrSuspendedOutside}
          onEscapeKeyDown={(e) => {
            if (isModalSuspended(modalId)) {
              e.preventDefault();
            }
          }}
        >
          {hideHeader ? (
            <>
              <Dialog.Title className="sr-only">{title}</Dialog.Title>
              {subtitle ? <Dialog.Description className="sr-only">{subtitle}</Dialog.Description> : null}
            </>
          ) : (
            <div className="between pk-dialog-head">
              {icon ? (
                <span className={`pk-dialog-badge${tone ? ` is-${tone}` : ""}`} aria-hidden="true">
                  {icon}
                </span>
              ) : null}
              <div className="pk-dialog-head-copy">
                <Dialog.Title className="pk-dialog-title truncate">{title}</Dialog.Title>
                {subtitle ? <Dialog.Description className="pk-dialog-subtitle faint">{subtitle}</Dialog.Description> : null}
              </div>
              <Dialog.Close asChild>
                <PocketIconButton size="sm" aria-label="关闭">
                  <X size={16} />
                </PocketIconButton>
              </Dialog.Close>
            </div>
          )}
          <ModalOverlayDepthContext.Provider value={ownOverlayDepth}>
            {embedded ? <div className="pk-contained-body">{children}</div> : children}
          </ModalOverlayDepthContext.Provider>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function EmptyState({
  mood = "sleepy",
  title,
  body,
  action,
}: {
  mood?: MascotMood;
  title: string;
  body?: string;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <XiaoyangOrb mood={mood} size={96} />
      <h3 className="cute-font">{title}</h3>
      {body ? <p className="muted">{body}</p> : null}
      {action}
    </div>
  );
}

/** Isolates a crashing subtree so one view or tab error never blanks the entire desktop shell. */
export class PocketErrorBoundary extends Component<
  { children: ReactNode; resetKey?: string | number | null; title?: string },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    const frames = info.componentStack
      ? info.componentStack
          .trim()
          .split("\n")
          .slice(0, 4)
          .map((l) => l.trim())
          .join(" <- ")
      : "";
    const pageCtx = getCurrentPageContext();
    logger.error("app.boundary", `${error.name}: ${error.message}`, {
      title: this.props.title,
      resetKey: this.props.resetKey ?? undefined,
      stack: error.stack,
      componentStack: frames || undefined,
      ...pageCtx,
    });
  }

  componentDidUpdate(prevProps: { resetKey?: string | number | null }): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  render(): ReactNode {
    if (this.state.error) {
      return (
        <div style={{ flex: 1, minHeight: 0, display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
          <EmptyState
            mood="sleepy"
            title={this.props.title ?? "当前视图渲染出错"}
            body={this.state.error.message}
            action={
              <PocketButton size="sm" variant="soft" onClick={() => this.setState({ error: null })}>
                重新加载视图
              </PocketButton>
            }
          />
        </div>
      );
    }
    return this.props.children;
  }
}
