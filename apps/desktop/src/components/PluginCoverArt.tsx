import type { CSSProperties, ReactNode } from "react";
import type { FileIconThemePreviewV1, ResolvedFileIconSpec } from "@herdr-pocket/protocol";
import type { ThemeMode, ThemePreviewSwatches } from "../lib/themes";
import {
  PREVIEW_SAMPLE_ENTRIES,
  renderFileGlyph,
  shouldInvertFileIconPreviewSurface,
} from "./FileTypeIcon";
import { VendorIcon } from "./MascotAndVendor";
import "../styles/plugin-media.css";

export type PluginCoverTint = "rose" | "indigo" | "sky" | "amber" | "slate";

export type PluginCoverFamily =
  | "image-canvas"
  | "video-canvas"
  | "sticker-sheet"
  | "audio-wave"
  | "whiteboard-flow"
  | "doc-digest"
  | "bilingual-doc"
  | "rss-feed"
  | "schedule-split"
  | "kanban-board"
  | "code-window"
  | "browser-window"
  | "notification-stack";

interface CoverDescriptor {
  family: PluginCoverFamily;
  tint: PluginCoverTint;
  accent: string;
}

const COVER_ACCENTS: Record<PluginCoverTint, string> = {
  rose: "#e11d6d",
  indigo: "#6366f1",
  sky: "#0284c7",
  amber: "#d97706",
  slate: "#64748b",
};

/** Deterministic cover family & pastel tint lookup for every official plugin, extension pack & workflow guard. */
export function resolvePluginCoverDescriptor(pluginId: string, category?: string): CoverDescriptor {
  const id = pluginId.trim().toLowerCase();
  const make = (family: PluginCoverFamily, tint: PluginCoverTint): CoverDescriptor => ({
    family,
    tint,
    accent: COVER_ACCENTS[tint],
  });

  if (id === "image-gen") return make("image-canvas", "rose");
  if (id === "video-gen") return make("video-canvas", "rose");
  if (id === "sticker-studio") return make("sticker-sheet", "rose");
  if (id === "audio-tts") return make("audio-wave", "amber");
  if (id === "diagram-craft") return make("whiteboard-flow", "sky");
  if (id === "doc-digest") return make("doc-digest", "sky");
  if (id === "translate-pro") return make("bilingual-doc", "sky");
  if (id === "rss-radar") return make("rss-feed", "amber");
  if (id === "schedule-brief") return make("schedule-split", "amber");
  if (id === "workspace") return make("code-window", "indigo");
  if (id === "webfetch" || id === "browser" || id === "ai-browser") return make("browser-window", "indigo");
  if (
    id === "herdr" ||
    id === "uniflo" ||
    id === "computer-use" ||
    id === "action-chain" ||
    id.startsWith("hrp-") ||
    id.startsWith("auto-resume") ||
    id.startsWith("sleeping-") ||
    id.startsWith("swarm-") ||
    id.startsWith("quota-")
  ) {
    return make("kanban-board", "indigo");
  }
  if (
    id === "webhooks" ||
    id.includes("feishu") ||
    id.includes("dingtalk") ||
    id.includes("wecom") ||
    id.includes("bark") ||
    id.includes("bot") ||
    id.includes("push") ||
    category === "webhook"
  ) {
    return make("notification-stack", "amber");
  }
  if (category === "media" || category === "creative") return make("image-canvas", "rose");
  if (category === "productivity" || category === "research") return make("doc-digest", "sky");
  if (category === "workflow" || category === "capability") return make("kanban-board", "indigo");
  return make("code-window", "slate");
}

function renderCoverWireframe(family: PluginCoverFamily, pluginId: string, accent: string) {
  switch (family) {
    case "image-canvas":
      return (
        <svg className="mkt-cover-svg" viewBox="0 0 240 150" fill="none" aria-hidden="true">
          <rect
            x="40"
            y="20"
            width="160"
            height="110"
            rx="10"
            fill="var(--surface)"
            stroke="var(--divider)"
            strokeWidth="1.2"
          />
          <line x1="40" y1="40" x2="200" y2="40" stroke="var(--divider)" strokeWidth="1" />
          <circle cx="52" cy="30" r="2.6" fill="var(--divider)" />
          <circle cx="61" cy="30" r="2.6" fill="var(--divider)" />
          <circle cx="70" cy="30" r="2.6" fill="var(--divider)" />
          <rect x="52" y="48" width="136" height="60" rx="6" fill="var(--surface-2)" />
          <circle cx="80" cy="68" r="9" fill={accent} fillOpacity="0.24" />
          <circle cx="80" cy="68" r="4.5" fill={accent} fillOpacity="0.72" />
          <path
            d="M52 102 L94 74 L126 95 L154 78 L188 102 V108 H52 Z"
            fill={accent}
            fillOpacity="0.16"
          />
          <path
            d="M58 100 L94 76 L126 95 L154 80 L182 100"
            stroke={accent}
            strokeOpacity="0.65"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="62" cy="119" r="3.2" fill={accent} fillOpacity="0.8" />
          <circle cx="73" cy="119" r="3.2" fill="#6366f1" fillOpacity="0.55" />
          <circle cx="84" cy="119" r="3.2" fill="#0284c7" fillOpacity="0.55" />
          <rect x="134" y="116" width="54" height="6" rx="3" fill="var(--surface-3)" />
        </svg>
      );

    case "video-canvas":
      return (
        <svg className="mkt-cover-svg" viewBox="0 0 240 150" fill="none" aria-hidden="true">
          <rect
            x="36"
            y="19"
            width="168"
            height="112"
            rx="10"
            fill="var(--surface)"
            stroke="var(--divider)"
            strokeWidth="1.2"
          />
          <rect x="46" y="29" width="148" height="72" rx="6" fill="var(--surface-2)" />
          <path d="M56 41 V36 H61 M184 41 V36 H179 M56 89 V94 H61 M184 89 V94 H179" stroke="var(--faint)" strokeOpacity="0.45" strokeWidth="1.3" strokeLinecap="round" />
          <circle cx="120" cy="65" r="16" fill="var(--surface)" stroke={accent} strokeOpacity="0.45" strokeWidth="1.4" />
          <polygon points="116,58 128,65 116,72" fill={accent} fillOpacity="0.86" />
          <rect x="46" y="111" width="148" height="5" rx="2.5" fill="var(--surface-3)" />
          <rect x="46" y="111" width="68" height="5" rx="2.5" fill={accent} fillOpacity="0.55" />
          <circle cx="114" cy="113.5" r="4" fill={accent} />
          <circle cx="76" cy="113.5" r="2.2" fill="var(--surface)" />
          <circle cx="152" cy="113.5" r="2.2" fill="var(--faint)" fillOpacity="0.5" />
        </svg>
      );

    case "sticker-sheet":
      return (
        <svg className="mkt-cover-svg" viewBox="0 0 240 150" fill="none" aria-hidden="true">
          <rect
            x="44"
            y="18"
            width="152"
            height="114"
            rx="11"
            fill="var(--surface)"
            stroke="var(--divider)"
            strokeWidth="1.2"
          />
          <rect x="56" y="28" width="60" height="44" rx="8" fill="var(--surface-2)" stroke="var(--divider)" strokeWidth="0.9" />
          <circle cx="86" cy="48" r="11" fill={accent} fillOpacity="0.18" />
          <circle cx="82.5" cy="46.5" r="1.4" fill={accent} />
          <circle cx="89.5" cy="46.5" r="1.4" fill={accent} />
          <path d="M82.5 51.5 Q86 55 89.5 51.5" stroke={accent} strokeWidth="1.4" strokeLinecap="round" />
          <rect x="74" y="64" width="24" height="3.5" rx="1.75" fill="var(--divider)" />

          <rect x="124" y="28" width="60" height="44" rx="8" fill="var(--surface-2)" stroke="var(--divider)" strokeWidth="0.9" />
          <path
            d="M154 38 L156.8 44.2 L163.5 45 L158.5 49.4 L159.9 56 L154 52.6 L148.1 56 L149.5 49.4 L144.5 45 L151.2 44.2 Z"
            fill="#6366f1"
            fillOpacity="0.24"
            stroke="#6366f1"
            strokeWidth="1.2"
            strokeLinejoin="round"
          />
          <rect x="142" y="64" width="24" height="3.5" rx="1.75" fill="var(--divider)" />

          <rect x="56" y="79" width="60" height="44" rx="8" fill="var(--surface-2)" stroke="var(--divider)" strokeWidth="0.9" />
          <path
            d="M86 107 C86 107 75 100.5 75 94.5 C75 91.5 77.4 89.2 80.2 89.2 C82.5 89.2 84.4 90.5 86 92.4 C87.6 90.5 89.5 89.2 91.8 89.2 C94.6 89.2 97 91.5 97 94.5 C97 100.5 86 107 86 107 Z"
            fill={accent}
            fillOpacity="0.22"
            stroke={accent}
            strokeWidth="1.2"
          />
          <rect x="74" y="114" width="24" height="3.5" rx="1.75" fill="var(--divider)" />

          <rect x="124" y="79" width="60" height="44" rx="8" fill="var(--surface-2)" stroke="var(--divider)" strokeWidth="0.9" />
          <circle cx="154" cy="99" r="10.5" fill="#0284c7" fillOpacity="0.18" stroke="#0284c7" strokeWidth="1.2" />
          <path d="M149.5 99 L152.8 102.2 L159 95.8" stroke="#0284c7" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          <rect x="142" y="114" width="24" height="3.5" rx="1.75" fill="var(--divider)" />
        </svg>
      );

    case "audio-wave":
      return (
        <svg className="mkt-cover-svg" viewBox="0 0 240 150" fill="none" aria-hidden="true">
          <rect
            x="32"
            y="31"
            width="176"
            height="88"
            rx="12"
            fill="var(--surface)"
            stroke="var(--divider)"
            strokeWidth="1.2"
          />
          <circle cx="62" cy="69" r="14" fill={accent} fillOpacity="0.15" stroke={accent} strokeOpacity="0.45" strokeWidth="1.2" />
          <polygon points="59,63 68,69 59,75" fill={accent} fillOpacity="0.88" />
          {[14, 24, 34, 20, 40, 28, 18, 36, 26, 16, 28, 20, 12].map((h, i) => {
            const x = 90 + i * 8;
            const y = 69 - h / 2;
            const activeBar = i < 7;
            return (
              <rect
                key={x}
                x={x}
                y={y}
                width="4"
                height={h}
                rx="2"
                fill={activeBar ? accent : "var(--divider)"}
                fillOpacity={activeBar ? 0.78 : 0.9}
              />
            );
          })}
          <rect x="48" y="100" width="144" height="4" rx="2" fill="var(--surface-3)" />
          <rect x="48" y="100" width="84" height="4" rx="2" fill={accent} fillOpacity="0.62" />
          <circle cx="132" cy="102" r="3.6" fill={accent} />
        </svg>
      );

    case "whiteboard-flow":
      return (
        <svg className="mkt-cover-svg" viewBox="0 0 240 150" fill="none" aria-hidden="true">
          <rect
            x="32"
            y="22"
            width="176"
            height="106"
            rx="10"
            fill="var(--surface)"
            stroke="var(--divider)"
            strokeWidth="1.2"
          />
          <path d="M84 75 H103" stroke="var(--faint)" strokeOpacity="0.55" strokeWidth="1.4" strokeLinecap="round" />
          <path d="M137 75 C148 75 148 53 158 53" stroke={accent} strokeOpacity="0.7" strokeWidth="1.4" strokeLinecap="round" />
          <path d="M137 75 C148 75 148 97 158 97" stroke="var(--faint)" strokeOpacity="0.55" strokeWidth="1.4" strokeLinecap="round" />

          <rect x="46" y="61" width="38" height="28" rx="6" fill="var(--surface-2)" stroke="var(--divider)" strokeWidth="1.1" />
          <rect x="53" y="72" width="24" height="5" rx="2.5" fill="var(--faint)" fillOpacity="0.45" />

          <rect x="103" y="57" width="34" height="36" rx="8" fill={accent} fillOpacity="0.16" stroke={accent} strokeWidth="1.4" />
          <rect x="111" y="72" width="18" height="5" rx="2.5" fill={accent} fillOpacity="0.85" />

          <rect x="158" y="39" width="38" height="28" rx="6" fill="var(--surface-2)" stroke={accent} strokeOpacity="0.5" strokeWidth="1.1" />
          <rect x="165" y="50" width="24" height="5" rx="2.5" fill={accent} fillOpacity="0.65" />

          <rect x="158" y="83" width="38" height="28" rx="6" fill="var(--surface-2)" stroke="var(--divider)" strokeWidth="1.1" />
          <rect x="165" y="94" width="24" height="5" rx="2.5" fill="var(--faint)" fillOpacity="0.45" />
        </svg>
      );

    case "doc-digest":
      return (
        <svg className="mkt-cover-svg" viewBox="0 0 240 150" fill="none" aria-hidden="true">
          <rect
            x="48"
            y="18"
            width="144"
            height="114"
            rx="10"
            fill="var(--surface)"
            stroke="var(--divider)"
            strokeWidth="1.2"
          />
          <rect x="62" y="32" width="116" height="16" rx="5" fill={accent} fillOpacity="0.15" />
          <rect x="69" y="37.5" width="76" height="5" rx="2.5" fill={accent} fillOpacity="0.78" />
          <rect x="62" y="59" width="10" height="10" rx="3" fill={accent} fillOpacity="0.22" stroke={accent} strokeWidth="1.1" />
          <rect x="79" y="61.5" width="92" height="5" rx="2.5" fill="var(--ink)" fillOpacity="0.28" />
          <rect x="62" y="79" width="10" height="10" rx="3" fill="var(--surface-2)" stroke="var(--divider)" strokeWidth="1.1" />
          <rect x="79" y="81.5" width="78" height="5" rx="2.5" fill="var(--ink)" fillOpacity="0.22" />
          <rect x="62" y="99" width="10" height="10" rx="3" fill="var(--surface-2)" stroke="var(--divider)" strokeWidth="1.1" />
          <rect x="79" y="101.5" width="64" height="5" rx="2.5" fill="var(--ink)" fillOpacity="0.18" />
        </svg>
      );

    case "bilingual-doc":
      return (
        <svg className="mkt-cover-svg" viewBox="0 0 240 150" fill="none" aria-hidden="true">
          <rect
            x="30"
            y="24"
            width="180"
            height="102"
            rx="10"
            fill="var(--surface)"
            stroke="var(--divider)"
            strokeWidth="1.2"
          />
          <line x1="120" y1="24" x2="120" y2="126" stroke="var(--divider)" strokeWidth="1" />
          <text x="46" y="52" fill={accent} fontSize="15" fontWeight="700" fontFamily="var(--font-body)">
            文
          </text>
          <rect x="46" y="64" width="58" height="5" rx="2.5" fill="var(--ink)" fillOpacity="0.26" />
          <rect x="46" y="76" width="46" height="5" rx="2.5" fill="var(--ink)" fillOpacity="0.18" />
          <rect x="46" y="88" width="52" height="5" rx="2.5" fill="var(--ink)" fillOpacity="0.14" />

          <text x="136" y="52" fill="var(--muted)" fontSize="14" fontWeight="700" fontFamily="var(--font-mono)">
            EN
          </text>
          <rect x="136" y="64" width="58" height="5" rx="2.5" fill={accent} fillOpacity="0.45" />
          <rect x="136" y="76" width="48" height="5" rx="2.5" fill={accent} fillOpacity="0.28" />
          <rect x="136" y="88" width="54" height="5" rx="2.5" fill="var(--ink)" fillOpacity="0.16" />

          <circle cx="120" cy="75" r="11" fill="var(--surface)" stroke="var(--divider)" strokeWidth="1.2" />
          <path
            d="M115.5 72.5 H124.5 M122 70 L124.5 72.5 L122 75 M124.5 77.5 H115.5 M118 75 L115.5 77.5 L118 80"
            stroke={accent}
            strokeWidth="1.25"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "rss-feed":
      return (
        <svg className="mkt-cover-svg" viewBox="0 0 240 150" fill="none" aria-hidden="true">
          <rect x="44" y="20" width="152" height="32" rx="8" fill="var(--surface)" stroke="var(--divider)" strokeWidth="1.1" />
          <circle cx="60" cy="36" r="5" fill={accent} fillOpacity="0.22" />
          <circle cx="60" cy="36" r="2.2" fill={accent} />
          <rect x="72" y="30" width="72" height="4.5" rx="2.25" fill="var(--ink)" fillOpacity="0.3" />
          <rect x="72" y="39" width="48" height="3.5" rx="1.75" fill="var(--faint)" fillOpacity="0.4" />
          <path d="M174 39 A6 6 0 0 1 180 33 M174 42 A9 9 0 0 1 183 33" stroke={accent} strokeWidth="1.4" strokeLinecap="round" />

          <rect x="38" y="59" width="164" height="34" rx="8" fill="var(--surface)" stroke={accent} strokeOpacity="0.45" strokeWidth="1.2" />
          <rect x="50" y="69" width="14" height="14" rx="4" fill={accent} fillOpacity="0.18" />
          <rect x="72" y="70" width="90" height="5" rx="2.5" fill="var(--ink)" fillOpacity="0.34" />
          <rect x="72" y="79.5" width="66" height="3.5" rx="1.75" fill="var(--faint)" fillOpacity="0.45" />

          <rect x="44" y="100" width="152" height="30" rx="8" fill="var(--surface)" stroke="var(--divider)" strokeWidth="1.1" />
          <circle cx="60" cy="115" r="4" fill="var(--surface-3)" />
          <rect x="72" y="110" width="80" height="4.5" rx="2.25" fill="var(--ink)" fillOpacity="0.2" />
          <rect x="72" y="118.5" width="54" height="3.5" rx="1.75" fill="var(--faint)" fillOpacity="0.35" />
        </svg>
      );

    case "schedule-split":
      return (
        <svg className="mkt-cover-svg" viewBox="0 0 240 150" fill="none" aria-hidden="true">
          <rect
            x="32"
            y="22"
            width="176"
            height="106"
            rx="10"
            fill="var(--surface)"
            stroke="var(--divider)"
            strokeWidth="1.2"
          />
          <rect x="44" y="34" width="72" height="82" rx="7" fill="var(--surface-2)" stroke="var(--divider)" strokeWidth="0.9" />
          <circle cx="58" cy="48" r="5" fill={accent} fillOpacity="0.72" />
          <rect x="68" y="45.5" width="36" height="4.5" rx="2.25" fill="var(--ink)" fillOpacity="0.3" />
          <rect x="52" y="64" width="54" height="10" rx="4" fill={accent} fillOpacity="0.18" />
          <rect x="52" y="80" width="46" height="6" rx="3" fill="var(--divider)" />
          <rect x="52" y="92" width="52" height="6" rx="3" fill="var(--divider)" />

          <rect x="124" y="34" width="72" height="82" rx="7" fill="var(--surface-2)" stroke="var(--divider)" strokeWidth="0.9" />
          <path d="M141 44 A5 5 0 1 0 146 51 A4 4 0 1 1 141 44 Z" fill="#6366f1" fillOpacity="0.72" />
          <rect x="150" y="45.5" width="36" height="4.5" rx="2.25" fill="var(--ink)" fillOpacity="0.28" />
          <rect x="132" y="64" width="54" height="10" rx="4" fill="#6366f1" fillOpacity="0.18" />
          <rect x="132" y="80" width="48" height="6" rx="3" fill="var(--divider)" />
          <rect x="132" y="92" width="40" height="6" rx="3" fill="var(--divider)" />
        </svg>
      );

    case "kanban-board": {
      const isAction = pluginId === "action-chain";
      const isCu = pluginId === "computer-use";
      return (
        <svg className="mkt-cover-svg" viewBox="0 0 240 150" fill="none" aria-hidden="true">
          <path
            d="M36 150 V34 A10 10 0 0 1 46 24 H194 A10 10 0 0 1 204 34 V150 Z"
            fill="var(--surface)"
            stroke="var(--divider)"
            strokeWidth="1.2"
          />
          <line x1="36" y1="44" x2="204" y2="44" stroke="var(--divider)" strokeWidth="1" />
          <circle cx="48" cy="34" r="2.4" fill="var(--divider)" />
          <circle cx="56" cy="34" r="2.4" fill="var(--divider)" />
          <circle cx="64" cy="34" r="2.4" fill="var(--divider)" />
          <rect x="148" y="31" width="44" height="6" rx="3" fill={accent} fillOpacity="0.22" />

          {[46, 97, 148].map((x, idx) => (
            <g key={x}>
              <rect x={x} y="53" width="46" height="92" rx="6" fill="var(--surface-2)" />
              <rect
                x={x + 6}
                y="60"
                width="20"
                height="4"
                rx="2"
                fill={idx === 1 ? accent : "var(--faint)"}
                fillOpacity={idx === 1 ? 0.75 : 0.45}
              />
              <rect
                x={x + 5}
                y="70"
                width="36"
                height="24"
                rx="4.5"
                fill="var(--surface)"
                stroke={idx === 1 ? accent : "var(--divider)"}
                strokeOpacity={idx === 1 ? 0.45 : 0.9}
                strokeWidth="0.9"
              />
              <rect x={x + 10} y="76" width="24" height="3.5" rx="1.75" fill="var(--ink)" fillOpacity="0.28" />
              <rect x={x + 10} y="83" width="16" height="3" rx="1.5" fill="var(--faint)" fillOpacity="0.35" />
              <rect
                x={x + 5}
                y="99"
                width="36"
                height="24"
                rx="4.5"
                fill="var(--surface)"
                stroke="var(--divider)"
                strokeWidth="0.9"
              />
              <rect x={x + 10} y="105" width="20" height="3.5" rx="1.75" fill="var(--ink)" fillOpacity="0.22" />
              <rect x={x + 10} y="112" width="24" height="3" rx="1.5" fill="var(--faint)" fillOpacity="0.3" />
            </g>
          ))}

          {isCu ? (
            <g>
              <circle cx="176" cy="118" r="11" fill="var(--surface)" stroke={accent} strokeWidth="1.2" />
              <path d="M173 113 L182 119 L177.5 120 L175.5 124 Z" fill={accent} />
            </g>
          ) : isAction ? (
            <g>
              <circle cx="176" cy="118" r="11" fill="var(--surface)" stroke={accent} strokeWidth="1.2" />
              <path d="M177.5 111.5 L172 119 H176 L174.5 124.5 L180 117 H176 Z" fill={accent} />
            </g>
          ) : null}
        </svg>
      );
    }

    case "code-window":
      return (
        <svg className="mkt-cover-svg" viewBox="0 0 240 150" fill="none" aria-hidden="true">
          <rect
            x="32"
            y="21"
            width="176"
            height="108"
            rx="10"
            fill="var(--surface)"
            stroke="var(--divider)"
            strokeWidth="1.2"
          />
          <line x1="32" y1="42" x2="208" y2="42" stroke="var(--divider)" strokeWidth="1" />
          <circle cx="45" cy="31.5" r="2.6" fill="var(--divider)" />
          <circle cx="54" cy="31.5" r="2.6" fill="var(--divider)" />
          <circle cx="63" cy="31.5" r="2.6" fill="var(--divider)" />
          <rect x="78" y="26.5" width="54" height="10" rx="4" fill="var(--surface-2)" />
          <rect x="85" y="30" width="38" height="3.2" rx="1.6" fill="var(--faint)" fillOpacity="0.55" />

          <rect x="46" y="54" width="26" height="5" rx="2.5" fill={accent} fillOpacity="0.7" />
          <rect x="78" y="54" width="66" height="5" rx="2.5" fill="var(--ink)" fillOpacity="0.26" />
          <rect x="58" y="68" width="34" height="5" rx="2.5" fill="#0284c7" fillOpacity="0.55" />
          <rect x="98" y="68" width="76" height="5" rx="2.5" fill="var(--ink)" fillOpacity="0.2" />
          <rect x="58" y="82" width="48" height="5" rx="2.5" fill="var(--ink)" fillOpacity="0.22" />
          <rect x="112" y="82" width="44" height="5" rx="2.5" fill={accent} fillOpacity="0.4" />
          <rect x="58" y="96" width="84" height="5" rx="2.5" fill="var(--ink)" fillOpacity="0.16" />
          <rect x="46" y="110" width="32" height="5" rx="2.5" fill={accent} fillOpacity="0.5" />
        </svg>
      );

    case "browser-window":
      return (
        <svg className="mkt-cover-svg" viewBox="0 0 240 150" fill="none" aria-hidden="true">
          <rect
            x="32"
            y="21"
            width="176"
            height="108"
            rx="10"
            fill="var(--surface)"
            stroke="var(--divider)"
            strokeWidth="1.2"
          />
          <line x1="32" y1="45" x2="208" y2="45" stroke="var(--divider)" strokeWidth="1" />
          <circle cx="44" cy="33" r="2.4" fill="var(--divider)" />
          <circle cx="52" cy="33" r="2.4" fill="var(--divider)" />
          <rect x="64" y="26.5" width="128" height="13" rx="6.5" fill="var(--surface-2)" />
          <circle cx="74" cy="33" r="2.5" fill={accent} fillOpacity="0.7" />
          <rect x="82" y="31.2" width="64" height="3.6" rx="1.8" fill="var(--faint)" fillOpacity="0.5" />

          <rect x="44" y="56" width="88" height="60" rx="6" fill="var(--surface-2)" />
          <rect x="52" y="64" width="72" height="14" rx="4" fill={accent} fillOpacity="0.18" />
          <rect x="52" y="85" width="64" height="4.5" rx="2.25" fill="var(--ink)" fillOpacity="0.25" />
          <rect x="52" y="95" width="50" height="4.5" rx="2.25" fill="var(--ink)" fillOpacity="0.18" />
          <rect x="52" y="105" width="38" height="4.5" rx="2.25" fill="var(--ink)" fillOpacity="0.14" />

          <rect x="140" y="56" width="56" height="27" rx="6" fill="var(--surface-2)" stroke={accent} strokeOpacity="0.4" strokeWidth="1" />
          <rect x="148" y="64" width="38" height="4" rx="2" fill={accent} fillOpacity="0.6" />
          <rect x="148" y="72" width="26" height="3.5" rx="1.75" fill="var(--faint)" fillOpacity="0.45" />

          <rect x="140" y="89" width="56" height="27" rx="6" fill="var(--surface-2)" />
          <rect x="148" y="97" width="34" height="4" rx="2" fill="var(--ink)" fillOpacity="0.22" />
          <rect x="148" y="105" width="24" height="3.5" rx="1.75" fill="var(--faint)" fillOpacity="0.4" />
        </svg>
      );

    case "notification-stack":
      return (
        <svg className="mkt-cover-svg" viewBox="0 0 240 150" fill="none" aria-hidden="true">
          <rect x="44" y="28" width="152" height="42" rx="9" fill="var(--surface)" stroke={accent} strokeOpacity="0.45" strokeWidth="1.2" />
          <circle cx="64" cy="49" r="10" fill={accent} fillOpacity="0.16" />
          <path
            d="M64 43.5 C61.4 43.5 59.5 45.4 59.5 48 V51 L58 52.5 H70 L68.5 51 V48 C68.5 45.4 66.6 43.5 64 43.5 Z"
            stroke={accent}
            strokeWidth="1.25"
            strokeLinejoin="round"
          />
          <rect x="82" y="42" width="70" height="5" rx="2.5" fill="var(--ink)" fillOpacity="0.34" />
          <rect x="82" y="52" width="96" height="4" rx="2" fill="var(--faint)" fillOpacity="0.45" />

          <rect x="52" y="80" width="136" height="40" rx="9" fill="var(--surface)" stroke="var(--divider)" strokeWidth="1.1" />
          <circle cx="70" cy="100" r="8" fill="var(--surface-2)" stroke="var(--divider)" strokeWidth="1" />
          <circle cx="70" cy="100" r="2.6" fill={accent} fillOpacity="0.7" />
          <rect x="86" y="94" width="60" height="4.5" rx="2.25" fill="var(--ink)" fillOpacity="0.24" />
          <rect x="86" y="103.5" width="84" height="3.5" rx="1.75" fill="var(--faint)" fillOpacity="0.38" />
        </svg>
      );
  }
}

export interface PluginCoverArtProps {
  pluginId: string;
  category?: string;
  variant?: "card" | "banner";
  badgeLabel?: string | null;
  badgeTone?: "active" | "warn" | "neutral";
}

export function PluginCoverArt({
  pluginId,
  category,
  variant = "card",
  badgeLabel,
  badgeTone = "active",
}: PluginCoverArtProps) {
  const desc = resolvePluginCoverDescriptor(pluginId, category);
  const style = { "--mkt-cover-accent": desc.accent } as CSSProperties;
  return (
    <div
      className={`mkt-card-cover is-tint-${desc.tint}${variant === "banner" ? " is-banner" : ""}`}
      data-cover-family={desc.family}
      style={style}
    >
      {badgeLabel ? (
        <span className={`mkt-card-installed-dot is-${badgeTone}`} aria-hidden="true">
          <span className="mkt-card-installed-pip" />
          <span>{badgeLabel}</span>
        </span>
      ) : null}
      {renderCoverWireframe(desc.family, pluginId, desc.accent)}
    </div>
  );
}

/** Dual-mode Light + Dark real-palette miniature cover for Color Theme gallery cards. */
export function ThemeCoverArt({
  preview,
  modes,
  defaultMode,
  badgeLabel,
}: {
  preview: Partial<Record<ThemeMode, ThemePreviewSwatches>>;
  modes: ThemeMode[];
  defaultMode: ThemeMode;
  badgeLabel?: string | null;
}) {
  const lightSw = preview.light;
  const darkSw = preview.dark;
  const dual = Boolean(lightSw && darkSw && modes.length >= 2);
  const fallbackSw = preview[defaultMode] ?? lightSw ?? darkSw;
  const accent = fallbackSw?.primary ?? "#6366f1";
  const style = { "--mkt-cover-accent": accent } as CSSProperties;

  const renderMiniWindow = (sw: ThemePreviewSwatches, label: string, x: number, w: number) => (
    <g key={label}>
      <rect x={x} y="20" width={w} height="110" rx="8" fill={sw.page} stroke={sw.ink} strokeOpacity="0.14" strokeWidth="1" />
      <rect x={x + 5} y="26" width={Math.round(w * 0.25)} height="98" rx="4" fill={sw.surface} />
      <rect x={x + 9} y="34" width={Math.round(w * 0.16)} height="4.5" rx="2.2" fill={sw.primary} />
      <rect x={x + 9} y="44" width={Math.round(w * 0.14)} height="3.5" rx="1.75" fill={sw.ink} fillOpacity="0.28" />
      <rect x={x + 9} y="53" width={Math.round(w * 0.15)} height="3.5" rx="1.75" fill={sw.ink} fillOpacity="0.2" />

      <rect
        x={x + Math.round(w * 0.31)}
        y="32"
        width={Math.round(w * 0.62)}
        height="52"
        rx="6"
        fill={sw.surface}
        stroke={sw.ink}
        strokeOpacity="0.1"
        strokeWidth="0.8"
      />
      <rect x={x + Math.round(w * 0.37)} y="41" width={Math.round(w * 0.42)} height="5" rx="2.5" fill={sw.ink} fillOpacity="0.72" />
      <rect x={x + Math.round(w * 0.37)} y="51" width={Math.round(w * 0.3)} height="4" rx="2" fill={sw.ink} fillOpacity="0.34" />
      <rect x={x + Math.round(w * 0.37)} y="64" width={Math.round(w * 0.26)} height="9" rx="4.5" fill={sw.accent} />

      <circle cx={x + Math.round(w * 0.36)} cy="108" r="4.5" fill={sw.page} stroke={sw.ink} strokeOpacity="0.24" strokeWidth="0.9" />
      <circle cx={x + Math.round(w * 0.48)} cy="108" r="4.5" fill={sw.surface} stroke={sw.ink} strokeOpacity="0.24" strokeWidth="0.9" />
      <circle cx={x + Math.round(w * 0.6)} cy="108" r="4.5" fill={sw.primary} />
      <circle cx={x + Math.round(w * 0.72)} cy="108" r="4.5" fill={sw.accent} />
    </g>
  );

  return (
    <div className="mkt-card-cover is-tint-slate" data-cover-family="theme-dual-palette" style={style}>
      {badgeLabel ? (
        <span className="mkt-card-installed-dot is-active" aria-hidden="true">
          <span className="mkt-card-installed-pip" />
          <span>{badgeLabel}</span>
        </span>
      ) : null}
      <svg className="mkt-cover-svg" viewBox="0 0 240 150" fill="none" aria-hidden="true">
        {dual && lightSw && darkSw ? (
          <>
            {renderMiniWindow(lightSw, "light", 16, 100)}
            {renderMiniWindow(darkSw, "dark", 124, 100)}
          </>
        ) : fallbackSw ? (
          renderMiniWindow(fallbackSw, defaultMode, 36, 168)
        ) : null}
      </svg>
    </div>
  );
}

/** Centered 3x2 rounded icon tile showcase cover for Agent & File Icon Themes. */
export function IconThemeCoverArt({
  kind,
  themeId,
  agentHarnesses,
  filePreview,
  appMode = "light",
  badgeLabel,
}: {
  kind: "agent-icon" | "file-icon";
  themeId?: string;
  agentHarnesses?: readonly string[];
  filePreview?: FileIconThemePreviewV1;
  appMode?: ThemeMode;
  badgeLabel?: string | null;
}) {
  const inverted = Boolean(filePreview && shouldInvertFileIconPreviewSurface(filePreview, appMode));
  const tiles: ReactNode[] = [];

  if (kind === "agent-icon" && agentHarnesses) {
    for (const h of agentHarnesses.slice(0, 6)) {
      tiles.push(
        <span key={h} className="mkt-icon-cover-tile">
          <VendorIcon harness={h} isShell={h === "shell"} size={18} themeId={themeId} />
        </span>,
      );
    }
  } else if (kind === "file-icon" && filePreview) {
    for (const item of PREVIEW_SAMPLE_ENTRIES.slice(0, 6)) {
      const spec: ResolvedFileIconSpec = {
        iconKey: item.name,
        glyph: item.glyph,
        style: filePreview.style,
        folderStyle: filePreview.folderStyle,
        color: filePreview[item.colorKey],
        ...(item.glyph === "python" ? { secondaryColor: filePreview.js } : {}),
        ...("label" in item ? { label: item.label } : {}),
        ...("folderBadge" in item ? { folderBadge: item.folderBadge } : {}),
        expanded: item.expanded,
        isDir: item.isDir,
      };
      tiles.push(
        <span key={item.name} className={`mkt-icon-cover-tile${inverted ? " is-inverted" : ""}`}>
          <svg width={18} height={18} viewBox="0 0 16 16" className="file-type-icon" focusable="false" aria-hidden="true">
            {renderFileGlyph(spec)}
          </svg>
        </span>,
      );
    }
  }

  return (
    <div
      className="mkt-card-cover is-tint-slate is-icon-showcase"
      data-cover-family={kind === "agent-icon" ? "agent-icon-grid" : "file-icon-grid"}
      style={{ "--mkt-cover-accent": COVER_ACCENTS.slate } as CSSProperties}
    >
      {badgeLabel ? (
        <span className="mkt-card-installed-dot is-active" aria-hidden="true">
          <span className="mkt-card-installed-pip" />
          <span>{badgeLabel}</span>
        </span>
      ) : null}
      <svg className="mkt-icon-cover-frame-svg" viewBox="0 0 240 150" fill="none" aria-hidden="true">
        <path
          d="M28 24 V18 H34 M212 24 V18 H206 M28 126 V132 H34 M212 126 V132 H206"
          stroke="var(--divider)"
          strokeWidth="1.2"
          strokeLinecap="round"
        />
      </svg>
      <div className={`mkt-icon-cover-grid${inverted ? " is-inverted" : ""}`} aria-hidden="true">
        {tiles}
      </div>
    </div>
  );
}
