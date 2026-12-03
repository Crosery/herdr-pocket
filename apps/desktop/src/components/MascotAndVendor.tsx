import { useRef, useState } from "react";
import { assetUrl } from "../lib/bridge";
import type { AgentStatus } from "@herdr-pocket/protocol";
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
}: {
  harness: string;
  isShell: boolean;
  dark?: boolean;
  size?: number;
}) {
  const look = resolveVendor(harness, isShell);
  const bg = dark ? look.darkBg : look.bg;
  return (
    <div
      style={{
        width: size,
        height: size,
        borderRadius: "50%",
        background: bg,
        display: "grid",
        placeItems: "center",
        flexShrink: 0,
        overflow: "hidden",
      }}
      title={look.label}
    >
      {look.sticker ? (
        <img src={assetUrl(look.sticker)} alt={look.label} style={{ width: size, height: size, objectFit: "cover" }} />
      ) : (
        <span style={{ fontWeight: 800, fontSize: Math.round(size * 0.4), color: dark ? "#F3EDF7" : "#4A3B5C" }}>
          {look.glyph}
        </span>
      )}
    </div>
  );
}

/** The harness sticker at list size (14-18px), without the avatar's circle. */
export function VendorIcon({ harness, isShell, size = 16 }: { harness: string; isShell: boolean; size?: number }) {
  const look = resolveVendor(harness, isShell);
  return look.sticker ? (
    <img className="vendor-icon" src={assetUrl(look.sticker)} alt="" title={look.label} width={size} height={size} style={{ width: size, height: size, objectFit: "contain", flexShrink: 0 }} />
  ) : (
    <span className="vendor-icon glyph" title={look.label} style={{ width: size, height: size, fontSize: Math.round(size * 0.62), background: look.bg }}>
      {look.glyph}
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
