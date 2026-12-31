/**
 * Pure React-Native-free helper for Mobile deliverable cards & touch-safe micro-widgets.
 *
 * Keeps CSS `:hover` -> `@media (hover: hover)` rewriting, Light/Dark theme token mapping,
 * and prompt-bridge redaction testable under Node without requiring native RN modules.
 */

import {
  CHAT_DELIVERABLE_LIMITS,
  CHAT_WIDGET_THEME_DARK,
  CHAT_WIDGET_THEME_LIGHT,
  buildSandboxedWidgetSrcdoc,
  clampWidgetHeightPx,
  sanitizeWidgetPromptPayload,
  type ChatDeliverableCardItem,
  type WidgetThemePalette,
} from "@herdr-pocket/protocol";

export interface MobileDeliverablePaletteLike {
  readonly dark?: boolean;
  readonly page?: string;
  readonly surface?: string;
  readonly surface2?: string;
  readonly surface3?: string;
  readonly divider?: string;
  readonly lineSoft?: string;
  readonly accentBorder?: string;
  readonly ink?: string;
  readonly muted?: string;
  readonly faint?: string;
  readonly primary?: string;
  readonly primaryPressed?: string;
  readonly onPrimary?: string;
  readonly accentText?: string;
  readonly accentContainer?: string;
  readonly mint?: string;
  readonly error?: string;
}

/** Formats deliverable byte size consistently across Desktop & Mobile. */
export function formatMobileDeliverableBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(bytes >= 10 * 1024 ? 0 : 1)} KB`;
  return `${Math.round(bytes)} B`;
}

/** Short uppercase format tag for mobile file/photo badges. */
export function shortMobileDeliverableMime(mime: string): string {
  const clean = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!clean || clean === "application/octet-stream") return "FILE";
  const slash = clean.indexOf("/");
  const sub = slash >= 0 ? clean.slice(slash + 1) : clean;
  if (sub.includes("spreadsheet") || sub === "csv") return "TABLE";
  if (sub.includes("wordprocessing") || sub === "msword") return "DOC";
  if (sub.includes("presentation")) return "SLIDES";
  return sub.slice(0, 12).toUpperCase();
}

/** Maps Mobile `Palette` tokens into the shared widget CSS variable theme dictionary. */
export function mapMobilePaletteToWidgetTheme(palette?: MobileDeliverablePaletteLike): {
  readonly mode: "light" | "dark";
  readonly theme: WidgetThemePalette;
} {
  const dark = Boolean(palette?.dark);
  const base = dark ? CHAT_WIDGET_THEME_DARK : CHAT_WIDGET_THEME_LIGHT;
  return {
    mode: dark ? "dark" : "light",
    theme: {
      ...base,
      page: palette?.page ?? base.page,
      surface: palette?.surface ?? base.surface,
      surface2: palette?.surface2 ?? base.surface2,
      surface3: palette?.surface3 ?? base.surface3,
      divider: palette?.divider ?? base.divider,
      lineSoft: palette?.lineSoft ?? base.lineSoft,
      linePink: palette?.accentBorder ?? base.linePink,
      ink: palette?.ink ?? base.ink,
      muted: palette?.muted ?? base.muted,
      faint: palette?.faint ?? base.faint,
      primary: palette?.primary ?? base.primary,
      primaryHover: palette?.primaryPressed ?? base.primaryHover,
      onPrimary: palette?.onPrimary ?? base.onPrimary,
      accentText: palette?.accentText ?? base.accentText,
      accentSoft: palette?.accentContainer ?? base.accentSoft,
      mintText: palette?.mint ?? base.mintText,
      blushText: palette?.error ?? base.blushText,
    },
  };
}

/**
 * Builds the touch-safe HTML document for a mobile micro-widget WebView.
 * Always enables `touchRewriteHover: true` so `:hover` selectors wrap into `@media (hover: hover)`
 * and never stick after touch taps on iOS / Android.
 */
export function buildMobileDeliverableWidgetHtml(
  item: Pick<ChatDeliverableCardItem, "id" | "html" | "allowPromptBridge" | "heightHintPx">,
  palette?: MobileDeliverablePaletteLike,
  nonce = "mobile-widget",
): { readonly html: string; readonly mode: "light" | "dark"; readonly initialHeightPx: number } {
  const { mode, theme } = mapMobilePaletteToWidgetTheme(palette);
  const initialHeightPx = clampWidgetHeightPx(item.heightHintPx, CHAT_DELIVERABLE_LIMITS.defaultWidgetHeightPx);
  const html = buildSandboxedWidgetSrcdoc({
    widgetId: `mw-${item.id}`,
    nonce,
    html: item.html,
    mode,
    palette: theme,
    allowPromptBridge: item.allowPromptBridge,
    touchRewriteHover: true,
  });
  return { html, mode, initialHeightPx };
}

/** Resolves a direct host endpoint `{ addr, port }` into an HTTP base URL for mobile file/photo deliverables. */
export function resolveMobileDeliverableBaseUrl(
  ep: { readonly addr: string; readonly port: number } | null | undefined,
): string | null {
  if (!ep || !ep.addr?.trim() || !Number.isFinite(ep.port) || ep.port <= 0) return null;
  const bare = ep.addr.trim().replace(/^\[+|\]+$/g, "");
  if (!bare) return null;
  const host = bare.includes(":") ? `[${bare}]` : bare;
  return `http://${host}:${Math.round(ep.port)}`;
}

/** Sanitizes a widget-originated prompt on mobile using the shared protocol redactor. */
export function sanitizeMobileWidgetPrompt(input: unknown, fields?: Record<string, unknown>) {
  return sanitizeWidgetPromptPayload(input, fields);
}
