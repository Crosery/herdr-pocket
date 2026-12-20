/**
 * Pure capability-degradation, mode-persistence, and first-run trackpad hint logic for MobilePortalModal.
 * Kept free of React Native and runtime workspace-package imports so both Expo/Metro and plain
 * Node.js mobile tests execute the exact same source of truth directly.
 */
import type {
  HostPortalCapabilities,
  PortalInputBannerState,
  PortalKind,
} from "@herdr-pocket/protocol";

export type MobilePortalControlMode = "trackpad" | "touch" | "view";

/** Status badge shown when host OS lacks input injection tools (matches protocol constant). */
export const MOBILE_PORTAL_VIEW_ONLY_MISSING_INPUT_BADGE = "仅查看（缺少输入组件）";
/** Default Linux X11 install command when `xdotool` is missing. */
export const MOBILE_PORTAL_LINUX_X11_INSTALL_CMD = "sudo apt install -y xdotool";
/** Default Linux Wayland install command when `ydotool` is missing. */
export const MOBILE_PORTAL_LINUX_WAYLAND_INSTALL_CMD = "sudo apt install -y ydotool";
/** First-run non-intrusive onboarding tip shown on entering mobile trackpad mode. */
export const MOBILE_TRACKPAD_HINT_COPY = "触控板模式：滑动移光标、轻点点击光标处，可切换直触模式";

/** Normalizes any stored/untrusted control mode value to a valid mobile mode. */
export function normalizeMobilePortalControlMode(raw: unknown): MobilePortalControlMode {
  return raw === "touch" || raw === "view" ? raw : "trackpad";
}

/**
 * Resolves the top capability/permission banner for mobile remote portals.
 * - Browser portals use CDP directly rather than host OS input injection, so OS-level
 *   missing-input warnings apply to window/desktop scopes (`!activeKind || activeKind === "window"`).
 * - macOS Accessibility prompts are strictly scoped to darwin/macos hosts so Linux hosts
 *   NEVER display a macOS "授权" button.
 */
export function resolveMobilePortalBannerState(
  caps: HostPortalCapabilities | null | undefined,
  activeKind?: PortalKind | null,
): PortalInputBannerState {
  if (!caps) return { kind: "none" };
  if (activeKind && activeKind !== "window") {
    return { kind: "none" };
  }
  const isMac = caps.platform === "darwin" || caps.sessionType === "macos";
  if (isMac && caps.inputPermissionNote) {
    return {
      kind: "macos_accessibility",
      message: caps.inputPermissionNote,
      showAuthorizeButton: true,
      viewOnlyBadge: false,
    };
  }
  if (caps.canInjectInput === false) {
    const fallbackNote =
      caps.notes?.find((n) => /xdotool|ydotool|输入|headless/i.test(n)) ??
      caps.notes?.[0] ??
      "当前宿主机缺少远程输入注入组件，当前仅支持查看画面";
    const message = caps.inputUnavailableReason?.trim() || fallbackNote;
    const installCommand =
      caps.inputInstallCommand?.trim() ||
      (caps.sessionType === "x11"
        ? MOBILE_PORTAL_LINUX_X11_INSTALL_CMD
        : caps.sessionType.startsWith("wayland")
          ? MOBILE_PORTAL_LINUX_WAYLAND_INSTALL_CMD
          : null);
    return {
      kind: "missing_input_component",
      message,
      installCommand,
      showAuthorizeButton: false,
      viewOnlyBadge: true,
      badgeLabel: MOBILE_PORTAL_VIEW_ONLY_MISSING_INPUT_BADGE,
    };
  }
  return { kind: "none" };
}

/**
 * Computes effective control mode and degraded status badge when a host cannot inject OS input.
 */
export function resolveMobilePortalControlState(opts: {
  caps: HostPortalCapabilities | null | undefined;
  activeKind?: PortalKind | null;
  preferredMode: MobilePortalControlMode;
  readOnlySpace: boolean;
  cuOwnedByUser: boolean;
}): {
  effectiveMode: MobilePortalControlMode;
  canInteract: boolean;
  isMissingInputComponent: boolean;
  statusBadgeLabel: string | null;
  controlActionLabel: string;
} {
  const banner = resolveMobilePortalBannerState(opts.caps, opts.activeKind);
  const isMissingInputComponent = banner.kind === "missing_input_component";
  const canInteract = !opts.readOnlySpace && opts.cuOwnedByUser && !isMissingInputComponent;
  const effectiveMode: MobilePortalControlMode = canInteract ? opts.preferredMode : "view";
  const statusBadgeLabel = isMissingInputComponent ? MOBILE_PORTAL_VIEW_ONLY_MISSING_INPUT_BADGE : null;
  const controlActionLabel = isMissingInputComponent
    ? "仅查看"
    : !canInteract
      ? "只读"
      : effectiveMode === "trackpad"
        ? "触控板"
        : effectiveMode === "touch"
          ? "直点"
          : "只读";
  return {
    effectiveMode,
    canInteract,
    isMissingInputComponent,
    statusBadgeLabel,
    controlActionLabel,
  };
}

/**
 * Whether the concise non-intrusive first-run trackpad mode hint should be displayed.
 */
export function shouldShowMobileTrackpadHint(opts: {
  visible: boolean;
  isRemoteStage: boolean;
  effectiveMode: MobilePortalControlMode;
  hintSeen: boolean;
  isMissingInputComponent: boolean;
}): boolean {
  return (
    opts.visible &&
    opts.isRemoteStage &&
    opts.effectiveMode === "trackpad" &&
    !opts.hintSeen &&
    !opts.isMissingInputComponent
  );
}
