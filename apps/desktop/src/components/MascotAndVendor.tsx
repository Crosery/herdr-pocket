import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from "react";
import { assetUrl } from "../lib/bridge";
import type {
  AgentGlyphPath,
  AgentStatus,
  ModelBrandIconSpec,
  SafeSvgShapeV1,
} from "@herdr-pocket/protocol";
import { agentIconThemeStore, resolveActiveAgentIcon } from "../lib/agentIconThemes";
import { settingsStore } from "../lib/store";
import { resolveThemeMode, themeStore } from "../lib/themes";
import { resolveVendor, type VendorLook } from "../lib/vendorLook";

export { resolveVendor, type VendorLook };

export type MascotMood =
  | "hello"
  | "working"
  | "waiting"
  | "sleepy"
  | "yay"
  | "default"
  | "connecting"
  | "thinking"
  | "muted"
  | "speaking"
  | "listening"
  | "idle";

const MOOD_PATH: Record<MascotMood, string> = {
  hello: "mascot/hello.webp",
  working: "mascot/working.webp",
  waiting: "mascot/waiting.webp",
  sleepy: "mascot/sleepy.webp",
  yay: "mascot/yay.webp",
  default: "mascot/default.webp",
  connecting: "call/connecting.webp",
  thinking: "call/thinking.webp",
  muted: "call/muted.webp",
  speaking: "call/speaking.webp",
  listening: "call/listening.webp",
  idle: "call/idle.webp",
};

/** Square portrait art; the other moods are full-body transparent stickers shown whole. */
const PORTRAIT_MOODS = new Set<MascotMood>([
  "default",
  "connecting",
  "thinking",
  "muted",
  "speaking",
  "listening",
  "idle",
]);

/** Returns the asset relative path for a Xiaoyang mascot mood. */
export function mascotAssetPath(mood: MascotMood): string {
  return MOOD_PATH[mood];
}

/** Maps live voice call state into the matching Xiaoyang call portrait mood. */
export function resolveCallMascotMood(state: {
  status: "idle" | "connecting" | "ready";
  assistant: "idle" | "thinking" | "speaking";
  muted: boolean;
}): MascotMood {
  if (state.status === "idle") return "idle";
  if (state.status === "connecting") return "connecting";
  if (state.assistant === "speaking") return "speaking";
  if (state.assistant === "thinking") return "thinking";
  if (state.muted) return "muted";
  return "listening";
}

function readSystemDark(): boolean {
  try {
    return typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-color-scheme: dark)")?.matches);
  } catch {
    return false;
  }
}

function useEffectiveAgentIconMode(override?: "light" | "dark"): "light" | "dark" {
  const pref = settingsStore.use((s) => s.theme);
  const ts = themeStore.use((s) => s);
  const [systemDark, setSystemDark] = useState<boolean>(readSystemDark);

  useEffect(() => {
    if (override || typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => setSystemDark(Boolean(mq.matches));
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
  }, [override]);

  if (override) return override;
  const requested = pref === "dark" ? "dark" : pref === "light" ? "light" : systemDark ? "dark" : "light";
  return resolveThemeMode(requested, ts);
}

function renderSafeShapes(shapes: readonly SafeSvgShapeV1[], fallbackColor: string, size: number) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      style={{ width: size, height: size, display: "block", flexShrink: 0 }}
      aria-hidden="true"
    >
      {shapes.map((sh, i) => {
        const common = {
          fill: sh.fill === "currentColor" ? fallbackColor : (sh.fill ?? (sh.stroke ? "none" : fallbackColor)),
          stroke: sh.stroke === "currentColor" ? fallbackColor : sh.stroke,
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
      })}
    </svg>
  );
}

function renderOfficialSpec(spec: ModelBrandIconSpec, uid: string, color: string, size: number) {
  const rootFill = spec.defaultFill === "currentColor" ? color : (spec.defaultFill ?? "none");
  return (
    <svg
      width={size}
      height={size}
      viewBox={spec.viewBox}
      fill={rootFill}
      fillRule={spec.defaultFillRule as "evenodd" | "nonzero" | undefined}
      style={{ width: size, height: size, color, display: "block", flexShrink: 0 }}
      aria-hidden="true"
    >
      {spec.gradients?.length ? (
        <defs>
          {spec.gradients.map((g) => (
            <linearGradient
              key={g.localId}
              id={`${uid}-${g.localId}`}
              x1={g.x1}
              y1={g.y1}
              x2={g.x2}
              y2={g.y2}
              gradientUnits={g.gradientUnits as "userSpaceOnUse" | "objectBoundingBox" | undefined}
            >
              {g.stops.map((s, idx) => (
                <stop key={idx} offset={s.offset} stopColor={s.color} stopOpacity={s.opacity} />
              ))}
            </linearGradient>
          ))}
        </defs>
      ) : null}
      {spec.elements.map((el, idx) => {
        const rawFill = el.fill === "currentColor" ? color : el.fill;
        const fill = el.fillGradient ? `url(#${uid}-${el.fillGradient})` : rawFill;
        if (el.tag === "path") {
          return (
            <path
              key={idx}
              d={el.d}
              fill={fill}
              fillRule={el.fillRule as "evenodd" | "nonzero" | undefined}
              clipRule={el.clipRule as "evenodd" | "nonzero" | undefined}
              fillOpacity={el.fillOpacity}
            />
          );
        }
        if (el.tag === "circle") {
          return <circle key={idx} cx={el.cx} cy={el.cy} r={el.r} fill={fill} fillOpacity={el.fillOpacity} />;
        }
        return (
          <ellipse
            key={idx}
            cx={el.cx}
            cy={el.cy}
            rx={el.rx}
            ry={el.ry}
            fill={fill}
            fillOpacity={el.fillOpacity}
          />
        );
      })}
    </svg>
  );
}

function renderGlyphPaths(paths: readonly AgentGlyphPath[], color: string, size: number) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={color}
      style={{ width: size, height: size, display: "block", flexShrink: 0 }}
      aria-hidden="true"
    >
      {paths.map((g, idx) => (
        <path
          key={idx}
          d={g.d}
          fillRule={g.fillRule ?? "evenodd"}
          clipRule={g.clipRule}
          opacity={g.opacity}
          transform={g.transform}
        />
      ))}
    </svg>
  );
}

function monogramFontSize(text: string, boxSize: number): number {
  const len = text.length;
  if (len >= 3) return Math.max(7, Math.round(boxSize * 0.36));
  if (len === 2) return Math.max(8, Math.round(boxSize * 0.44));
  return Math.max(9, Math.round(boxSize * 0.56));
}

export function XiaoyangOrb({
  mood = "hello",
  size = 76,
  alt = "小羊",
  onClick,
}: {
  mood?: MascotMood;
  size?: number;
  alt?: string;
  onClick?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [bounced, setBounced] = useState(false);

  const handleClick = () => {
    ref.current?.animate?.(
      [
        { transform: "scale(0.9) rotate(-4deg)" },
        { transform: "scale(1.04) rotate(2deg)" },
        { transform: "scale(1) rotate(0deg)" },
      ],
      { duration: 420, easing: "cubic-bezier(0.34, 1.56, 0.64, 1)" },
    );
    setBounced((v) => !v);
    onClick?.();
  };

  return (
    <div
      ref={ref}
      className={PORTRAIT_MOODS.has(mood) ? "xiaoyang-orb portrait" : "xiaoyang-orb"}
      style={{ width: size, height: size, ["--orb-img" as string]: size < 44 ? "58%" : "62%" }}
      onClick={handleClick}
      role={onClick ? "button" : undefined}
      title={bounced ? "小羊：我在认真盯着呢" : "点一下和小羊打招呼"}
    >
      <div className="ring-outer" />
      <div className="ring-inner" />
      <img src={assetUrl(MOOD_PATH[mood])} alt={alt} />
    </div>
  );
}

export function VendorAvatar({
  harness,
  isShell,
  dark,
  size = 44,
  themeId,
}: {
  harness: string;
  isShell: boolean;
  dark?: boolean;
  size?: number;
  themeId?: string;
}) {
  const uid = useId().replace(/:/g, "");
  const iconState = agentIconThemeStore.use((s) => s);
  const mode = useEffectiveAgentIconMode(dark === undefined ? undefined : dark ? "dark" : "light");
  const spec = useMemo(
    () => resolveActiveAgentIcon({ harness, isShell, mode, themeId }, iconState),
    [harness, isShell, mode, themeId, iconState],
  );

  const isSticker = spec.renderMode === "sticker" && Boolean(spec.sticker);
  const isTinted = spec.renderMode === "tinted-badge";
  const isMonogram = spec.renderMode === "monogram";
  const borderRadius = isSticker || spec.container === "circle" ? "50%" : Math.max(8, Math.round(size * 0.28));
  const glyphSize = Math.max(12, Math.round(size * (spec.renderMode === "official-color" ? 0.62 : 0.56)));

  const boxStyle: CSSProperties = {
    width: size,
    height: size,
    borderRadius,
    background: isSticker || isTinted ? (spec.bg ?? "var(--surface-2)") : "var(--surface-2)",
    border: isSticker || isTinted ? "none" : "1px solid var(--divider)",
    display: "grid",
    placeItems: "center",
    flexShrink: 0,
    overflow: "hidden",
    color: "var(--ink)",
  };

  return (
    <div
      className={`vendor-avatar is-mode-${spec.renderMode}`}
      data-agent-icon-theme={spec.themeId}
      data-agent-harness={spec.harnessId}
      style={boxStyle}
      title={spec.label}
    >
      {isSticker && spec.sticker ? (
        <img
          src={assetUrl(spec.sticker)}
          alt={spec.label}
          style={{ width: size, height: size, objectFit: "cover", display: "block" }}
        />
      ) : isMonogram ? (
        <span
          className="mono"
          style={{
            fontWeight: 750,
            fontSize: monogramFontSize(spec.monogram, size),
            lineHeight: 1,
            color: "var(--ink)",
            whiteSpace: "nowrap",
            letterSpacing: spec.monogram.length >= 2 ? "-0.04em" : undefined,
          }}
        >
          {spec.monogram}
        </span>
      ) : spec.customShapes ? (
        renderSafeShapes(spec.customShapes, spec.color, glyphSize)
      ) : spec.officialColorSpec ? (
        renderOfficialSpec(spec.officialColorSpec, uid, spec.color, glyphSize)
      ) : (
        renderGlyphPaths(spec.glyphPaths, spec.color, glyphSize)
      )}
    </div>
  );
}

/**
 * Unified list/tab/picker Agent Icon at 11-24px+, driven live by `agentIconThemeStore`.
 * Keeps a stable outer `<span>` container across theme switches so icons never flicker or shift layout.
 */
export function VendorIcon({
  harness,
  isShell,
  size = 16,
  themeId,
  modeOverride,
}: {
  harness: string;
  isShell: boolean;
  size?: number;
  themeId?: string;
  modeOverride?: "light" | "dark";
}) {
  const uid = useId().replace(/:/g, "");
  const iconState = agentIconThemeStore.use((s) => s);
  const mode = useEffectiveAgentIconMode(modeOverride);
  const spec = useMemo(
    () => resolveActiveAgentIcon({ harness, isShell, mode, themeId }, iconState),
    [harness, isShell, mode, themeId, iconState],
  );

  const isSticker = spec.renderMode === "sticker" && Boolean(spec.sticker);
  const isTinted = spec.renderMode === "tinted-badge";
  const isMonogram = spec.renderMode === "monogram";
  const innerGlyphSize = isTinted ? Math.max(8, Math.round(size * 0.68)) : size;

  const wrapperStyle: CSSProperties = {
    width: size,
    height: size,
    ...(isTinted
      ? {
          background: spec.bg,
          borderRadius: Math.max(4, Math.round(size * 0.28)),
        }
      : isMonogram
        ? {
            background: "var(--surface-2)",
            border: "1px solid var(--divider)",
            borderRadius: Math.max(4, Math.round(size * 0.26)),
            color: "var(--ink)",
          }
        : isSticker
          ? { borderRadius: "50%" }
          : {}),
  };

  return (
    <span
      className={`vendor-icon is-mode-${spec.renderMode}${isMonogram ? " glyph" : ""}`}
      data-agent-icon-theme={spec.themeId}
      data-agent-harness={spec.harnessId}
      title={spec.label}
      style={wrapperStyle}
    >
      {isSticker && spec.sticker ? (
        <img
          src={assetUrl(spec.sticker)}
          alt=""
          width={size}
          height={size}
          style={{ width: size, height: size, objectFit: "contain", borderRadius: "50%", display: "block" }}
        />
      ) : isMonogram ? (
        <span
          className="mono"
          style={{
            fontSize: monogramFontSize(spec.monogram, size),
            fontWeight: 750,
            lineHeight: 1,
            whiteSpace: "nowrap",
            letterSpacing: spec.monogram.length >= 2 ? "-0.04em" : undefined,
          }}
        >
          {spec.monogram}
        </span>
      ) : spec.customShapes ? (
        renderSafeShapes(spec.customShapes, spec.color, innerGlyphSize)
      ) : spec.officialColorSpec ? (
        renderOfficialSpec(spec.officialColorSpec, uid, spec.color, innerGlyphSize)
      ) : (
        renderGlyphPaths(spec.glyphPaths, spec.color, innerGlyphSize)
      )}
    </span>
  );
}

export function statusTone(s: AgentStatus): "pink" | "lav" | "mint" | "blush" | "neutral" {
  switch (s) {
    case "blocked":
      return "blush";
    case "working":
      return "pink";
    case "done":
      return "mint";
    case "idle":
      return "neutral";
    default:
      return "lav";
  }
}
