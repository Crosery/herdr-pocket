import type { CSSProperties } from "react";

export type SocialBrandId =
  | "wechat"
  | "feishu"
  | "wecom"
  | "dingtalk"
  | "qq"
  | "telegram"
  | "slack"
  | "discord"
  | "email"
  | "github"
  | "calendar"
  | "rss"
  | "custom_api"
  | "webhook";

interface SocialBrandIconProps {
  brand: SocialBrandId;
  size?: number;
  style?: CSSProperties;
}

/** Crisp, recognizable platform emblems for the Social Accounts picker & detail header. */
export function SocialBrandIcon({ brand, size = 28, style }: SocialBrandIconProps) {
  const wrapStyle: CSSProperties = {
    width: size,
    height: size,
    borderRadius: Math.round(size * 0.28),
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flex: "none",
    ...style,
  };

  switch (brand) {
    case "wechat":
      return (
        <span style={{ ...wrapStyle, background: "rgba(7, 193, 96, 0.13)", color: "#07C160" }} aria-hidden="true">
          <svg width={size * 0.62} height={size * 0.62} viewBox="0 0 24 24" fill="currentColor">
            <path d="M9.4 4C5.3 4 2 6.8 2 10.3c0 2 1.1 3.8 2.8 5l-.7 2.2 2.4-1.2c.9.2 1.9.4 2.9.4.3 0 .6 0 .9-.1-.2-.6-.3-1.2-.3-1.9 0-3.3 3-5.9 6.7-5.9.3 0 .6 0 .9.1C16.9 6.1 13.5 4 9.4 4zm-2.5 5a1.1 1.1 0 1 1 0-2.2 1.1 1.1 0 0 1 0 2.2zm5 0a1.1 1.1 0 1 1 0-2.2 1.1 1.1 0 0 1 0 2.2z" />
            <path d="M16.7 10.1c-3.2 0-5.8 2.2-5.8 5s2.6 5 5.8 5c.8 0 1.6-.1 2.3-.4l2 1-.6-1.9c1.3-1 2.1-2.3 2.1-3.7 0-2.8-2.6-5-5.8-5zm-2 4.1a.9.9 0 1 1 0-1.8.9.9 0 0 1 0 1.8zm4 0a.9.9 0 1 1 0-1.8.9.9 0 0 1 0 1.8z" />
          </svg>
        </span>
      );
    case "feishu":
      return (
        <span style={{ ...wrapStyle, background: "rgba(0, 182, 180, 0.13)" }} aria-hidden="true">
          <svg width={size * 0.62} height={size * 0.62} viewBox="0 0 24 24" fill="none">
            <path d="M4.2 5.4c4.3 1.4 7.8 3.6 10.2 6.8l-5.7 3.7c-2.5-2.1-4.1-5.4-4.5-10.5z" fill="#00D6B9" />
            <path d="M20.2 8.7c-2.9.6-5.5 2-7.8 4.2l-3.7 3c3.9 2.4 8.5 1.8 11.5-2.1 0-1.8.2-3.5 0-5.1z" fill="#3370FF" />
            <path d="M8.7 15.9l4.2-2.8c1.4 1.3 2.3 2.9 2.7 4.7-2.6.8-5.1.1-6.9-1.9z" fill="#133C9A" />
          </svg>
        </span>
      );
    case "wecom":
      return (
        <span style={{ ...wrapStyle, background: "rgba(42, 127, 255, 0.13)", color: "#2A7FFF" }} aria-hidden="true">
          <svg width={size * 0.62} height={size * 0.62} viewBox="0 0 24 24" fill="currentColor">
            <path d="M12 3.2c-4.9 0-8.8 3.4-8.8 7.6 0 2.4 1.3 4.6 3.4 6l-.8 2.8 3-1.4c1 .3 2.1.4 3.2.4 4.9 0 8.8-3.4 8.8-7.8S16.9 3.2 12 3.2z" opacity="0.2" />
            <path d="M8.5 9.2h7v1.8h-7V9.2zm0 3.2h4.8v1.8H8.5v-1.8z" />
            <circle cx="16.4" cy="13.3" r="1.4" fill="#07C160" />
            <path d="M12 3.5c-4.7 0-8.5 3.3-8.5 7.3 0 2.3 1.2 4.3 3.2 5.7l-.7 2.5 2.7-1.3c1 .3 2.1.4 3.3.4 4.7 0 8.5-3.3 8.5-7.3S16.7 3.5 12 3.5zm0 12.9c-1 0-2-.2-2.9-.5l-.4-.1-1.3.6.3-1.2-.3-.3c-1.5-1.1-2.3-2.6-2.3-4.1 0-3.1 3.1-5.6 6.9-5.6s6.9 2.5 6.9 5.6-3.1 5.6-6.9 5.6z" />
          </svg>
        </span>
      );
    case "dingtalk":
      return (
        <span style={{ ...wrapStyle, background: "rgba(0, 137, 255, 0.13)", color: "#0089FF" }} aria-hidden="true">
          <svg width={size * 0.62} height={size * 0.62} viewBox="0 0 24 24" fill="currentColor">
            <path d="M19.8 7.7c-.4-.3-3.1-1.4-6.4-2.3-3.4-.9-6.6-1.8-7.4-1.2-.7.6-.3 2.5.4 3.7.7 1.2 2.4 2.3 4.3 2.7-2.6-.1-5-.4-5.7.1-.6.5.2 2.1 1.4 3.1 1.1.9 3 1.5 4.8 1.6-1.2.4-2.1 1.1-2.4 1.6-.3.6.3 1.1 1.1 1.2l1.6-.1-1.2 3.2 5.3-4.6h-1.8l2.8-3.8c1.9-1.9 3.6-4.7 3.2-5.2z" />
          </svg>
        </span>
      );
    case "qq":
      return (
        <span style={{ ...wrapStyle, background: "rgba(18, 183, 245, 0.13)", color: "#12B7F5" }} aria-hidden="true">
          <svg width={size * 0.62} height={size * 0.62} viewBox="0 0 24 24" fill="currentColor">
            <path d="M12 3c-3.4 0-5.8 2.4-5.8 6.1 0 .6.1 1.1.1 1.5-1 .9-2.2 2.4-2.2 4.1 0 .9.5 1.4 1.2 1.2.5-.1 1-.6 1.4-1.2.3 1.1.9 2.1 1.7 2.8-.9.3-1.6.9-1.6 1.5 0 .8 1.3 1.2 2.9 1.2 1 0 1.8-.2 2.3-.5.5.3 1.3.5 2.3.5 1.6 0 2.9-.4 2.9-1.2 0-.6-.7-1.2-1.6-1.5.8-.7 1.4-1.7 1.7-2.8.4.6.9 1.1 1.4 1.2.7.2 1.2-.3 1.2-1.2 0-1.7-1.2-3.2-2.2-4.1.1-.4.1-.9.1-1.5C17.8 5.4 15.4 3 12 3z" />
          </svg>
        </span>
      );
    case "telegram":
      return (
        <span style={{ ...wrapStyle, background: "rgba(38, 165, 228, 0.13)", color: "#26A5E4" }} aria-hidden="true">
          <svg width={size * 0.6} height={size * 0.6} viewBox="0 0 24 24" fill="currentColor">
            <path d="M20.7 4.4L3.4 11.1c-1.2.5-1.2 1.2-.2 1.5l4.4 1.4 10.2-6.4c.5-.3.9-.1.6.2L10 15.4l-.3 4.5c.5 0 .7-.2 1-.5l2.3-2.2 4.8 3.5c.9.5 1.5.2 1.7-.8l3.1-14.5c.3-1.3-.5-1.9-1.9-1z" />
          </svg>
        </span>
      );
    case "slack":
      return (
        <span style={{ ...wrapStyle, background: "rgba(74, 21, 75, 0.11)" }} aria-hidden="true">
          <svg width={size * 0.58} height={size * 0.58} viewBox="0 0 24 24" fill="none">
            <rect x="3" y="13" width="6.5" height="3" rx="1.5" fill="#E01E5A" />
            <rect x="8" y="17.5" width="3" height="3.5" rx="1.5" fill="#E01E5A" />
            <rect x="8" y="3" width="3" height="6.5" rx="1.5" fill="#36C5F0" />
            <rect x="3" y="8" width="3.5" height="3" rx="1.5" fill="#36C5F0" />
            <rect x="14.5" y="8" width="6.5" height="3" rx="1.5" fill="#2EB67D" />
            <rect x="13" y="3" width="3" height="3.5" rx="1.5" fill="#2EB67D" />
            <rect x="13" y="14.5" width="3" height="6.5" rx="1.5" fill="#ECB22E" />
            <rect x="17.5" y="13" width="3.5" height="3" rx="1.5" fill="#ECB22E" />
          </svg>
        </span>
      );
    case "discord":
      return (
        <span style={{ ...wrapStyle, background: "rgba(88, 101, 242, 0.13)", color: "#5865F2" }} aria-hidden="true">
          <svg width={size * 0.62} height={size * 0.62} viewBox="0 0 24 24" fill="currentColor">
            <path d="M19.5 5.3a15.3 15.3 0 0 0-3.8-1.2l-.5 1a14 14 0 0 0-6.4 0l-.5-1a15.3 15.3 0 0 0-3.8 1.2C2.1 8.9 1.5 12.4 1.8 15.8a15.5 15.5 0 0 0 4.7 2.4l1-1.6a10 10 0 0 1-1.6-.8l.4-.3a11 11 0 0 0 9.4 0l.4.3a10 10 0 0 1-1.6.8l1 1.6a15.5 15.5 0 0 0 4.7-2.4c.4-4-.7-7.4-2.7-10.5zM8.7 13.7c-.9 0-1.6-.8-1.6-1.8s.7-1.8 1.6-1.8 1.6.8 1.6 1.8-.7 1.8-1.6 1.8zm6.6 0c-.9 0-1.6-.8-1.6-1.8s.7-1.8 1.6-1.8 1.6.8 1.6 1.8-.7 1.8-1.6 1.8z" />
          </svg>
        </span>
      );
    case "email":
      return (
        <span style={{ ...wrapStyle, background: "rgba(234, 88, 12, 0.12)", color: "#EA580C" }} aria-hidden="true">
          <svg width={size * 0.58} height={size * 0.58} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="5" width="18" height="14" rx="2.5" />
            <path d="M3.5 7l8.5 6 8.5-6" />
          </svg>
        </span>
      );
    case "github":
      return (
        <span style={{ ...wrapStyle, background: "rgba(36, 41, 47, 0.12)", color: "var(--ink)" }} aria-hidden="true">
          <svg width={size * 0.58} height={size * 0.58} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="6" y1="3" x2="6" y2="15" />
            <circle cx="18" cy="6" r="3" />
            <circle cx="6" cy="18" r="3" />
            <path d="M18 9a9 9 0 0 1-9 9" />
          </svg>
        </span>
      );
    case "calendar":
      return (
        <span style={{ ...wrapStyle, background: "rgba(59, 130, 246, 0.13)", color: "#2563EB" }} aria-hidden="true">
          <svg width={size * 0.58} height={size * 0.58} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="4" width="18" height="18" rx="2.5" />
            <line x1="16" y1="2" x2="16" y2="6" />
            <line x1="8" y1="2" x2="8" y2="6" />
            <line x1="3" y1="10" x2="21" y2="10" />
          </svg>
        </span>
      );
    case "rss":
      return (
        <span style={{ ...wrapStyle, background: "rgba(249, 115, 22, 0.13)", color: "#EA580C" }} aria-hidden="true">
          <svg width={size * 0.58} height={size * 0.58} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M4 11a9 9 0 0 1 9 9" />
            <path d="M4 4a16 16 0 0 1 16 16" />
            <circle cx="5" cy="19" r="1.5" fill="currentColor" />
          </svg>
        </span>
      );
    case "custom_api":
      return (
        <span style={{ ...wrapStyle, background: "rgba(99, 102, 241, 0.13)", color: "#4F46E5" }} aria-hidden="true">
          <svg width={size * 0.58} height={size * 0.58} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="9" />
            <line x1="3" y1="12" x2="21" y2="12" />
            <path d="M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" />
          </svg>
        </span>
      );
    case "webhook":
    default:
      return (
        <span style={{ ...wrapStyle, background: "rgba(100, 116, 139, 0.13)", color: "#475569" }} aria-hidden="true">
          <svg width={size * 0.58} height={size * 0.58} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="5.5" r="2.5" />
            <circle cx="6.5" cy="17" r="2.5" />
            <circle cx="17.5" cy="17" r="2.5" />
            <path d="M10.7 7.7L7.8 14.8M13.3 7.7l2.9 7.1M9 17h6" />
          </svg>
        </span>
      );
  }
}
