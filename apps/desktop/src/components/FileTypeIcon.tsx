import { memo, useEffect, useMemo, useState, type CSSProperties } from "react";
import { Lock } from "lucide-react";
import {
  resolveFileIconSpec,
  type FileIconFolderBadge,
  type FileIconFolderStyle,
  type FileIconStyle,
  type FileIconThemePreviewV1,
  type ResolvedFileIconSpec,
  type SafeSvgShapeV1,
} from "@herdr-pocket/protocol";
import { fileIconThemeStore, getMergedFileIconTheme } from "../lib/fileIconThemes";
import { settingsStore } from "../lib/store";
import { resolveThemeMode, themeStore, type ThemeMode, type ThemeState } from "../lib/themes";

export interface FileTypeIconProps {
  name: string;
  isDir?: boolean;
  expanded?: boolean;
  isPrivate?: boolean;
  size?: number;
  className?: string;
  themeId?: string;
  modeOverride?: "light" | "dark";
}

function readSystemDark(): boolean {
  try {
    return typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-color-scheme: dark)")?.matches);
  } catch {
    return false;
  }
}

function useSystemDark(): boolean {
  const [dark, setDark] = useState<boolean>(readSystemDark);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => setDark(Boolean(mq.matches));
    onChange();
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    }
    if (typeof mq.addListener === "function") {
      mq.addListener(onChange);
      return () => mq.removeListener(onChange);
    }
    return undefined;
  }, []);
  return dark;
}

/** Pure helper resolving the effective light/dark icon mode, honoring single-mode color themes. */
export function resolveEffectiveIconMode(
  pref: "light" | "dark" | "system",
  systemDark: boolean,
  themeState: ThemeState = themeStore.get(),
  override?: ThemeMode,
): ThemeMode {
  if (override) return override;
  const requested: ThemeMode = pref === "dark" ? "dark" : pref === "light" ? "light" : systemDark ? "dark" : "light";
  return resolveThemeMode(requested, themeState);
}

function useEffectiveIconMode(override?: "light" | "dark"): "light" | "dark" {
  const pref = settingsStore.use((s) => s.theme);
  const themeState = themeStore.use((s) => s);
  const systemDark = useSystemDark();
  return resolveEffectiveIconMode(pref, systemDark, themeState, override);
}

function hexLuminance(color: string): number | null {
  if (!color.startsWith("#") || color.length < 7) return null;
  const r = parseInt(color.slice(1, 3), 16);
  const g = parseInt(color.slice(3, 5), 16);
  const b = parseInt(color.slice(5, 7), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

/** Light-luminance check so badges & marks on bright colors (e.g. JS yellow, Catppuccin pastels) pick dark ink. */
export function isBrightHex(color: string): boolean {
  const lum = hexLuminance(color);
  return lum !== null && lum > 0.66;
}

/** Contrasting foreground ink for a solid-filled hex badge/icon surface. */
export function contrastInkForHex(color: string): string {
  return isBrightHex(color) ? "#1F2328" : "#FFFFFF";
}

/**
 * Decides whether `FileIconThemePreviewGrid` should use an inverted contrast plate
 * (dark slate plate in light mode for pastel/neon icon sets; light plate in dark mode for very dark sets).
 */
export function shouldInvertFileIconPreviewSurface(preview: FileIconThemePreviewV1, mode: ThemeMode): boolean {
  const hexColors = [
    preview.folder,
    preview.folderSrc,
    preview.ts,
    preview.js,
    preview.py,
    preview.html,
    preview.md,
    preview.json,
  ];
  const lums: number[] = [];
  for (const c of hexColors) {
    const lum = hexLuminance(c);
    if (lum !== null) lums.push(lum);
  }
  if (lums.length === 0) return false;
  const avgLum = lums.reduce((a, b) => a + b, 0) / lums.length;
  if (mode === "light") {
    const brightCount = lums.filter((l) => l > 0.66).length;
    const veryBrightCount = lums.filter((l) => l > 0.78).length;
    return brightCount >= 2 || veryBrightCount >= 1 || avgLum >= 0.52;
  }
  return avgLum <= 0.24;
}

function renderCustomShapes(shapes: SafeSvgShapeV1[]) {
  return shapes.map((sh, i) => {
    const common = {
      fill: sh.fill ?? "none",
      stroke: sh.stroke,
      strokeWidth: sh.strokeWidth,
      strokeLinecap: sh.strokeLinecap,
      strokeLinejoin: sh.strokeLinejoin,
      opacity: sh.opacity,
      fillRule: sh.fillRule,
    };
    switch (sh.tag) {
      case "path":
        return <path key={i} d={sh.d} {...common} />;
      case "rect":
        return <rect key={i} x={sh.x} y={sh.y} width={sh.width} height={sh.height} rx={sh.rx} ry={sh.ry} {...common} />;
      case "circle":
        return <circle key={i} cx={sh.cx} cy={sh.cy} r={sh.r} {...common} />;
      case "polygon":
        return <polygon key={i} points={sh.points} {...common} />;
      case "polyline":
        return <polyline key={i} points={sh.points} {...common} />;
      case "line":
        return <line key={i} x1={sh.x1} y1={sh.y1} x2={sh.x2} y2={sh.y2} {...common} />;
    }
  });
}

function renderFolderBadgeMark(badge: FileIconFolderBadge, stroke: string) {
  switch (badge) {
    case "src":
      return (
        <path
          d="M9.6 8.8 8.2 10.2l1.4 1.4M12.2 8.8l1.4 1.4-1.4 1.4M11.3 8.4l-.8 3.6"
          fill="none"
          stroke={stroke}
          strokeWidth={1.15}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      );
    case "app":
      return (
        <>
          <rect x="8.3" y="8.2" width="2.1" height="2.1" rx="0.4" fill={stroke} />
          <rect x="11.2" y="8.2" width="2.1" height="2.1" rx="0.4" fill={stroke} />
          <rect x="8.3" y="11" width="2.1" height="2.1" rx="0.4" fill={stroke} />
          <rect x="11.2" y="11" width="2.1" height="2.1" rx="0.4" fill={stroke} opacity="0.72" />
        </>
      );
    case "component":
      return (
        <path
          d="M10.9 8.1 13.4 9.5 10.9 10.9 8.4 9.5 10.9 8.1ZM8.4 11.2l2.5 1.4 2.5-1.4"
          fill="none"
          stroke={stroke}
          strokeWidth={1.15}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      );
    case "lib":
      return (
        <path
          d="M8.5 8.4h4.6M8.5 10.3h4.6M8.5 12.2h3.2"
          fill="none"
          stroke={stroke}
          strokeWidth={1.2}
          strokeLinecap="round"
        />
      );
    case "test":
      return (
        <path
          d="M9.8 8.1h2.2M10.3 8.1v1.8L8.8 12.4a.6.6 0 0 0 .52.9h3.16a.6.6 0 0 0 .52-.9L11.5 9.9V8.1"
          fill="none"
          stroke={stroke}
          strokeWidth={1.1}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      );
    case "docs":
      return (
        <path
          d="M8.5 8.5c1-.3 1.8-.2 2.4.4.6-.6 1.4-.7 2.4-.4v4c-1-.3-1.8-.2-2.4.4-.6-.6-1.4-.7-2.4-.4v-4Z"
          fill="none"
          stroke={stroke}
          strokeWidth={1.1}
          strokeLinejoin="round"
        />
      );
    case "script":
      return (
        <path
          d="M8.5 8.8 10.3 10.4 8.5 12M11 12h2.4"
          fill="none"
          stroke={stroke}
          strokeWidth={1.2}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      );
    case "asset":
      return (
        <>
          <circle cx="9.6" cy="9.2" r="0.8" fill={stroke} />
          <path
            d="M8.3 12.6 10.1 10.8l1.1 1 1.1-1.3 1.3 2.1"
            fill="none"
            stroke={stroke}
            strokeWidth={1.1}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      );
    case "data":
      return (
        <path
          d="M8.4 9.1c0-.6 1.1-1 2.5-1s2.5.4 2.5 1-1.1 1-2.5 1-2.5-.4-2.5-1Zm0 0v3.1c0 .6 1.1 1 2.5 1s2.5-.4 2.5-1V9.1M8.4 10.7c0 .6 1.1 1 2.5 1s2.5-.4 2.5-1"
          fill="none"
          stroke={stroke}
          strokeWidth={1.05}
        />
      );
    case "render":
      return <polygon points="9.3,8.3 13.4,10.6 9.3,12.9" fill={stroke} />;
    case "style":
      return (
        <>
          <circle cx="10.9" cy="10.6" r="2.3" fill="none" stroke={stroke} strokeWidth={1.15} />
          <circle cx="10.9" cy="10.6" r="0.85" fill={stroke} />
        </>
      );
    case "config":
      return (
        <>
          <circle cx="10.9" cy="10.6" r="1.4" fill="none" stroke={stroke} strokeWidth={1.15} />
          <path
            d="M10.9 8.1v.9M10.9 12.2v.9M8.4 10.6h.9M12.5 10.6h.9"
            stroke={stroke}
            strokeWidth={1.15}
            strokeLinecap="round"
          />
        </>
      );
    case "dist":
      return (
        <path
          d="M10.9 8.1 13.3 9.4v2.5l-2.4 1.3-2.4-1.3V9.4l2.4-1.3Zm0 2.5v2.6m0-2.6 2.4-1.2m-2.4 1.2-2.4-1.2"
          fill="none"
          stroke={stroke}
          strokeWidth={1.05}
          strokeLinejoin="round"
        />
      );
    case "git":
      return (
        <>
          <circle cx="9.2" cy="8.9" r="0.85" fill={stroke} />
          <circle cx="12.5" cy="9.4" r="0.85" fill={stroke} />
          <circle cx="9.2" cy="12.5" r="0.85" fill={stroke} />
          <path d="M9.2 9.7v2M9.2 11.4c1.3 0 3.3-.2 3.3-1.2" fill="none" stroke={stroke} strokeWidth={1.1} />
        </>
      );
    case "node":
      return (
        <polygon
          points="10.9,8.1 13.2,9.4 13.2,11.9 10.9,13.2 8.6,11.9 8.6,9.4"
          fill="none"
          stroke={stroke}
          strokeWidth={1.15}
          strokeLinejoin="round"
        />
      );
    case "public":
      return (
        <>
          <circle cx="10.9" cy="10.6" r="2.3" fill="none" stroke={stroke} strokeWidth={1.1} />
          <path d="M8.7 10.6h4.4M10.9 8.4c.8.8.8 3.6 0 4.4" fill="none" stroke={stroke} strokeWidth={1} />
        </>
      );
    case "plugin":
      return (
        <path
          d="M8.8 9.2h1.3a.8.8 0 1 1 1.6 0H13v1.3a.8.8 0 1 1 0 1.6V13H8.8V9.2Z"
          fill="none"
          stroke={stroke}
          strokeWidth={1.05}
          strokeLinejoin="round"
        />
      );
    case "locale":
      return (
        <path
          d="M8.7 12.7 10.5 8.5l1.8 4.2M9.3 11.4h2.4"
          fill="none"
          stroke={stroke}
          strokeWidth={1.15}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      );
    case "type":
      return (
        <path
          d="M8.6 8.8h4.6M10.9 8.8v4.1"
          fill="none"
          stroke={stroke}
          strokeWidth={1.3}
          strokeLinecap="round"
        />
      );
  }
}

function renderFolderGlyph(
  color: string,
  expanded: boolean,
  folderStyle: FileIconFolderStyle,
  badge?: FileIconFolderBadge,
) {
  const isMono = folderStyle === "minimal";
  const isOutlined = folderStyle === "outlined" || isMono;
  const isDuotone = folderStyle === "duotone";
  const badgeColor = isOutlined || isDuotone ? color : isBrightHex(color) ? "#1F2328" : "#FFFFFF";

  if (expanded) {
    if (isOutlined) {
      return (
        <>
          <path
            d="M1.6 4.4A1.3 1.3 0 0 1 2.9 3.1h3l1.3 1.3h5.4A1.2 1.2 0 0 1 13.8 5.6v1.1"
            fill="none"
            stroke={color}
            strokeWidth={1.25}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M2.2 13.2a.9.9 0 0 1-.87-1.14l1.15-4.3a1.1 1.1 0 0 1 1.06-.81h10.4a.8.8 0 0 1 .77 1.02l-1.15 4.35a1.25 1.25 0 0 1-1.2.88H2.2Z"
            fill="none"
            stroke={color}
            strokeWidth={1.25}
            strokeLinejoin="round"
          />
          {badge && !isMono ? renderFolderBadgeMark(badge, badgeColor) : null}
        </>
      );
    }
    if (isDuotone) {
      return (
        <>
          <path
            d="M1.6 4.4A1.3 1.3 0 0 1 2.9 3.1h3l1.3 1.3h5.4A1.2 1.2 0 0 1 13.8 5.6v1.1H3.6a1.1 1.1 0 0 0-1.06.82L1.6 10.9V4.4Z"
            fill={color}
            fillOpacity={0.16}
            stroke={color}
            strokeWidth={1.15}
            strokeLinejoin="round"
          />
          <path
            d="M2.2 13.2a.9.9 0 0 1-.87-1.14l1.15-4.3a1.1 1.1 0 0 1 1.06-.81h10.4a.8.8 0 0 1 .77 1.02l-1.15 4.35a1.25 1.25 0 0 1-1.2.88H2.2Z"
            fill={color}
            fillOpacity={0.28}
            stroke={color}
            strokeWidth={1.15}
            strokeLinejoin="round"
          />
          {badge ? renderFolderBadgeMark(badge, badgeColor) : null}
        </>
      );
    }
    return (
      <>
        <path
          d="M1.5 4.3A1.4 1.4 0 0 1 2.9 2.9h3.1l1.35 1.35h5.35a1.3 1.3 0 0 1 1.3 1.3v1.2H3.65a1.2 1.2 0 0 0-1.15.88L1.5 11.4V4.3Z"
          fill={color}
          fillOpacity={0.76}
        />
        <path
          d="M2.25 13.4a.95.95 0 0 1-.92-1.2l1.2-4.5a1.2 1.2 0 0 1 1.16-.88h10.7a.85.85 0 0 1 .82 1.08l-1.2 4.55a1.35 1.35 0 0 1-1.3.95H2.25Z"
          fill={color}
        />
        {badge ? renderFolderBadgeMark(badge, badgeColor) : null}
      </>
    );
  }

  if (isOutlined) {
    return (
      <>
        <path
          d="M1.7 4.4A1.3 1.3 0 0 1 3 3.1h3l1.35 1.35H13A1.3 1.3 0 0 1 14.3 5.75v6.2A1.3 1.3 0 0 1 13 13.25H3a1.3 1.3 0 0 1-1.3-1.3V4.4Z"
          fill="none"
          stroke={color}
          strokeWidth={1.25}
          strokeLinejoin="round"
        />
        {badge && !isMono ? renderFolderBadgeMark(badge, badgeColor) : null}
      </>
    );
  }

  if (isDuotone) {
    return (
      <>
        <path
          d="M1.7 4.4A1.3 1.3 0 0 1 3 3.1h3l1.35 1.35H13A1.3 1.3 0 0 1 14.3 5.75v6.2A1.3 1.3 0 0 1 13 13.25H3a1.3 1.3 0 0 1-1.3-1.3V4.4Z"
          fill={color}
          fillOpacity={0.22}
          stroke={color}
          strokeWidth={1.2}
          strokeLinejoin="round"
        />
        {badge ? renderFolderBadgeMark(badge, badgeColor) : null}
      </>
    );
  }

  return (
    <>
      <path
        d="M1.5 4.3A1.45 1.45 0 0 1 2.95 2.85h3.05l1.4 1.4h5.65A1.45 1.45 0 0 1 14.5 5.7v6.35A1.45 1.45 0 0 1 13.05 13.5H2.95A1.45 1.45 0 0 1 1.5 12.05V4.3Z"
        fill={color}
      />
      <path
        d="M1.5 6.1h13v5.95A1.45 1.45 0 0 1 13.05 13.5H2.95A1.45 1.45 0 0 1 1.5 12.05V6.1Z"
        fill="#FFFFFF"
        fillOpacity={0.08}
      />
      {badge ? renderFolderBadgeMark(badge, badgeColor) : null}
    </>
  );
}

function renderMonogramTile(color: string, label: string, style: FileIconStyle, textAlignBottom = false) {
  const isOutline = style === "outlined" || style === "minimal";
  const isDuotone = style === "duotone";
  const ink = isOutline || isDuotone ? color : isBrightHex(color) ? "#1F2328" : "#FFFFFF";
  const alignBottomRight = textAlignBottom && label.length <= 2;
  const fontSize = label.length <= 1 ? 8.8 : label.length === 2 ? 7.2 : label.length === 3 ? 5.3 : 4.6;
  const y = alignBottomRight ? 12.1 : 10.2;
  const x = alignBottomRight ? 12.9 : 8;
  const anchor = alignBottomRight ? "end" : "middle";

  return (
    <>
      <rect
        x="1.7"
        y="1.7"
        width="12.6"
        height="12.6"
        rx="2.4"
        fill={isOutline ? "none" : color}
        fillOpacity={isDuotone ? 0.16 : 1}
        stroke={isOutline || isDuotone ? color : "none"}
        strokeWidth={isOutline || isDuotone ? 1.2 : 0}
      />
      <text
        x={x}
        y={y}
        textAnchor={anchor}
        fill={ink}
        fontSize={fontSize}
        fontWeight={800}
        fontFamily="ui-sans-serif, -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', sans-serif"
        letterSpacing={label.length >= 3 ? "-0.35" : "-0.2"}
      >
        {label}
      </text>
    </>
  );
}

export function renderFileGlyph(spec: ResolvedFileIconSpec) {
  if (spec.shapes && spec.shapes.length > 0) {
    return renderCustomShapes(spec.shapes);
  }

  const { glyph, color, secondaryColor, style, folderStyle, label, folderBadge, expanded, isDir } = spec;
  const isOutline = style === "outlined" || style === "minimal";
  const isDuotone = style === "duotone";
  const fillOpt = isOutline ? "none" : color;
  const fillOpacityOpt = isDuotone ? 0.22 : 1;
  const filledInk = contrastInkForHex(color);

  if (isDir || glyph === "folder" || glyph === "folder-open" || glyph === "folder-badge") {
    return renderFolderGlyph(color, expanded || glyph === "folder-open", folderStyle, folderBadge);
  }

  switch (glyph) {
    case "typescript":
      return renderMonogramTile(color, label ?? "TS", style, true);

    case "javascript":
      return renderMonogramTile(color, label ?? "JS", style, true);

    case "badge":
    case "go":
    case "kotlin":
    case "c":
    case "cpp":
    case "csharp":
    case "php":
    case "wasm":
      return renderMonogramTile(color, label ?? glyph.slice(0, 3).toUpperCase(), style, false);

    case "python": {
      const c2 = style === "minimal" ? color : (secondaryColor ?? color);
      if (isOutline) {
        return (
          <>
            <path
              d="M7.9 1.8c-2.6 0-2.5 1.1-2.5 1.1v1.7h2.6v.6H4.1S2 5 2 7.7s1.8 2.6 1.8 2.6h1.1V8.8s-.1-1.8 1.8-1.8h2.6s1.6 0 1.6-1.6V3.3S11.2 1.8 7.9 1.8Z"
              fill="none"
              stroke={color}
              strokeWidth={1.15}
              strokeLinejoin="round"
            />
            <path
              d="M8.1 14.2c2.6 0 2.5-1.1 2.5-1.1v-1.7H8v-.6h3.9S14 11 14 8.3s-1.8-2.6-1.8-2.6h-1.1v1.5s.1 1.8-1.8 1.8H6.7s-1.6 0-1.6 1.6v2.1s-.3 1.5 3 1.5Z"
              fill="none"
              stroke={c2}
              strokeWidth={1.15}
              strokeLinejoin="round"
            />
            <circle cx="6.7" cy="3.4" r="0.55" fill={color} />
            <circle cx="9.3" cy="12.6" r="0.55" fill={c2} />
          </>
        );
      }
      return (
        <>
          <path
            d="M7.9 1.7c-2.7 0-2.55 1.15-2.55 1.15v1.65h2.65v.6H4.1S1.9 4.9 1.9 7.75c0 2.85 1.9 2.75 1.9 2.75h1.15V8.95s-.06-1.9 1.85-1.9h2.7s1.65.03 1.65-1.6V3.3S11.4 1.7 7.9 1.7Zm-1.4.95a.6.6 0 1 1 0 1.2.6.6 0 0 1 0-1.2Z"
            fill={color}
            fillOpacity={fillOpacityOpt}
            stroke={isDuotone ? color : "none"}
            strokeWidth={isDuotone ? 0.9 : 0}
          />
          <path
            d="M8.1 14.3c2.7 0 2.55-1.15 2.55-1.15V11.5H8v-.6h3.9s2.2.2 2.2-2.65c0-2.85-1.9-2.75-1.9-2.75h-1.15v1.55s.06 1.9-1.85 1.9H6.5s-1.65-.03-1.65 1.6v2.15s-.25 1.6 3.25 1.6Zm1.4-.95a.6.6 0 1 1 0-1.2.6.6 0 0 1 0 1.2Z"
            fill={c2}
            fillOpacity={fillOpacityOpt}
            stroke={isDuotone ? c2 : "none"}
            strokeWidth={isDuotone ? 0.9 : 0}
          />
        </>
      );
    }

    case "react":
      return (
        <>
          <circle cx="8" cy="8" r="1.4" fill={color} />
          <ellipse cx="8" cy="8" rx="6.2" ry="2.4" fill="none" stroke={color} strokeWidth={1.15} />
          <ellipse cx="8" cy="8" rx="6.2" ry="2.4" transform="rotate(60 8 8)" fill="none" stroke={color} strokeWidth={1.15} />
          <ellipse cx="8" cy="8" rx="6.2" ry="2.4" transform="rotate(120 8 8)" fill="none" stroke={color} strokeWidth={1.15} />
        </>
      );

    case "html": {
      if (isOutline) {
        return (
          <path
            d="M5.4 4.2 1.8 8l3.6 3.8M10.6 4.2 14.2 8l-3.6 3.8M9 3.4 7 12.6"
            fill="none"
            stroke={color}
            strokeWidth={1.35}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        );
      }
      const mark = isDuotone ? color : filledInk;
      return (
        <>
          <path
            d="M2.5 1.8h11l-1 10.6L8 14.3l-4.5-1.9-1-10.6Z"
            fill={fillOpt}
            fillOpacity={fillOpacityOpt}
            stroke={isDuotone ? color : "none"}
            strokeWidth={isDuotone ? 1.15 : 0}
            strokeLinejoin="round"
          />
          <path
            d="M11 4.6H5.1l.25 2.7h5.4l-.4 3.7-2.35.8-2.35-.8-.15-1.6"
            fill="none"
            stroke={mark}
            strokeWidth={1.25}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      );
    }

    case "css": {
      if (isOutline) {
        return (
          <path
            d="M6.2 2.4 4.8 13.6M11.2 2.4 9.8 13.6M3 5.8h10.4M2.6 10.2h10.4"
            fill="none"
            stroke={color}
            strokeWidth={1.35}
            strokeLinecap="round"
          />
        );
      }
      const mark = isDuotone ? color : filledInk;
      return (
        <>
          <path
            d="M2.5 1.8h11l-1 10.6L8 14.3l-4.5-1.9-1-10.6Z"
            fill={fillOpt}
            fillOpacity={fillOpacityOpt}
            stroke={isDuotone ? color : "none"}
            strokeWidth={isDuotone ? 1.15 : 0}
            strokeLinejoin="round"
          />
          <path
            d="M5 4.7h6l-.35 2.4H6.2m4.3 0-.3 3.4-2.2.8-2.2-.8-.15-1.3"
            fill="none"
            stroke={mark}
            strokeWidth={1.2}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      );
    }

    case "sass":
      return (
        <path
          d="M12.2 4.6c-.4-1.5-2.3-2.3-4.6-1.8-2.2.5-3.8 2-3.5 3.6.3 1.5 2.2 1.8 3.9 2.3 1.7.5 3.3 1 3 2.5-.3 1.6-2.1 2.5-4.3 2.3-1.8-.2-3.1-1-3.3-2.2"
          fill="none"
          stroke={color}
          strokeWidth={1.5}
          strokeLinecap="round"
        />
      );

    case "markdown": {
      const mark = isOutline || isDuotone ? color : filledInk;
      return (
        <>
          <rect
            x="1.5"
            y="3.1"
            width="13"
            height="9.8"
            rx="1.8"
            fill={fillOpt}
            fillOpacity={fillOpacityOpt}
            stroke={isOutline || isDuotone ? color : "none"}
            strokeWidth={isOutline || isDuotone ? 1.2 : 0}
          />
          <path
            d="M3.6 10.6V5.5l2 2.4 2-2.4v5.1M11.3 5.5v4.9m0 0-1.6-1.6m1.6 1.6 1.6-1.6"
            fill="none"
            stroke={mark}
            strokeWidth={1.25}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      );
    }

    case "readme": {
      const mark = isOutline || isDuotone ? color : filledInk;
      return (
        <>
          <circle
            cx="8"
            cy="8"
            r="6.2"
            fill={fillOpt}
            fillOpacity={fillOpacityOpt}
            stroke={isOutline || isDuotone ? color : "none"}
            strokeWidth={isOutline || isDuotone ? 1.25 : 0}
          />
          <circle cx="8" cy="5.1" r="0.85" fill={mark} />
          <path d="M8 7.2v4" stroke={mark} strokeWidth={1.45} strokeLinecap="round" />
        </>
      );
    }

    case "json":
      return (
        <>
          <path
            d="M5.6 2.6c-1.4 0-1.8.8-1.8 2v1.6c0 1-.5 1.8-1.5 1.8 1 0 1.5.8 1.5 1.8v1.6c0 1.2.4 2 1.8 2M10.4 2.6c1.4 0 1.8.8 1.8 2v1.6c0 1 .5 1.8 1.5 1.8-1 0-1.5.8-1.5 1.8v1.6c0 1.2-.4 2-1.8 2"
            fill="none"
            stroke={color}
            strokeWidth={1.45}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="8" cy="6.2" r="0.75" fill={color} />
          <circle cx="8" cy="9.8" r="0.75" fill={color} />
        </>
      );

    case "node": {
      const mark = isOutline || isDuotone ? color : filledInk;
      return (
        <>
          <polygon
            points="8,1.5 13.7,4.75 13.7,11.25 8,14.5 2.3,11.25 2.3,4.75"
            fill={fillOpt}
            fillOpacity={fillOpacityOpt}
            stroke={isOutline || isDuotone ? color : "none"}
            strokeWidth={isOutline || isDuotone ? 1.2 : 0}
            strokeLinejoin="round"
          />
          <path
            d="M6.1 10.5V5.6l3.8 4.9V5.6"
            fill="none"
            stroke={mark}
            strokeWidth={1.25}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      );
    }

    case "rust":
      return (
        <>
          <circle
            cx="8"
            cy="8"
            r="4.3"
            fill={isDuotone ? color : "none"}
            fillOpacity={isDuotone ? 0.18 : 0}
            stroke={color}
            strokeWidth={1.6}
          />
          <path
            d="M8 1.7v1.7M8 12.6v1.7M1.7 8h1.7M12.6 8h1.7M3.5 3.5l1.2 1.2M11.3 11.3l1.2 1.2M12.5 3.5l-1.2 1.2M4.7 11.3l-1.2 1.2"
            stroke={color}
            strokeWidth={1.4}
            strokeLinecap="round"
          />
          <circle cx="8" cy="8" r="1.4" fill={color} />
        </>
      );

    case "shell": {
      const mark = isOutline || isDuotone ? color : filledInk;
      return (
        <>
          <rect
            x="1.6"
            y="2.4"
            width="12.8"
            height="11.2"
            rx="2"
            fill={fillOpt}
            fillOpacity={fillOpacityOpt}
            stroke={isOutline || isDuotone ? color : "none"}
            strokeWidth={isOutline || isDuotone ? 1.2 : 0}
          />
          <path
            d="M4.2 5.7 6.8 8 4.2 10.3M8.2 10.3h3.5"
            fill="none"
            stroke={mark}
            strokeWidth={1.35}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      );
    }

    case "yaml":
      return (
        <>
          <circle cx="3.2" cy="4" r="1.15" fill={color} />
          <path
            d="M6.2 4h7.3M3.2 8h2.2M7.6 8h5.9M5.2 12h2.2M9.4 12h4.1"
            fill="none"
            stroke={color}
            strokeWidth={1.45}
            strokeLinecap="round"
          />
        </>
      );

    case "toml":
      return (
        <>
          <path
            d="M4.5 2.7H2.6v10.6h1.9M11.5 2.7h1.9v10.6h-1.9M5.6 5.5h4.8M8 5.5v5.6"
            fill="none"
            stroke={color}
            strokeWidth={1.35}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      );

    case "git": {
      const mark = isOutline || isDuotone ? color : filledInk;
      return (
        <>
          <rect
            x="3.3"
            y="3.3"
            width="9.4"
            height="9.4"
            rx="1.6"
            transform="rotate(45 8 8)"
            fill={fillOpt}
            fillOpacity={fillOpacityOpt}
            stroke={isOutline || isDuotone ? color : "none"}
            strokeWidth={isOutline || isDuotone ? 1.2 : 0}
          />
          <circle cx="6.6" cy="5.8" r="0.95" fill={mark} />
          <circle cx="6.6" cy="10.4" r="0.95" fill={mark} />
          <circle cx="10.1" cy="8.1" r="0.95" fill={mark} />
          <path d="M6.6 6.7v2.8M7.3 6.3l2.2 1.4" stroke={mark} strokeWidth={1.15} strokeLinecap="round" />
        </>
      );
    }

    case "docker":
      return (
        <>
          <rect x="4.5" y="4.1" width="1.9" height="1.7" rx="0.3" fill={color} />
          <rect x="6.9" y="4.1" width="1.9" height="1.7" rx="0.3" fill={color} />
          <rect x="2.1" y="6.2" width="1.9" height="1.7" rx="0.3" fill={color} />
          <rect x="4.5" y="6.2" width="1.9" height="1.7" rx="0.3" fill={color} />
          <rect x="6.9" y="6.2" width="1.9" height="1.7" rx="0.3" fill={color} />
          <rect x="9.3" y="6.2" width="1.9" height="1.7" rx="0.3" fill={color} />
          <path
            d="M1.6 8.8h10.8c.7-.2 1.4-.9 1.6-1.7.7.4 1 1.2.8 1.9-.2.7-.8 1.1-1.4 1.2-.8 2.1-2.8 3.3-5.8 3.3-3.5 0-5.8-1.8-6-4.7Z"
            fill={isOutline ? "none" : color}
            fillOpacity={fillOpacityOpt}
            stroke={isOutline || isDuotone ? color : "none"}
            strokeWidth={isOutline || isDuotone ? 1.15 : 0}
            strokeLinejoin="round"
          />
        </>
      );

    case "env":
      return (
        <>
          <circle
            cx="5.4"
            cy="6.3"
            r="2.8"
            fill={isDuotone ? color : "none"}
            fillOpacity={isDuotone ? 0.2 : 0}
            stroke={color}
            strokeWidth={1.45}
          />
          <path
            d="M7.6 8.2 13.7 13.7M11.1 11.4l1.5-1.5M12.6 12.7l1.3-1.3"
            fill="none"
            stroke={color}
            strokeWidth={1.45}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      );

    case "lock": {
      const hole = isOutline || isDuotone ? color : filledInk;
      return (
        <>
          <path d="M5.1 7V5.2a2.9 2.9 0 0 1 5.8 0V7" fill="none" stroke={color} strokeWidth={1.45} strokeLinecap="round" />
          <rect
            x="3.1"
            y="7"
            width="9.8"
            height="7.1"
            rx="1.8"
            fill={fillOpt}
            fillOpacity={fillOpacityOpt}
            stroke={isOutline || isDuotone ? color : "none"}
            strokeWidth={isOutline || isDuotone ? 1.25 : 0}
          />
          <circle cx="8" cy="10.4" r="1.05" fill={hole} />
        </>
      );
    }

    case "database":
      return (
        <>
          <ellipse
            cx="8"
            cy="3.9"
            rx="5"
            ry="1.8"
            fill={fillOpt}
            fillOpacity={isDuotone ? 0.3 : 0.9}
            stroke={isOutline || isDuotone ? color : "none"}
            strokeWidth={isOutline || isDuotone ? 1.2 : 0}
          />
          <path
            d="M3 3.9v8.2c0 1 2.24 1.8 5 1.8s5-.8 5-1.8V3.9"
            fill={isDuotone ? color : "none"}
            fillOpacity={isDuotone ? 0.14 : 0}
            stroke={color}
            strokeWidth={1.3}
          />
          <path
            d="M3 8c0 1 2.24 1.8 5 1.8s5-.8 5-1.8"
            fill="none"
            stroke={color}
            strokeWidth={1.25}
          />
        </>
      );

    case "test":
      return (
        <>
          <path
            d="M6.1 2.1h3.8M6.8 2.1v3.7L3.1 12.1a1.2 1.2 0 0 0 1.05 1.8h7.7a1.2 1.2 0 0 0 1.05-1.8L9.2 5.8V2.1"
            fill={isDuotone ? color : "none"}
            fillOpacity={isDuotone ? 0.16 : 0}
            stroke={color}
            strokeWidth={1.3}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M4.8 10.2h6.4l1.1 1.9a.7.7 0 0 1-.6 1.05H4.3a.7.7 0 0 1-.6-1.05l1.1-1.9Z"
            fill={isOutline ? "none" : color}
            fillOpacity={isDuotone ? 0.45 : 0.85}
          />
        </>
      );

    case "svg":
      return (
        <>
          <polygon
            points="8,1.9 14.1,8 8,14.1 1.9,8"
            fill={isDuotone ? color : "none"}
            fillOpacity={isDuotone ? 0.18 : 0}
            stroke={color}
            strokeWidth={1.3}
            strokeLinejoin="round"
          />
          <circle cx="8" cy="8" r="1.7" fill={color} />
          <circle cx="8" cy="2.3" r="1" fill={color} />
          <circle cx="13.7" cy="8" r="1" fill={color} />
          <circle cx="8" cy="13.7" r="1" fill={color} />
          <circle cx="2.3" cy="8" r="1" fill={color} />
        </>
      );

    case "image":
      return (
        <>
          <rect
            x="1.7"
            y="2.4"
            width="12.6"
            height="11.2"
            rx="1.8"
            fill={isDuotone ? color : "none"}
            fillOpacity={isDuotone ? 0.16 : 0}
            stroke={color}
            strokeWidth={1.25}
          />
          <circle cx="5.4" cy="5.8" r="1.25" fill={color} />
          <path
            d="M2.2 12.2 6.2 8.2l2.5 2.4 2.1-2.3 3 3.9"
            fill={isOutline ? "none" : color}
            fillOpacity={isOutline ? 0 : 0.35}
            stroke={color}
            strokeWidth={1.2}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      );

    case "video": {
      const tri = isOutline || isDuotone ? color : filledInk;
      return (
        <>
          <rect
            x="1.6"
            y="2.6"
            width="12.8"
            height="10.8"
            rx="2.1"
            fill={fillOpt}
            fillOpacity={fillOpacityOpt}
            stroke={isOutline || isDuotone ? color : "none"}
            strokeWidth={isOutline || isDuotone ? 1.25 : 0}
          />
          <polygon points="6.5,5.4 11.4,8 6.5,10.6" fill={tri} />
        </>
      );
    }

    case "audio":
      return (
        <>
          <path
            d="M6.4 11.4V4.3l6.4-1.4v7.1"
            fill="none"
            stroke={color}
            strokeWidth={1.4}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="4.7" cy="11.7" r="1.9" fill={isOutline ? "none" : color} stroke={color} strokeWidth={1.2} />
          <circle cx="11.1" cy="10.3" r="1.9" fill={isOutline ? "none" : color} stroke={color} strokeWidth={1.2} />
        </>
      );

    case "pdf": {
      // Both filled and duotone render a solid banner rect (`fill={color}`), so text ink MUST contrast against `color` (never `fill={color}` on `fill={color}`).
      const ink = isOutline ? color : filledInk;
      return (
        <>
          <path
            d="M3.1 1.7h6.5l3.3 3.3v9.3a1 1 0 0 1-1 1H3.1a1 1 0 0 1-1-1V2.7a1 1 0 0 1 1-1Z"
            fill={isDuotone ? color : "none"}
            fillOpacity={isDuotone ? 0.14 : 0}
            stroke={color}
            strokeWidth={1.2}
            strokeLinejoin="round"
          />
          <rect
            x="2.2"
            y="7.4"
            width="11.6"
            height="5.2"
            rx="1"
            fill={isOutline ? "none" : color}
            stroke={isOutline ? color : "none"}
            strokeWidth={isOutline ? 1 : 0}
          />
          <text
            x="8"
            y="11.5"
            textAnchor="middle"
            fill={ink}
            fontSize="4.6"
            fontWeight="800"
            fontFamily="ui-sans-serif, -apple-system, sans-serif"
          >
            PDF
          </text>
        </>
      );
    }

    case "archive":
      return (
        <>
          <rect
            x="2.1"
            y="2.1"
            width="11.8"
            height="11.8"
            rx="2"
            fill={isDuotone ? color : "none"}
            fillOpacity={isDuotone ? 0.18 : 0}
            stroke={color}
            strokeWidth={1.25}
          />
          <path d="M8 2.4v2M8 5.6v1.5M8 8.3v1.5" stroke={color} strokeWidth={1.7} strokeDasharray="1.4 1.2" />
          <rect x="6.5" y="10.2" width="3" height="2.4" rx="0.6" fill={color} />
        </>
      );

    case "vue":
      return (
        <>
          <polygon
            points="1.6,2.6 5.2,2.6 8,7.4 10.8,2.6 14.4,2.6 8,13.8"
            fill={fillOpt}
            fillOpacity={fillOpacityOpt}
            stroke={isOutline || isDuotone ? color : "none"}
            strokeWidth={isOutline || isDuotone ? 1.15 : 0}
            strokeLinejoin="round"
          />
          <polygon points="4.3,2.6 6.4,2.6 8,5.4 9.6,2.6 11.7,2.6 8,9.1" fill={color} fillOpacity={isOutline ? 0.35 : 0.45} />
        </>
      );

    case "svelte":
      return (
        <path
          d="M11.6 3.5c-1-1.3-2.9-1.6-4.3-.7L4.7 4.4c-1.2.8-1.6 2.3-1 3.6.3.6.8 1.1 1.4 1.3-.3.9-.1 1.9.5 2.7 1 1.3 2.9 1.6 4.3.7l2.6-1.6c1.2-.8 1.6-2.3 1-3.6-.3-.6-.8-1.1-1.4-1.3.3-.9.1-1.9-.5-2.7Z"
          fill={isDuotone ? color : "none"}
          fillOpacity={isDuotone ? 0.2 : 0}
          stroke={color}
          strokeWidth={1.35}
          strokeLinejoin="round"
        />
      );

    case "astro":
      return (
        <>
          <path
            d="M4.2 11.1 6.7 2.4h2.6l2.5 8.7-2.4-.9-1.4-4.7-1.4 4.7-2.4.9Z"
            fill={fillOpt}
            fillOpacity={fillOpacityOpt}
            stroke={isOutline || isDuotone ? color : "none"}
            strokeWidth={isOutline || isDuotone ? 1.15 : 0}
            strokeLinejoin="round"
          />
          <path d="M6.4 11.6c.4 1.5 1.3 2.2 2.4 2.2-.3-.8-.1-1.5.5-2.2" fill="none" stroke={color} strokeWidth={1.35} strokeLinecap="round" />
        </>
      );

    case "swift":
      return (
        <path
          d="M13.6 11.3c.7-1.5.4-4-1.8-6.4-.4-.4-1.7-1.5-2.7-2 1.1 1.7 1.4 3.4.9 4.9C7.8 6.4 5.7 4.6 4.1 3.2c1.1 1.9 2.4 3.7 3.9 5.1-1.6-.6-3.4-1.8-4.8-3.3 1.4 2.3 3.6 4.4 6.1 5.4-1.5.9-3.9 1-6.5-.6 2.1 2.7 5.7 3.8 8.7 2.5.8-.3 1.5-.3 2.1.3.4-.5.3-1 0-1.3Z"
          fill={fillOpt}
          fillOpacity={fillOpacityOpt}
          stroke={isOutline || isDuotone ? color : "none"}
          strokeWidth={isOutline || isDuotone ? 1.1 : 0}
          strokeLinejoin="round"
        />
      );

    case "java":
      return (
        <>
          <path d="M5.4 6.8h6.2v3.3a3.1 3.1 0 0 1-6.2 0V6.8Z" fill={isDuotone ? color : "none"} fillOpacity={0.2} stroke={color} strokeWidth={1.3} strokeLinejoin="round" />
          <path d="M11.6 7.5h1.1a1.2 1.2 0 1 1 0 2.4h-1.1M4.2 13.8h8.4M7.2 2.2c-.8 1 .8 1.8 0 2.8M9.8 2.2c-.8 1 .8 1.8 0 2.8" fill="none" stroke={color} strokeWidth={1.25} strokeLinecap="round" />
        </>
      );

    case "ruby":
      return (
        <polygon
          points="4.2,2.4 11.8,2.4 14.3,6 8,13.9 1.7,6"
          fill={fillOpt}
          fillOpacity={fillOpacityOpt}
          stroke={isOutline || isDuotone ? color : "none"}
          strokeWidth={isOutline || isDuotone ? 1.25 : 0}
          strokeLinejoin="round"
        />
      );

    case "lua":
      return (
        <>
          <circle cx="7.4" cy="8.6" r="5" fill={fillOpt} fillOpacity={fillOpacityOpt} stroke={isOutline || isDuotone ? color : "none"} strokeWidth={1.25} />
          <circle cx="9.2" cy="6.8" r="1.4" fill={isOutline || isDuotone ? color : filledInk} />
          <circle cx="13.2" cy="3.2" r="1.2" fill={color} />
        </>
      );

    case "dart":
      return (
        <polygon
          points="3.6,3.6 10.6,2 14.1,5.5 14.1,12.5 10.2,14.1 3.6,12.4 2,10.5 2,5.3"
          fill={fillOpt}
          fillOpacity={fillOpacityOpt}
          stroke={isOutline || isDuotone ? color : "none"}
          strokeWidth={1.2}
          strokeLinejoin="round"
        />
      );

    case "zig":
      return (
        <path
          d="M2.2 4.1h11.6L2.2 11.9h11.6"
          fill="none"
          stroke={color}
          strokeWidth={1.7}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      );

    case "graphql":
      return (
        <>
          <polygon points="8,2.1 13.1,5 13.1,11 8,13.9 2.9,11 2.9,5" fill="none" stroke={color} strokeWidth={1.15} />
          <polygon points="8,2.1 13.1,11 2.9,11" fill="none" stroke={color} strokeWidth={1.1} />
          <circle cx="8" cy="2.1" r="1" fill={color} />
          <circle cx="13.1" cy="5" r="1" fill={color} />
          <circle cx="13.1" cy="11" r="1" fill={color} />
          <circle cx="8" cy="13.9" r="1" fill={color} />
          <circle cx="2.9" cy="11" r="1" fill={color} />
          <circle cx="2.9" cy="5" r="1" fill={color} />
        </>
      );

    case "proto":
      return (
        <>
          <rect x="2.2" y="2.6" width="5.2" height="4.4" rx="1" fill="none" stroke={color} strokeWidth={1.25} />
          <rect x="8.6" y="9" width="5.2" height="4.4" rx="1" fill={isOutline ? "none" : color} fillOpacity={0.25} stroke={color} strokeWidth={1.25} />
          <path d="M7.4 4.8h3.8v4.2M4.8 7v4.2h3.8" fill="none" stroke={color} strokeWidth={1.2} strokeLinecap="round" strokeLinejoin="round" />
        </>
      );

    case "prisma":
      return (
        <path
          d="M8.5 1.8 13.5 11.8 6.9 14.1 2.6 10.6 8.5 1.8Zm0 2.5-1.4 8.2"
          fill={isDuotone ? color : "none"}
          fillOpacity={0.2}
          stroke={color}
          strokeWidth={1.25}
          strokeLinejoin="round"
        />
      );

    case "font":
      return (
        <path
          d="M3.2 13.2 7.8 2.8h.5l4.5 10.4M4.9 9.7h6.2M2.3 13.2h2.2M11.5 13.2h2.2"
          fill="none"
          stroke={color}
          strokeWidth={1.4}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      );

    case "table":
      return (
        <>
          <rect x="1.8" y="2.4" width="12.4" height="11.2" rx="1.6" fill={isDuotone ? color : "none"} fillOpacity={0.14} stroke={color} strokeWidth={1.25} />
          <path d="M1.8 6h12.4M1.8 9.8h12.4M6.2 6v7.6M10.2 6v7.6" fill="none" stroke={color} strokeWidth={1.1} />
        </>
      );

    case "diff":
      return (
        <>
          <rect x="1.8" y="2.1" width="12.4" height="11.8" rx="1.8" fill={isDuotone ? color : "none"} fillOpacity={0.16} stroke={color} strokeWidth={1.25} />
          <path d="M8 4.4v3.4M6.3 6.1h3.4M6.3 10.8h3.4" stroke={color} strokeWidth={1.4} strokeLinecap="round" />
        </>
      );

    case "license":
      return (
        <>
          <circle cx="8" cy="6.2" r="3.6" fill={isDuotone ? color : "none"} fillOpacity={0.2} stroke={color} strokeWidth={1.3} />
          <path d="M6.1 9.3 5.2 14.1 8 12.6l2.8 1.5-.9-4.8" fill="none" stroke={color} strokeWidth={1.25} strokeLinecap="round" strokeLinejoin="round" />
        </>
      );

    case "config":
      return (
        <>
          <circle cx="8" cy="8" r="2.2" fill="none" stroke={color} strokeWidth={1.35} />
          <path
            d="M8 2.1v1.7M8 12.2v1.7M2.1 8h1.7M12.2 8h1.7M3.8 3.8l1.2 1.2M11 11l1.2 1.2M12.2 3.8 11 5M5 11l-1.2 1.2"
            stroke={color}
            strokeWidth={1.45}
            strokeLinecap="round"
          />
        </>
      );

    case "globe":
      return (
        <>
          <circle cx="8" cy="8" r="5.8" fill="none" stroke={color} strokeWidth={1.25} />
          <path d="M2.4 8h11.2M8 2.2c1.8 2 1.8 9.6 0 11.6M8 2.2c-1.8 2-1.8 9.6 0 11.6" fill="none" stroke={color} strokeWidth={1.1} />
        </>
      );

    case "code":
      return (
        <path
          d="M5.4 4.2 1.8 8l3.6 3.8M10.6 4.2 14.2 8l-3.6 3.8M9 3.4 7 12.6"
          fill="none"
          stroke={color}
          strokeWidth={1.35}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      );

    case "file":
    default:
      return (
        <>
          <path
            d="M3.2 1.7h6.3l3.3 3.3v9.3a1 1 0 0 1-1 1H3.2a1 1 0 0 1-1-1V2.7a1 1 0 0 1 1-1Z"
            fill={isDuotone ? color : "none"}
            fillOpacity={0.14}
            stroke={color}
            strokeWidth={1.25}
            strokeLinejoin="round"
          />
          <path d="M9.3 1.8v3.4h3.4M4.8 8.2h6.2M4.8 10.9h4.3" fill="none" stroke={color} strokeWidth={1.15} strokeLinecap="round" strokeLinejoin="round" />
        </>
      );
  }
}

export const FileTypeIcon = memo(function FileTypeIcon({
  name,
  isDir = false,
  expanded = false,
  isPrivate = false,
  size = 15,
  className,
  themeId,
  modeOverride,
}: FileTypeIconProps) {
  const iconState = fileIconThemeStore.use((s) => s);
  const mode = useEffectiveIconMode(modeOverride);

  const spec = useMemo(() => {
    const merged = getMergedFileIconTheme(themeId ?? iconState.activeId, iconState);
    return resolveFileIconSpec(merged, { name, isDir, expanded, mode });
  }, [iconState, themeId, name, isDir, expanded, mode]);

  if (isPrivate) {
    return <Lock size={Math.max(12, size - 1)} className={className ? `file-type-icon is-private ${className}` : "file-type-icon is-private"} aria-hidden="true" />;
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      className={className ? `file-type-icon ${className}` : "file-type-icon"}
      data-icon-key={spec.iconKey}
      data-icon-theme={themeId ?? iconState.activeId}
      aria-hidden="true"
      focusable="false"
    >
      {renderFileGlyph(spec)}
    </svg>
  );
});

/** Sample files rendered inside Icon Theme Store cards and Settings preview strips. */
export const PREVIEW_SAMPLE_ENTRIES = [
  { name: "src", isDir: true, expanded: true, glyph: "folder-badge" as const, folderBadge: "src" as const, colorKey: "folderSrc" as const },
  { name: "app.ts", isDir: false, expanded: false, glyph: "typescript" as const, label: "TS", colorKey: "ts" as const },
  { name: "train.py", isDir: false, expanded: false, glyph: "python" as const, colorKey: "py" as const },
  { name: "build.mjs", isDir: false, expanded: false, glyph: "javascript" as const, label: "MJS", colorKey: "js" as const },
  { name: "index.html", isDir: false, expanded: false, glyph: "html" as const, colorKey: "html" as const },
  { name: "README.md", isDir: false, expanded: false, glyph: "markdown" as const, colorKey: "md" as const },
  { name: "data.json", isDir: false, expanded: false, glyph: "json" as const, colorKey: "json" as const },
] as const;

/** Lightweight store-card preview built directly from `FileIconThemePreviewV1` (works before download). */
export function FileIconThemePreviewGrid({
  preview,
  interactive = false,
  compact = false,
  onClick,
}: {
  preview: FileIconThemePreviewV1;
  interactive?: boolean;
  compact?: boolean;
  onClick?: () => void;
}) {
  const mode = useEffectiveIconMode();
  const inverted = !compact && shouldInvertFileIconPreviewSurface(preview, mode);
  const previewSurface = inverted ? (mode === "light" ? "dark" : "light") : mode;
  const entries = compact ? PREVIEW_SAMPLE_ENTRIES.slice(0, 6) : PREVIEW_SAMPLE_ENTRIES;
  const style: CSSProperties | undefined = interactive ? { cursor: "pointer" } : undefined;
  return (
    <div
      className={`fit-preview${compact ? " is-compact" : ""}${interactive ? " is-clickable" : ""}${inverted ? " is-contrast-inverted" : ""}`}
      data-preview-surface={previewSurface}
      style={style}
      aria-hidden="true"
      onClick={interactive ? onClick : undefined}
    >
      {entries.map((item) => {
        const spec: ResolvedFileIconSpec = {
          iconKey: item.name,
          glyph: item.glyph,
          style: preview.style,
          folderStyle: preview.folderStyle,
          color: preview[item.colorKey],
          ...(item.glyph === "python" ? { secondaryColor: preview.js } : {}),
          ...("label" in item ? { label: item.label } : {}),
          ...("folderBadge" in item ? { folderBadge: item.folderBadge } : {}),
          expanded: item.expanded,
          isDir: item.isDir,
        };
        return (
          <span key={item.name} className="fit-preview-chip">
            <svg width={compact ? 14 : 15} height={compact ? 14 : 15} viewBox="0 0 16 16" className="file-type-icon" focusable="false">
              {renderFileGlyph(spec)}
            </svg>
            {compact ? null : <span className="fit-preview-name mono">{item.name}</span>}
          </span>
        );
      })}
    </div>
  );
}
