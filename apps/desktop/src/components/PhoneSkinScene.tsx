/**
 * Shared interactive miniature & 1:1 studio smartphone showcase (`PhoneSkinScene`).
 *
 * Single source of truth rendered by BOTH `PhoneSkinGallery` (Marketplace) and
 * `PhoneDressUpStudio` (in-phone Dress-Up tab & 1:1 modal studio).
 *
 * Privacy & Safety Guarantees:
 * - Zero connection to live inbox stores or real user messages.
 * - Uses curated local sample threads, local companion artwork via `assetUrl()`,
 *   and pure inline SVG geometric wallpaper / attachment / charm layers.
 */
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { BellRing, Columns2, Moon, Radio, Sun } from "lucide-react";
import { assetUrl } from "../lib/bridge";
import {
  buildPhoneSkinCssVars,
  type PhoneCharmId,
  type PhoneSkinCustomization,
  type PhoneSkinDefinition,
  type PhoneWallpaperId,
} from "../lib/phoneSkinStore";
import { SocialBrandIcon, type SocialBrandId } from "./SocialBrandIcons";
import "../styles/phone-skin-gallery.css";

interface SampleMessage {
  id: string;
  role: "external" | "assistant" | "owner";
  sender: string;
  text: string;
  shortText: string;
  time: string;
  hasCard?: boolean;
}

interface SampleThreadSpec {
  channel: SocialBrandId;
  channelName: string;
  title: string;
  cardTag: string;
  cardLabel: string;
  unread: number;
  messages: readonly SampleMessage[];
  incomingPing: {
    islandText: string;
    sender: string;
    text: string;
    time: string;
  };
}

const SAMPLE_THREADS: readonly SampleThreadSpec[] = [
  {
    channel: "feishu",
    channelName: "飞书",
    title: "版本发布同步",
    cardTag: "SPEC-04",
    cardLabel: "架构与动效检查表",
    unread: 2,
    messages: [
      {
        id: "f1",
        role: "external",
        sender: "林川",
        text: "今晚候选包的清单对齐了，帮我过一下摘要？",
        shortText: "清单已对齐",
        time: "09:38",
        hasCard: true,
      },
      {
        id: "f2",
        role: "assistant",
        sender: "助理",
        text: "已整理 3 条关键结论并回传群内，全部绿灯。",
        shortText: "已整理并回传",
        time: "09:39",
      },
      {
        id: "f3",
        role: "owner",
        sender: "我",
        text: "稳，按这个节奏推进。",
        shortText: "按计划推进",
        time: "09:40",
      },
    ],
    incomingPing: {
      islandText: "飞书 · 林川发来新消息",
      sender: "林川",
      text: "实机验收全绿，十点准时发版！",
      time: "09:41",
    },
  },
  {
    channel: "wechat",
    channelName: "微信",
    title: "周末露营小队",
    cardTag: "CAMP-02",
    cardLabel: "营地气象与装备单",
    unread: 1,
    messages: [
      {
        id: "w1",
        role: "external",
        sender: "陈溪",
        text: "周五傍晚出发，天幕和灯串我这边带齐。",
        shortText: "周五傍晚出发",
        time: "09:22",
        hasCard: true,
      },
      {
        id: "w2",
        role: "assistant",
        sender: "助理",
        text: "已查天气晴转多云，出发提醒写入明晚日程。",
        shortText: "天气与日程已备好",
        time: "09:24",
      },
      {
        id: "w3",
        role: "owner",
        sender: "我",
        text: "贴心，路上我带热茶。",
        shortText: "路上带热茶",
        time: "09:26",
      },
    ],
    incomingPing: {
      islandText: "微信 · 陈溪发来新消息",
      sender: "陈溪",
      text: "刚补了手冲滤杯，周六清晨开泡！",
      time: "09:41",
    },
  },
  {
    channel: "wecom",
    channelName: "企微",
    title: "视觉走查室",
    cardTag: "UI-09",
    cardLabel: "双主题对比度核验",
    unread: 3,
    messages: [
      {
        id: "c1",
        role: "external",
        sender: "苏禾",
        text: "浅色和深色双套切图刚更新，帮忙复核下。",
        shortText: "双套切图已更新",
        time: "09:15",
        hasCard: true,
      },
      {
        id: "c2",
        role: "assistant",
        sender: "助理",
        text: "已逐项核对文字与气泡对比度，全部达标。",
        shortText: "对比度全部达标",
        time: "09:17",
      },
      {
        id: "c3",
        role: "owner",
        sender: "我",
        text: "收到，质感很利落。",
        shortText: "质感很利落",
        time: "09:18",
      },
    ],
    incomingPing: {
      islandText: "企微 · 苏禾发来新消息",
      sender: "苏禾",
      text: "倒角高光和挂件比例也定稿啦！",
      time: "09:41",
    },
  },
];

const DOCK_CHANNELS: readonly SocialBrandId[] = ["feishu", "wechat", "wecom", "dingtalk"];

/** Subtle pure-SVG geometric wallpaper layer (rendered at <= 7% opacity so text contrast never drops). */
export const PhoneWallpaperLayer = memo(function PhoneWallpaperLayer({
  wallpaper,
  className = "psg-wallpaper-svg",
}: {
  wallpaper: PhoneWallpaperId;
  className?: string;
}) {
  const patId = useId().replace(/:/g, "");
  switch (wallpaper) {
    case "cloud-arc":
      return (
        <svg className={className} viewBox="0 0 180 320" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
          <circle cx="152" cy="54" r="78" fill="none" stroke="currentColor" strokeWidth="1.2" />
          <circle cx="152" cy="54" r="52" fill="none" stroke="currentColor" strokeWidth="0.9" strokeDasharray="4 4" />
          <circle cx="26" cy="248" r="84" fill="none" stroke="currentColor" strokeWidth="1.1" />
          <path d="M16 142 H164 M144 132 V152" stroke="currentColor" strokeWidth="0.8" />
          <path d="M24 88 H52 M38 74 V102" stroke="currentColor" strokeWidth="0.8" />
        </svg>
      );
    case "kite-grid":
      return (
        <svg className={className} viewBox="0 0 180 320" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
          <defs>
            <pattern id={`kg-${patId}`} width="32" height="32" patternUnits="userSpaceOnUse">
              <path d="M16 0 L32 16 L16 32 L0 16 Z" fill="none" stroke="currentColor" strokeWidth="0.9" />
              <circle cx="16" cy="16" r="1.4" fill="currentColor" />
            </pattern>
          </defs>
          <rect width="180" height="320" fill={`url(#kg-${patId})`} />
        </svg>
      );
    case "carbon-diagonal":
      return (
        <svg className={className} viewBox="0 0 180 320" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
          <defs>
            <pattern id={`cd-${patId}`} width="16" height="16" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <line x1="0" y1="0" x2="0" y2="16" stroke="currentColor" strokeWidth="2.2" />
              <line x1="8" y1="0" x2="8" y2="16" stroke="currentColor" strokeWidth="0.8" strokeDasharray="3 3" />
            </pattern>
          </defs>
          <rect width="180" height="320" fill={`url(#cd-${patId})`} />
        </svg>
      );
    case "ivory-filigree":
      return (
        <svg className={className} viewBox="0 0 180 320" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
          <rect x="12" y="16" width="156" height="288" rx="18" fill="none" stroke="currentColor" strokeWidth="1" />
          <rect x="20" y="24" width="140" height="272" rx="14" fill="none" stroke="currentColor" strokeWidth="0.7" strokeDasharray="6 4" />
          <path d="M90 66 L108 84 L90 102 L72 84 Z" fill="none" stroke="currentColor" strokeWidth="1" />
          <path d="M90 218 L108 236 L90 254 L72 236 Z" fill="none" stroke="currentColor" strokeWidth="1" />
          <line x1="90" y1="102" x2="90" y2="218" stroke="currentColor" strokeWidth="0.7" />
        </svg>
      );
    case "glacier-prism":
      return (
        <svg className={className} viewBox="0 0 180 320" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
          <polygon points="90,14 166,112 90,190 14,112" fill="none" stroke="currentColor" strokeWidth="1" />
          <polygon points="90,126 168,224 90,304 12,224" fill="none" stroke="currentColor" strokeWidth="0.9" />
          <line x1="14" y1="112" x2="166" y2="112" stroke="currentColor" strokeWidth="0.8" />
          <line x1="90" y1="14" x2="90" y2="304" stroke="currentColor" strokeWidth="0.7" strokeDasharray="3 4" />
        </svg>
      );
  }
});

/** Crisp machined hardware corner charm rendered once on the phone chassis lug. */
export const PhoneCharmHardware = memo(function PhoneCharmHardware({
  charm,
  size = "card",
  standalone = false,
}: {
  charm: PhoneCharmId;
  size?: "card" | "stage";
  standalone?: boolean;
}) {
  if (charm === "none") {
    if (!standalone) return null;
    return (
      <svg className="psg-charm-glyph" viewBox="0 0 28 28" fill="none" aria-hidden="true">
        <circle cx="14" cy="14" r="9" stroke="currentColor" strokeWidth="1.6" strokeDasharray="3 3" opacity="0.6" />
        <line x1="8" y1="20" x2="20" y2="8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" opacity="0.7" />
      </svg>
    );
  }

  const glyph = (() => {
    switch (charm) {
      case "star-tag":
        return (
          <svg className="psg-charm-glyph" viewBox="0 0 28 28" fill="none" aria-hidden="true">
            <circle cx="14" cy="5.5" r="2.2" stroke="currentColor" strokeWidth="1.6" />
            <path
              d="M14 8.5 L16.2 14.3 L22 16.5 L16.2 18.7 L14 24.5 L11.8 18.7 L6 16.5 L11.8 14.3 Z"
              fill="currentColor"
              fillOpacity="0.22"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
          </svg>
        );
      case "wing-pin":
        return (
          <svg className="psg-charm-glyph" viewBox="0 0 28 28" fill="none" aria-hidden="true">
            <circle cx="9" cy="6" r="2" stroke="currentColor" strokeWidth="1.5" />
            <path
              d="M6 12 C11 9.5 18 9.5 23 11.5 L19.5 16 L22 19 L14 22.5 L8 18.5 Z"
              fill="currentColor"
              fillOpacity="0.2"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
            <path d="M10.5 15.2 L17.5 14" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
          </svg>
        );
      case "bolt-badge":
        return (
          <svg className="psg-charm-glyph" viewBox="0 0 28 28" fill="none" aria-hidden="true">
            <polygon
              points="14,3.5 22.5,8.2 22.5,19.8 14,24.5 5.5,19.8 5.5,8.2"
              fill="currentColor"
              fillOpacity="0.18"
              stroke="currentColor"
              strokeWidth="1.5"
            />
            <path d="M15.2 8.2 L10.6 15 H14.4 L12.8 20.2 L17.8 13.2 H14 Z" fill="currentColor" />
          </svg>
        );
      case "prism-drop":
        return (
          <svg className="psg-charm-glyph" viewBox="0 0 28 28" fill="none" aria-hidden="true">
            <circle cx="14" cy="5" r="2" stroke="currentColor" strokeWidth="1.5" />
            <polygon
              points="14,8 21,15.5 14,24.5 7,15.5"
              fill="currentColor"
              fillOpacity="0.2"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
            <path d="M14 8 V24.5 M7 15.5 H21" stroke="currentColor" strokeWidth="1.1" opacity="0.7" />
          </svg>
        );
      case "bell-knot":
        return (
          <svg className="psg-charm-glyph" viewBox="0 0 28 28" fill="none" aria-hidden="true">
            <path d="M10.5 6.5 C10.5 4.6 17.5 4.6 17.5 6.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            <circle cx="14" cy="15.5" r="7" fill="currentColor" fillOpacity="0.18" stroke="currentColor" strokeWidth="1.5" />
            <path d="M8.5 16.5 H19.5" stroke="currentColor" strokeWidth="1.3" />
            <circle cx="14" cy="16.5" r="1.6" fill="currentColor" />
          </svg>
        );
    }
  })();

  if (standalone) return glyph;
  return (
    <span className={`psg-charm-lug is-${size}`} data-charm={charm} aria-hidden="true">
      {glyph}
    </span>
  );
});

function SampleAttachmentCard({
  tag,
  label,
  compact,
}: {
  tag: string;
  label: string;
  compact: boolean;
}) {
  return (
    <div className={`psg-att-card${compact ? " is-card" : ""}`}>
      <svg className="psg-att-svg" viewBox="0 0 120 34" fill="none" aria-hidden="true">
        <rect x="2" y="2" width="116" height="30" rx="5" stroke="currentColor" strokeOpacity="0.22" strokeWidth="1" />
        <path d="M10 24 L28 16 L44 20 L64 10 L86 15 L108 8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        <circle cx="28" cy="16" r="2.2" fill="currentColor" />
        <circle cx="64" cy="10" r="2.2" fill="currentColor" />
        <circle cx="108" cy="8" r="2.4" fill="currentColor" />
        <rect x="10" y="7" width="18" height="3.2" rx="1.6" fill="currentColor" fillOpacity="0.32" />
      </svg>
      {!compact ? (
        <div className="psg-att-meta">
          <span className="psg-att-tag mono">{tag}</span>
          <span className="psg-att-label truncate">{label}</span>
        </div>
      ) : null}
    </div>
  );
}

interface PhoneChassisRenderProps {
  skin: PhoneSkinDefinition;
  resolvedCustomization: {
    wallpaper: PhoneWallpaperId;
    charm: PhoneCharmId;
    frameFinish: NonNullable<PhoneSkinCustomization["frameFinish"]>;
    accentRing?: string;
  };
  dark: boolean;
  assistantName: string;
  avatarUrlResolved: string;
  pingAvatarUrl: string;
  size: "card" | "stage";
  interactive: boolean;
  thread: SampleThreadSpec;
  activeChannel: SocialBrandId;
  onSelectChannel?: (ch: SocialBrandId) => void;
  incomingVisible: boolean;
  islandExpanded: boolean;
  badgeLabel?: string;
}

const PhoneChassis = memo(function PhoneChassis({
  skin,
  resolvedCustomization,
  dark,
  assistantName,
  avatarUrlResolved,
  pingAvatarUrl,
  size,
  interactive,
  thread,
  activeChannel,
  onSelectChannel,
  incomingVisible,
  islandExpanded,
  badgeLabel,
}: PhoneChassisRenderProps) {
  const vars = useMemo(
    () => buildPhoneSkinCssVars(skin, dark, resolvedCustomization),
    [skin, dark, resolvedCustomization],
  );
  const isCard = size === "card";
  const displayAvatar = islandExpanded ? pingAvatarUrl : avatarUrlResolved;

  return (
    <div
      className={`psg-phone is-${size}${dark ? " is-dark" : " is-light"}${islandExpanded ? " is-pinging" : ""}`}
      data-skin={skin.id}
      data-finish={resolvedCustomization.frameFinish}
      data-wallpaper={resolvedCustomization.wallpaper}
      data-charm={resolvedCustomization.charm}
      data-theme-tone={dark ? "dark" : "light"}
      style={vars}
    >
      {/* Tactile machined side hardware ridges */}
      <span className="psg-hw-btn is-vol-up" aria-hidden="true" />
      <span className="psg-hw-btn is-vol-dn" aria-hidden="true" />
      <span className="psg-hw-btn is-power" aria-hidden="true" />

      {/* Top 1px specular sheen & metallic chamfer highlight */}
      <span className="psg-chamfer-glint" aria-hidden="true" />

      {/* Optional corner hardware charm */}
      <PhoneCharmHardware charm={resolvedCustomization.charm} size={size} />

      <div className="psg-screen">
        <PhoneWallpaperLayer wallpaper={resolvedCustomization.wallpaper} />

        {/* Authentic OS status bar + expanding Dynamic Island */}
        <div className="psg-os-bar">
          <span className="psg-os-clock mono">09:41</span>
          <div
            className={`psg-island${islandExpanded ? " is-expanded" : ""}`}
            data-testid={size === "stage" ? "phone-scene-island" : "phone-scene-card-island"}
          >
            {islandExpanded ? (
              <>
                <img src={pingAvatarUrl} alt="" className="psg-island-avatar" />
                <span className="psg-island-copy truncate">
                  {isCard ? "新来信" : thread.incomingPing.islandText}
                </span>
              </>
            ) : (
              <>
                <span className="psg-island-lens" />
                <span className="psg-island-dot" />
              </>
            )}
          </div>
          <span className="psg-os-batt" aria-hidden="true">
            <span className="psg-os-batt-fill" />
          </span>
        </div>

        {/* Companion identity header */}
        <div className="psg-head">
          <div className="psg-avatar-ring">
            <img src={displayAvatar} alt={assistantName} className="psg-avatar-img" />
            <span className="psg-avatar-status" aria-hidden="true" />
          </div>
          <div className="psg-head-copy">
            <span className="psg-head-name truncate">{assistantName}的手机</span>
            {!isCard ? (
              <span className="psg-head-sub truncate">
                {islandExpanded ? "刚收到新来信" : `${thread.channelName} · ${thread.title}`}
              </span>
            ) : (
              <span className="psg-head-code mono">{skin.code}</span>
            )}
          </div>
          {badgeLabel ? <span className="psg-tone-chip mono">{badgeLabel}</span> : null}
        </div>

        {/* Colorful SocialBrandIcon dock */}
        <div className="psg-dock" role={interactive ? "tablist" : undefined} aria-label={interactive ? "示例频道切换" : undefined}>
          {DOCK_CHANNELS.map((ch) => {
            const threadForChannel = SAMPLE_THREADS.find((t) => t.channel === ch);
            const isSelected = activeChannel === ch;
            const iconSize = isCard ? 16 : 24;
            if (interactive && threadForChannel && onSelectChannel) {
              return (
                <button
                  key={ch}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  aria-label={`切换到${threadForChannel.channelName}示例会话`}
                  data-testid={`phone-scene-channel-${ch}`}
                  className={`psg-dock-item is-clickable${isSelected ? " is-selected" : ""}`}
                  onClick={() => onSelectChannel(ch)}
                >
                  <SocialBrandIcon brand={ch} size={iconSize} style={{ borderRadius: 7 }} />
                  {threadForChannel.unread > 0 ? (
                    <span className="psg-dock-badge mono">{threadForChannel.unread}</span>
                  ) : null}
                </button>
              );
            }
            return (
              <span
                key={ch}
                className={`psg-dock-item${isSelected ? " is-selected" : ""}`}
                aria-hidden="true"
              >
                <SocialBrandIcon brand={ch} size={iconSize} style={{ borderRadius: isCard ? 5 : 7 }} />
                {ch === "feishu" ? <span className="psg-dock-badge mono">{isCard ? "2" : thread.unread}</span> : null}
              </span>
            );
          })}
        </div>

        {/* Curated sample message conversation */}
        <div className="psg-chat-feed">
          {thread.messages.map((msg) => {
            if (isCard && msg.role === "owner") return null;
            return (
              <div key={msg.id} className={`psg-msg is-${msg.role}`}>
                <div className={`psg-bubble is-${msg.role}`}>
                  <span className="psg-bubble-text">{isCard ? msg.shortText : msg.text}</span>
                  {msg.hasCard ? (
                    <SampleAttachmentCard tag={thread.cardTag} label={thread.cardLabel} compact={isCard} />
                  ) : null}
                </div>
                {!isCard ? <span className="psg-msg-time mono">{msg.time}</span> : null}
              </div>
            );
          })}

          {incomingVisible ? (
            <div className="psg-msg is-external is-incoming-anim" data-testid="phone-scene-incoming-msg">
              <div className="psg-bubble is-external">
                {!isCard ? <span className="psg-bubble-sender">{thread.incomingPing.sender}</span> : null}
                <span className="psg-bubble-text">
                  {isCard ? "收到新来信啦" : thread.incomingPing.text}
                </span>
              </div>
              {!isCard ? <span className="psg-msg-time mono">{thread.incomingPing.time}</span> : null}
            </div>
          ) : null}
        </div>

        {/* Bottom OS Home Gesture Pill */}
        <div className="psg-home-bar" aria-hidden="true">
          <span className="psg-home-pill" />
        </div>
      </div>
    </div>
  );
});

export interface PhoneSkinSceneProps {
  skin: PhoneSkinDefinition;
  customization?: PhoneSkinCustomization;
  dark: boolean;
  assistantName?: string;
  avatarSrc?: string;
  size?: "card" | "stage";
  interactive?: boolean;
  /** Optional incrementing trigger from parent studio to run the simulated incoming ping. */
  simulateSignal?: number;
  className?: string;
}

export const PhoneSkinScene = memo(function PhoneSkinScene({
  skin,
  customization,
  dark,
  assistantName = "小羊",
  avatarSrc,
  size = "card",
  interactive = false,
  simulateSignal = 0,
  className = "",
}: PhoneSkinSceneProps) {
  const [activeChannel, setActiveChannel] = useState<SocialBrandId>("feishu");
  const [localDark, setLocalDark] = useState<boolean>(dark);
  const [dualView, setDualView] = useState<boolean>(false);
  const [incomingVisible, setIncomingVisible] = useState<boolean>(false);
  const [islandExpanded, setIslandExpanded] = useState<boolean>(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    setLocalDark(dark);
  }, [dark]);

  const triggerIncomingPing = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setIslandExpanded(true);
    setIncomingVisible(false);
    // Reset then reveal on next animation frame so repeat clicks always animate crisply.
    window.requestAnimationFrame(() => {
      setIncomingVisible(true);
    });
    timerRef.current = window.setTimeout(() => {
      setIslandExpanded(false);
      timerRef.current = null;
    }, 3200);
  }, []);

  useEffect(() => {
    if (simulateSignal > 0) triggerIncomingPing();
  }, [simulateSignal, triggerIncomingPing]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const resolvedCustomization = useMemo(
    () => ({
      wallpaper: customization?.wallpaper ?? skin.defaultCustomization.wallpaper,
      charm: customization?.charm ?? skin.defaultCustomization.charm,
      frameFinish: customization?.frameFinish ?? skin.defaultCustomization.frameFinish,
      ...(customization?.accentRing ? { accentRing: customization.accentRing } : {}),
    }),
    [customization, skin.defaultCustomization],
  );

  const defaultPortrait = useMemo(() => assetUrl("companions/color-xiaoyang/default.webp"), []);
  const pingPortrait = useMemo(() => assetUrl("companions/color-xiaoyang/yay.webp"), []);
  const resolvedAvatar = avatarSrc || defaultPortrait;

  const activeThread = useMemo(
    () => SAMPLE_THREADS.find((t) => t.channel === activeChannel) ?? SAMPLE_THREADS[0]!,
    [activeChannel],
  );

  const handleSelectChannel = useCallback((ch: SocialBrandId) => {
    setActiveChannel(ch);
    setIncomingVisible(false);
    setIslandExpanded(false);
  }, []);

  if (!interactive || size === "card") {
    return (
      <div className={`psg-scene-wrap is-${size}${className ? ` ${className}` : ""}`}>
        <PhoneChassis
          skin={skin}
          resolvedCustomization={resolvedCustomization}
          dark={dark}
          assistantName={assistantName}
          avatarUrlResolved={resolvedAvatar}
          pingAvatarUrl={pingPortrait}
          size={size}
          interactive={false}
          thread={activeThread}
          activeChannel={activeChannel}
          incomingVisible={incomingVisible}
          islandExpanded={islandExpanded}
        />
      </div>
    );
  }

  return (
    <div className={`psg-scene-stage${dualView ? " is-dual" : ""}${className ? ` ${className}` : ""}`}>
      <div className="psg-stage-controls">
        <button
          type="button"
          className="psg-stage-ctrl-btn"
          data-testid="phone-scene-simulate-incoming"
          onClick={triggerIncomingPing}
        >
          <BellRing size={13} />
          <span>模拟来信</span>
        </button>
        <button
          type="button"
          className={`psg-stage-ctrl-btn${!dualView ? " is-active" : ""}`}
          data-testid="phone-scene-theme-flip"
          onClick={() => {
            if (dualView) setDualView(false);
            else setLocalDark((v) => !v);
          }}
        >
          {localDark ? <Sun size={13} /> : <Moon size={13} />}
          <span>{localDark ? "切浅色" : "切深色"}</span>
        </button>
        <button
          type="button"
          className={`psg-stage-ctrl-btn${dualView ? " is-active" : ""}`}
          data-testid="phone-scene-dual-toggle"
          onClick={() => setDualView((v) => !v)}
        >
          <Columns2 size={13} />
          <span>明暗并排</span>
        </button>
      </div>

      <div className={`psg-stage-canvas${dualView ? " is-dual" : ""}`}>
        <span className="psg-stage-canvas-grid" aria-hidden="true" />
        <span className="psg-stage-canvas-watermark mono" aria-hidden="true">
          {skin.code}
        </span>
        {dualView ? (
          <>
            <PhoneChassis
              skin={skin}
              resolvedCustomization={resolvedCustomization}
              dark={false}
              assistantName={assistantName}
              avatarUrlResolved={resolvedAvatar}
              pingAvatarUrl={pingPortrait}
              size="stage"
              interactive
              thread={activeThread}
              activeChannel={activeChannel}
              onSelectChannel={handleSelectChannel}
              incomingVisible={incomingVisible}
              islandExpanded={islandExpanded}
              badgeLabel="LIGHT"
            />
            <PhoneChassis
              skin={skin}
              resolvedCustomization={resolvedCustomization}
              dark
              assistantName={assistantName}
              avatarUrlResolved={resolvedAvatar}
              pingAvatarUrl={pingPortrait}
              size="stage"
              interactive
              thread={activeThread}
              activeChannel={activeChannel}
              onSelectChannel={handleSelectChannel}
              incomingVisible={incomingVisible}
              islandExpanded={islandExpanded}
              badgeLabel="DARK"
            />
          </>
        ) : (
          <PhoneChassis
            skin={skin}
            resolvedCustomization={resolvedCustomization}
            dark={localDark}
            assistantName={assistantName}
            avatarUrlResolved={resolvedAvatar}
            pingAvatarUrl={pingPortrait}
            size="stage"
            interactive
            thread={activeThread}
            activeChannel={activeChannel}
            onSelectChannel={handleSelectChannel}
            incomingVisible={incomingVisible}
            islandExpanded={islandExpanded}
            badgeLabel={localDark ? "DARK" : "LIGHT"}
          />
        )}
      </div>

      <div className="psg-stage-hint">
        <Radio size={12} />
        <span>点击屏内应用图标可切换示例会话，试穿仅作用于当前预览</span>
      </div>
    </div>
  );
});
