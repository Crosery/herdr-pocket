import { View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";

/** Default gallery card cover height (dp), matching 16:10 calm proportion on phones. */
export const MOBILE_COVER_DEFAULT_HEIGHT = 96;
/** Detail page top hero cover height (dp). */
export const MOBILE_COVER_DETAIL_HEIGHT = 132;

const DOT_GRID_ROWS = [0, 1, 2, 3] as const;
const DOT_GRID_COLS = [0, 1, 2, 3, 4, 5, 6, 7, 8] as const;
const AUDIO_WAVE_BARS = [9, 18, 26, 14, 30, 20, 13, 22, 11] as const;
const STICKER_GLYPHS = ["emoticon-happy-outline", "star-four-points-outline", "heart-outline", "flare"] as const;
const ICON_THEME_GLYPHS = [
  "file-code-outline",
  "folder-outline",
  "source-branch",
  "console",
  "database-outline",
  "palette-outline",
] as const;

export type MobileCoverKind = "sdk" | "capability" | "notification" | "workflow" | "theme" | "icon-theme";

export type MobileCoverFamily =
  | "studio"
  | "audio"
  | "diagram"
  | "editorial"
  | "kanban"
  | "window"
  | "theme";

export type MobileCoverVariant =
  | "image"
  | "video"
  | "sticker"
  | "wave"
  | "flowchart"
  | "doc"
  | "translate"
  | "rss"
  | "schedule"
  | "notify"
  | "kanban"
  | "code"
  | "browser"
  | "theme-split"
  | "icon-grid";

export type MobileCoverTone = "rose" | "indigo" | "sky" | "amber" | "slate";
export type MobileCoverBadgeTone = "active" | "warn" | "muted";

export interface MobileCoverPalette {
  dark?: boolean;
  surface: string;
  surface2: string;
  divider: string;
  ink: string;
  muted: string;
  faint?: string;
  primary: string;
  accentText: string;
  warn?: string;
}

export interface MobileCoverSwatchSet {
  page: string;
  surface: string;
  primary: string;
  ink: string;
  accent: string;
}

export interface MobileThemePreviewPair {
  light?: MobileCoverSwatchSet;
  dark?: MobileCoverSwatchSet;
}

export interface MobileCoverSpec {
  pluginId: string;
  kind: MobileCoverKind;
  family: MobileCoverFamily;
  variant: MobileCoverVariant;
  tone: MobileCoverTone;
  backdropLight: string;
  backdropDark: string;
  dotLight: string;
  dotDark: string;
  accentLight: string;
  accentDark: string;
  accentSoftLight: string;
  accentSoftDark: string;
  microIcon: string;
}

interface CoverToneTokens {
  backdropLight: string;
  backdropDark: string;
  dotLight: string;
  dotDark: string;
  accentLight: string;
  accentDark: string;
  accentSoftLight: string;
  accentSoftDark: string;
}

const TONE_TOKENS: Record<MobileCoverTone, CoverToneTokens> = {
  rose: {
    backdropLight: "#FBF4F6",
    backdropDark: "#21191D",
    dotLight: "rgba(190, 24, 93, 0.14)",
    dotDark: "rgba(253, 164, 175, 0.16)",
    accentLight: "#BE185D",
    accentDark: "#FDA4AF",
    accentSoftLight: "rgba(225, 29, 72, 0.12)",
    accentSoftDark: "rgba(244, 63, 94, 0.22)",
  },
  indigo: {
    backdropLight: "#F4F5FC",
    backdropDark: "#191B26",
    dotLight: "rgba(67, 56, 202, 0.14)",
    dotDark: "rgba(165, 180, 252, 0.16)",
    accentLight: "#4338CA",
    accentDark: "#A5B4FC",
    accentSoftLight: "rgba(79, 70, 229, 0.12)",
    accentSoftDark: "rgba(129, 140, 248, 0.22)",
  },
  sky: {
    backdropLight: "#F2F8FC",
    backdropDark: "#161F26",
    dotLight: "rgba(3, 105, 161, 0.14)",
    dotDark: "rgba(125, 211, 252, 0.16)",
    accentLight: "#0369A1",
    accentDark: "#7DD3FC",
    accentSoftLight: "rgba(2, 132, 199, 0.12)",
    accentSoftDark: "rgba(56, 189, 248, 0.22)",
  },
  amber: {
    backdropLight: "#FBF8F1",
    backdropDark: "#221E16",
    dotLight: "rgba(180, 83, 9, 0.14)",
    dotDark: "rgba(252, 211, 77, 0.16)",
    accentLight: "#B45309",
    accentDark: "#FCD34D",
    accentSoftLight: "rgba(217, 119, 6, 0.12)",
    accentSoftDark: "rgba(251, 191, 36, 0.20)",
  },
  slate: {
    backdropLight: "#F5F6F8",
    backdropDark: "#1A1C22",
    dotLight: "rgba(71, 85, 105, 0.15)",
    dotDark: "rgba(203, 213, 225, 0.15)",
    accentLight: "#475569",
    accentDark: "#CBD5E1",
    accentSoftLight: "rgba(100, 116, 139, 0.13)",
    accentSoftDark: "rgba(148, 163, 184, 0.22)",
  },
};

const FALLBACK_LIGHT_SWATCH: MobileCoverSwatchSet = {
  page: "#F8F9FB",
  surface: "#FFFFFF",
  primary: "#E11D48",
  ink: "#18181B",
  accent: "#6366F1",
};

const FALLBACK_DARK_SWATCH: MobileCoverSwatchSet = {
  page: "#111318",
  surface: "#1A1D24",
  primary: "#FDA4AF",
  ink: "#F4F5F8",
  accent: "#A5B4FC",
};

function resolveDarkFlag(p: MobileCoverPalette): boolean {
  if (typeof p.dark === "boolean") return p.dark;
  return /^#[0123]/i.test(p.surface.trim());
}

/**
 * Deterministically maps any official SDK plugin, shared capability pack,
 * notification template, workflow plugin, theme, or icon theme to one of the
 * 7 calm dotted-pastel miniature wireframe cover families.
 */
export function resolveMobileCoverSpec(pluginId: string, kind: MobileCoverKind = "sdk"): MobileCoverSpec {
  const cleanId = pluginId.trim().toLowerCase();

  let resolvedKind: MobileCoverKind = kind;
  let family: MobileCoverFamily = "kanban";
  let variant: MobileCoverVariant = "kanban";
  let tone: MobileCoverTone = "slate";
  let microIcon = "puzzle-outline";

  if (kind === "icon-theme" || cleanId.includes("icon-theme")) {
    resolvedKind = "icon-theme";
    family = "theme";
    variant = "icon-grid";
    tone = "indigo";
    microIcon = "shape-outline";
  } else if (kind === "theme") {
    resolvedKind = "theme";
    family = "theme";
    variant = "theme-split";
    tone = "slate";
    microIcon = "palette-outline";
  } else if (cleanId === "image-gen") {
    family = "studio";
    variant = "image";
    tone = "rose";
    microIcon = "image-outline";
  } else if (cleanId === "video-gen") {
    family = "studio";
    variant = "video";
    tone = "rose";
    microIcon = "movie-open-outline";
  } else if (cleanId === "sticker-studio") {
    family = "studio";
    variant = "sticker";
    tone = "rose";
    microIcon = "sticker-emoji";
  } else if (cleanId === "audio-tts") {
    family = "audio";
    variant = "wave";
    tone = "sky";
    microIcon = "volume-high";
  } else if (cleanId === "diagram-craft") {
    family = "diagram";
    variant = "flowchart";
    tone = "indigo";
    microIcon = "sitemap-outline";
  } else if (cleanId === "doc-digest") {
    family = "editorial";
    variant = "doc";
    tone = "amber";
    microIcon = "file-document-outline";
  } else if (cleanId === "translate-pro") {
    family = "editorial";
    variant = "translate";
    tone = "sky";
    microIcon = "translate";
  } else if (cleanId === "rss-radar") {
    family = "editorial";
    variant = "rss";
    tone = "amber";
    microIcon = "rss";
  } else if (cleanId === "schedule-brief") {
    family = "editorial";
    variant = "schedule";
    tone = "amber";
    microIcon = "calendar-clock-outline";
  } else if (cleanId === "workspace") {
    family = "window";
    variant = "code";
    tone = "slate";
    microIcon = "source-branch";
  } else if (cleanId === "webfetch" || cleanId === "browser" || cleanId === "ai-browser") {
    family = "window";
    variant = "browser";
    tone = "sky";
    microIcon = cleanId === "webfetch" ? "book-open-page-variant-outline" : "web";
  } else if (
    kind === "notification" ||
    cleanId === "webhooks" ||
    cleanId.includes("feishu") ||
    cleanId.includes("dingtalk") ||
    cleanId.includes("wecom") ||
    cleanId.includes("bark") ||
    cleanId.includes("webhook")
  ) {
    resolvedKind = cleanId === "webhooks" ? kind : "notification";
    family = "editorial";
    variant = "notify";
    tone = cleanId.includes("bark")
      ? "rose"
      : cleanId.includes("feishu")
        ? "sky"
        : cleanId.includes("dingtalk")
          ? "indigo"
          : cleanId.includes("wecom")
            ? "slate"
            : "amber";
    microIcon = cleanId === "webhooks" ? "webhook" : "bell-outline";
  } else if (cleanId === "herdr") {
    family = "kanban";
    variant = "kanban";
    tone = "indigo";
    microIcon = "console";
  } else if (cleanId === "uniflo") {
    family = "kanban";
    variant = "kanban";
    tone = "indigo";
    microIcon = "database-search-outline";
  } else if (cleanId === "computer-use") {
    resolvedKind = "capability";
    family = "kanban";
    variant = "kanban";
    tone = "sky";
    microIcon = "monitor";
  } else if (cleanId === "action-chain") {
    resolvedKind = "capability";
    family = "kanban";
    variant = "kanban";
    tone = "indigo";
    microIcon = "lightning-bolt-outline";
  } else if (kind === "workflow" || cleanId.startsWith("agent-workflow") || cleanId.startsWith("workflow")) {
    resolvedKind = "workflow";
    family = "kanban";
    variant = "kanban";
    tone = "indigo";
    microIcon = "shield-check-outline";
  } else {
    family = "kanban";
    variant = "kanban";
    tone = "slate";
    microIcon = "puzzle-outline";
  }

  const tokens = TONE_TOKENS[tone];
  return {
    pluginId: cleanId || "default",
    kind: resolvedKind,
    family,
    variant,
    tone,
    ...tokens,
    microIcon,
  };
}

export interface MobilePluginCoverArtProps {
  pluginId: string;
  kind?: MobileCoverKind;
  palette: MobileCoverPalette;
  height?: number;
  badgeLabel?: string;
  badgeActive?: boolean;
  badgeTone?: MobileCoverBadgeTone;
  themePreview?: MobileThemePreviewPair;
  testID?: string;
}

function DottedBackdrop({ dotColor }: { dotColor: string }) {
  return (
    <View
      pointerEvents="none"
      style={{
        position: "absolute",
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        justifyContent: "space-evenly",
        paddingHorizontal: 10,
        paddingVertical: 8,
      }}
    >
      {DOT_GRID_ROWS.map((row) => (
        <View
          key={row}
          style={{
            flexDirection: "row",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          {DOT_GRID_COLS.map((col) => (
            <View
              key={col}
              style={{
                width: 2,
                height: 2,
                borderRadius: 1,
                backgroundColor: dotColor,
              }}
            />
          ))}
        </View>
      ))}
    </View>
  );
}

function WireframeArtwork({
  spec,
  palette: p,
  isDark,
  accent,
  accentSoft,
  compact,
  themePreview,
}: {
  spec: MobileCoverSpec;
  palette: MobileCoverPalette;
  isDark: boolean;
  accent: string;
  accentSoft: string;
  compact: boolean;
  themePreview?: MobileThemePreviewPair;
}) {
  const cardBg = p.surface;
  const lineSoft = p.divider;
  const barMuted = isDark ? "rgba(244, 245, 248, 0.16)" : "rgba(17, 24, 39, 0.12)";
  const barStrong = isDark ? "rgba(244, 245, 248, 0.30)" : "rgba(17, 24, 39, 0.24)";
  const frameWidth = compact ? 132 : 168;
  const frameHeight = compact ? 64 : 84;

  switch (spec.variant) {
    case "image":
      return (
        <View
          style={{
            width: frameWidth,
            height: frameHeight,
            borderRadius: 9,
            backgroundColor: cardBg,
            borderWidth: 1,
            borderColor: lineSoft,
            padding: 8,
            justifyContent: "space-between",
          }}
        >
          <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
            <View style={{ flexDirection: "row", gap: 4 }}>
              <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: accent }} />
              <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: accentSoft }} />
              <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: lineSoft }} />
            </View>
            <MaterialCommunityIcons name="image-outline" size={12} color={accent} />
          </View>
          <View
            style={{
              flex: 1,
              marginTop: 6,
              borderRadius: 6,
              backgroundColor: accentSoft,
              padding: 6,
              flexDirection: "row",
              alignItems: "flex-end",
              justifyContent: "space-between",
            }}
          >
            <View style={{ width: 14, height: 14, borderRadius: 7, backgroundColor: accent, opacity: 0.72 }} />
            <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 4 }}>
              <View style={{ width: 18, height: 14, borderRadius: 4, backgroundColor: cardBg, opacity: 0.85 }} />
              <View style={{ width: 24, height: 22, borderRadius: 4, backgroundColor: accent, opacity: 0.45 }} />
            </View>
          </View>
        </View>
      );

    case "video":
      return (
        <View
          style={{
            width: frameWidth,
            height: frameHeight,
            borderRadius: 9,
            backgroundColor: cardBg,
            borderWidth: 1,
            borderColor: lineSoft,
            padding: 8,
            justifyContent: "space-between",
          }}
        >
          <View
            style={{
              flex: 1,
              borderRadius: 6,
              backgroundColor: accentSoft,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <View
              style={{
                width: 24,
                height: 24,
                borderRadius: 12,
                backgroundColor: cardBg,
                borderWidth: 1,
                borderColor: lineSoft,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <MaterialCommunityIcons name="play" size={14} color={accent} />
            </View>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5, marginTop: 6 }}>
            <View style={{ width: 22, height: 4, borderRadius: 2, backgroundColor: accent }} />
            <View style={{ flex: 1, height: 4, borderRadius: 2, backgroundColor: barMuted }} />
          </View>
        </View>
      );

    case "sticker":
      return (
        <View
          style={{
            width: compact ? 116 : 146,
            height: frameHeight,
            borderRadius: 9,
            backgroundColor: cardBg,
            borderWidth: 1,
            borderColor: lineSoft,
            padding: 6,
            flexDirection: "row",
            flexWrap: "wrap",
            justifyContent: "space-between",
            alignContent: "space-between",
          }}
        >
          {STICKER_GLYPHS.map((glyph, idx) => (
            <View
              key={glyph}
              style={{
                width: "47%",
                height: "46%",
                borderRadius: 6,
                backgroundColor: idx % 2 === 0 ? accentSoft : p.surface2,
                borderWidth: 1,
                borderColor: lineSoft,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <MaterialCommunityIcons name={glyph as never} size={13} color={idx % 2 === 0 ? accent : p.muted} />
            </View>
          ))}
        </View>
      );

    case "wave":
      return (
        <View
          style={{
            width: frameWidth,
            height: frameHeight,
            borderRadius: 9,
            backgroundColor: cardBg,
            borderWidth: 1,
            borderColor: lineSoft,
            paddingHorizontal: 12,
            paddingVertical: 8,
            justifyContent: "space-between",
          }}
        >
          <View style={{ flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            {AUDIO_WAVE_BARS.map((barH, idx) => (
              <View
                key={idx}
                style={{
                  width: 5,
                  height: compact ? Math.max(6, Math.round(barH * 0.78)) : barH,
                  borderRadius: 3,
                  backgroundColor: idx === 4 || idx === 2 ? accent : accentSoft,
                }}
              />
            ))}
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: accent }} />
            <View style={{ flex: 1, height: 3, borderRadius: 2, backgroundColor: barMuted }} />
          </View>
        </View>
      );

    case "flowchart":
      return (
        <View
          style={{
            width: frameWidth + 8,
            height: frameHeight,
            borderRadius: 9,
            backgroundColor: cardBg,
            borderWidth: 1,
            borderColor: lineSoft,
            paddingHorizontal: 10,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <View
            style={{
              width: 28,
              height: 22,
              borderRadius: 5,
              backgroundColor: p.surface2,
              borderWidth: 1,
              borderColor: lineSoft,
            }}
          />
          <View style={{ flex: 1, height: 1.5, backgroundColor: lineSoft }} />
          <View
            style={{
              width: 34,
              height: 26,
              borderRadius: 6,
              backgroundColor: accentSoft,
              borderWidth: 1,
              borderColor: accent,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <View style={{ width: 14, height: 3, borderRadius: 2, backgroundColor: accent }} />
          </View>
          <View style={{ flex: 1, height: 1.5, backgroundColor: lineSoft }} />
          <View
            style={{
              width: 28,
              height: 22,
              borderRadius: 5,
              backgroundColor: p.surface2,
              borderWidth: 1,
              borderColor: lineSoft,
            }}
          />
        </View>
      );

    case "doc":
      return (
        <View
          style={{
            width: frameWidth,
            height: frameHeight,
            borderRadius: 9,
            backgroundColor: cardBg,
            borderWidth: 1,
            borderColor: lineSoft,
            padding: 9,
            justifyContent: "space-between",
          }}
        >
          <View style={{ height: 7, width: "68%", borderRadius: 3, backgroundColor: accentSoft }} />
          <View style={{ gap: 5 }}>
            <View style={{ height: 4, width: "92%", borderRadius: 2, backgroundColor: barStrong }} />
            <View style={{ height: 4, width: "78%", borderRadius: 2, backgroundColor: barMuted, marginLeft: 8 }} />
            <View style={{ height: 4, width: "66%", borderRadius: 2, backgroundColor: barMuted, marginLeft: 8 }} />
          </View>
        </View>
      );

    case "translate":
      return (
        <View
          style={{
            width: frameWidth + 8,
            height: frameHeight,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
          }}
        >
          <View
            style={{
              flex: 1,
              height: "100%",
              borderRadius: 8,
              backgroundColor: cardBg,
              borderWidth: 1,
              borderColor: lineSoft,
              padding: 7,
              justifyContent: "space-between",
            }}
          >
            <Text style={{ fontSize: 12, fontWeight: "700", color: accent }}>中</Text>
            <View style={{ height: 4, width: "80%", borderRadius: 2, backgroundColor: barMuted }} />
          </View>
          <MaterialCommunityIcons name="swap-horizontal" size={14} color={accent} />
          <View
            style={{
              flex: 1,
              height: "100%",
              borderRadius: 8,
              backgroundColor: cardBg,
              borderWidth: 1,
              borderColor: lineSoft,
              padding: 7,
              justifyContent: "space-between",
            }}
          >
            <Text style={{ fontSize: 11, fontWeight: "700", color: p.ink }}>EN</Text>
            <View style={{ height: 4, width: "74%", borderRadius: 2, backgroundColor: barStrong }} />
          </View>
        </View>
      );

    case "rss":
      return (
        <View style={{ width: frameWidth, height: frameHeight, justifyContent: "space-between", gap: 6 }}>
          {[0, 1].map((idx) => (
            <View
              key={idx}
              style={{
                flex: 1,
                borderRadius: 8,
                backgroundColor: cardBg,
                borderWidth: 1,
                borderColor: lineSoft,
                paddingHorizontal: 9,
                flexDirection: "row",
                alignItems: "center",
                gap: 7,
              }}
            >
              <View
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: 3,
                  backgroundColor: idx === 0 ? accent : barMuted,
                }}
              />
              <View style={{ flex: 1, gap: 4 }}>
                <View style={{ height: 4, width: idx === 0 ? "82%" : "64%", borderRadius: 2, backgroundColor: barStrong }} />
                <View style={{ height: 3, width: idx === 0 ? "54%" : "44%", borderRadius: 2, backgroundColor: barMuted }} />
              </View>
            </View>
          ))}
        </View>
      );

    case "schedule":
      return (
        <View
          style={{
            width: frameWidth + 4,
            height: frameHeight,
            borderRadius: 9,
            backgroundColor: cardBg,
            borderWidth: 1,
            borderColor: lineSoft,
            padding: 8,
            flexDirection: "row",
            gap: 6,
          }}
        >
          {["早", "晚"].map((slot, idx) => (
            <View
              key={slot}
              style={{
                flex: 1,
                borderRadius: 6,
                backgroundColor: idx === 0 ? accentSoft : p.surface2,
                padding: 6,
                justifyContent: "space-between",
              }}
            >
              <Text style={{ fontSize: 10.5, fontWeight: "700", color: idx === 0 ? accent : p.muted }}>{slot}</Text>
              <View style={{ gap: 3 }}>
                <View style={{ height: 3.5, width: "86%", borderRadius: 2, backgroundColor: barStrong }} />
                <View style={{ height: 3.5, width: "62%", borderRadius: 2, backgroundColor: barMuted }} />
              </View>
            </View>
          ))}
        </View>
      );

    case "notify":
      return (
        <View
          style={{
            width: frameWidth + 8,
            height: frameHeight - 4,
            borderRadius: 9,
            backgroundColor: cardBg,
            borderWidth: 1,
            borderColor: lineSoft,
            paddingHorizontal: 10,
            paddingVertical: 8,
            flexDirection: "row",
            alignItems: "center",
            gap: 9,
          }}
        >
          <View
            style={{
              width: 26,
              height: 26,
              borderRadius: 7,
              backgroundColor: accentSoft,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <MaterialCommunityIcons name={spec.microIcon as never} size={14} color={accent} />
          </View>
          <View style={{ flex: 1, gap: 5 }}>
            <View style={{ height: 4.5, width: "74%", borderRadius: 2, backgroundColor: barStrong }} />
            <View style={{ height: 3.5, width: "92%", borderRadius: 2, backgroundColor: barMuted }} />
          </View>
        </View>
      );

    case "code":
      return (
        <View
          style={{
            width: frameWidth + 8,
            height: frameHeight,
            borderRadius: 9,
            backgroundColor: cardBg,
            borderWidth: 1,
            borderColor: lineSoft,
            overflow: "hidden",
          }}
        >
          <View
            style={{
              height: 16,
              paddingHorizontal: 8,
              borderBottomWidth: 1,
              borderBottomColor: lineSoft,
              backgroundColor: p.surface2,
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
            }}
          >
            <View style={{ width: 5, height: 5, borderRadius: 2.5, backgroundColor: accent }} />
            <View style={{ width: 34, height: 4, borderRadius: 2, backgroundColor: barMuted }} />
          </View>
          <View style={{ flex: 1, paddingHorizontal: 10, paddingVertical: 6, justifyContent: "space-between" }}>
            <View style={{ height: 3.5, width: "54%", borderRadius: 2, backgroundColor: accentSoft }} />
            <View style={{ height: 3.5, width: "80%", borderRadius: 2, backgroundColor: barStrong, marginLeft: 10 }} />
            <View style={{ height: 3.5, width: "68%", borderRadius: 2, backgroundColor: barMuted, marginLeft: 10 }} />
            <View style={{ height: 3.5, width: "44%", borderRadius: 2, backgroundColor: barMuted }} />
          </View>
        </View>
      );

    case "browser":
      return (
        <View
          style={{
            width: frameWidth + 8,
            height: frameHeight,
            borderRadius: 9,
            backgroundColor: cardBg,
            borderWidth: 1,
            borderColor: lineSoft,
            overflow: "hidden",
          }}
        >
          <View
            style={{
              height: 17,
              paddingHorizontal: 8,
              borderBottomWidth: 1,
              borderBottomColor: lineSoft,
              backgroundColor: p.surface2,
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
            }}
          >
            <View style={{ width: 5, height: 5, borderRadius: 2.5, backgroundColor: barMuted }} />
            <View style={{ flex: 1, height: 7, borderRadius: 3.5, backgroundColor: cardBg, borderWidth: 1, borderColor: lineSoft }} />
          </View>
          <View style={{ flex: 1, padding: 8, gap: 6 }}>
            <View style={{ height: 10, width: "62%", borderRadius: 3, backgroundColor: accentSoft }} />
            <View style={{ flexDirection: "row", gap: 6, flex: 1 }}>
              <View style={{ flex: 1, borderRadius: 4, backgroundColor: p.surface2 }} />
              <View style={{ flex: 1, borderRadius: 4, backgroundColor: p.surface2 }} />
            </View>
          </View>
        </View>
      );

    case "theme-split": {
      const lightSw = themePreview?.light ?? FALLBACK_LIGHT_SWATCH;
      const darkSw = themePreview?.dark ?? FALLBACK_DARK_SWATCH;
      return (
        <View
          style={{
            width: frameWidth + 24,
            height: frameHeight,
            borderRadius: 9,
            borderWidth: 1,
            borderColor: lineSoft,
            overflow: "hidden",
            flexDirection: "row",
          }}
        >
          {[lightSw, darkSw].map((sw, idx) => (
            <View
              key={idx}
              style={{
                flex: 1,
                backgroundColor: sw.page,
                padding: 7,
                justifyContent: "space-between",
                borderLeftWidth: idx === 1 ? 1 : 0,
                borderLeftColor: lineSoft,
              }}
            >
              <View style={{ borderRadius: 5, backgroundColor: sw.surface, padding: 5, gap: 4 }}>
                <View style={{ height: 4, width: "74%", borderRadius: 2, backgroundColor: sw.ink, opacity: 0.78 }} />
                <View style={{ height: 4, width: "44%", borderRadius: 2, backgroundColor: sw.accent }} />
              </View>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: sw.primary }} />
                <View style={{ width: 22, height: 6, borderRadius: 3, backgroundColor: sw.primary, opacity: 0.85 }} />
              </View>
            </View>
          ))}
        </View>
      );
    }

    case "icon-grid":
      return (
        <View
          style={{
            width: frameWidth,
            height: frameHeight,
            flexDirection: "row",
            flexWrap: "wrap",
            justifyContent: "space-between",
            alignContent: "space-between",
          }}
        >
          {ICON_THEME_GLYPHS.map((glyph, idx) => (
            <View
              key={glyph}
              style={{
                width: "30%",
                height: "45%",
                borderRadius: 7,
                backgroundColor: cardBg,
                borderWidth: 1,
                borderColor: lineSoft,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <MaterialCommunityIcons name={glyph as never} size={13} color={idx === 0 || idx === 4 ? accent : p.muted} />
            </View>
          ))}
        </View>
      );

    case "kanban":
    default:
      return (
        <View
          style={{
            position: "absolute",
            left: "16%",
            right: "16%",
            top: "18%",
            bottom: 0,
            borderTopLeftRadius: 9,
            borderTopRightRadius: 9,
            backgroundColor: cardBg,
            borderWidth: 1,
            borderBottomWidth: 0,
            borderColor: lineSoft,
            paddingHorizontal: 8,
            paddingTop: 8,
            paddingBottom: 6,
            justifyContent: "space-between",
          }}
        >
          <View style={{ flexDirection: "row", gap: 5, flex: 1 }}>
            {[0, 1, 2].map((col) => (
              <View
                key={col}
                style={{
                  flex: 1,
                  borderRadius: 5,
                  backgroundColor: col === 1 ? accentSoft : p.surface2,
                  padding: 4,
                  gap: 4,
                }}
              >
                <View
                  style={{
                    height: 3.5,
                    width: "75%",
                    borderRadius: 2,
                    backgroundColor: col === 1 ? accent : barStrong,
                  }}
                />
                <View style={{ height: 3, width: "55%", borderRadius: 2, backgroundColor: barMuted }} />
              </View>
            ))}
          </View>
          <View style={{ flexDirection: "row", justifyContent: "flex-end", marginTop: 4 }}>
            <MaterialCommunityIcons name={spec.microIcon as never} size={12} color={accent} />
          </View>
        </View>
      );
  }
}

/**
 * Minimalist dotted-pastel miniature wireframe cover (1:1 visual parity with Desktop gallery).
 * Built with lightweight RN View + vector icons (0 external images, 0 emoji, full Light & Dark token harmony).
 */
export function MobilePluginCoverArt({
  pluginId,
  kind = "sdk",
  palette: p,
  height = MOBILE_COVER_DEFAULT_HEIGHT,
  badgeLabel,
  badgeActive = false,
  badgeTone,
  themePreview,
  testID,
}: MobilePluginCoverArtProps) {
  const spec = resolveMobileCoverSpec(pluginId, kind);
  const isDark = resolveDarkFlag(p);
  const backdropColor = isDark ? spec.backdropDark : spec.backdropLight;
  const dotColor = isDark ? spec.dotDark : spec.dotLight;
  const accent = isDark ? spec.accentDark : spec.accentLight;
  const accentSoft = isDark ? spec.accentSoftDark : spec.accentSoftLight;
  const compact = height <= MOBILE_COVER_DEFAULT_HEIGHT;
  const resolvedBadgeTone: MobileCoverBadgeTone = badgeTone ?? (badgeActive ? "active" : "muted");
  const badgeDotColor =
    resolvedBadgeTone === "warn"
      ? (p.warn ?? (isDark ? TONE_TOKENS.amber.accentDark : TONE_TOKENS.amber.accentLight))
      : resolvedBadgeTone === "active"
        ? p.accentText
        : (p.faint ?? p.muted);

  return (
    <View
      testID={testID ?? `mobile-plugin-cover-${spec.pluginId}`}
      accessibilityLabel={`封面 ${spec.family}:${spec.variant}`}
      style={{
        position: "relative",
        width: "100%",
        height,
        backgroundColor: backdropColor,
        borderBottomWidth: 1,
        borderBottomColor: p.divider,
        overflow: "hidden",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <DottedBackdrop dotColor={dotColor} />
      <WireframeArtwork
        spec={spec}
        palette={p}
        isDark={isDark}
        accent={accent}
        accentSoft={accentSoft}
        compact={compact}
        themePreview={themePreview}
      />
      {badgeLabel ? (
        <View
          testID={`mobile-plugin-cover-badge-${spec.pluginId}`}
          style={{
            position: "absolute",
            top: 8,
            left: 8,
            zIndex: 2,
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            height: 20,
            paddingHorizontal: 7,
            borderRadius: 999,
            backgroundColor: p.surface,
            borderWidth: 1,
            borderColor: p.divider,
          }}
        >
          <View
            testID={`mobile-plugin-cover-badge-dot-${spec.pluginId}`}
            style={{
              width: 6,
              height: 6,
              borderRadius: 3,
              backgroundColor: badgeDotColor,
            }}
          />
          <Text style={{ fontSize: 10.5, fontWeight: "600", color: p.ink }}>{badgeLabel}</Text>
        </View>
      ) : null}
    </View>
  );
}
