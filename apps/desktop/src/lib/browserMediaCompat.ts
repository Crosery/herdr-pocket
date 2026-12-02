/**
 * Pure, zero-dependency desktop media-compatibility policy for local AI Browser spaces.
 *
 * Stock CEF 158 builds ship without proprietary H.264 / HEVC / AAC codecs, causing
 * mainstream HTML5 video platforms to fail with "您当前的浏览器不支持 HTML5 播放器".
 * These helpers classify proprietary-media URLs, detect unsupported-player banners,
 * and route local navigation toward full-codec hostd System Chrome or Native 60fps OS WebView.
 */

export type LocalAiBrowserMode =
  | "cef"
  | "hostd-cdp"
  | "native-webview-recommended";

export interface LocalAiBrowserModeInput {
  cefReady: boolean;
  cefProprietaryCodecs?: boolean;
  hostdEnabled: boolean;
  hasHostdSession?: boolean;
  url?: string;
}

const PROPRIETARY_MEDIA_DOMAINS: readonly string[] = [
  "bilibili.com",
  "b23.tv",
  "douyin.com",
  "xiaohongshu.com",
  "weibo.com",
  "v.qq.com",
  "iqiyi.com",
  "youku.com",
  "x.com",
  "twitter.com",
  "twitch.tv",
  "vimeo.com",
];

const DIRECT_PROPRIETARY_MEDIA_EXT_RE = /\.(?:mp4|m3u8|mov|m4v|ts)$/i;

const UNSUPPORTED_HTML5_PLAYER_PATTERNS: readonly RegExp[] = [
  /当前(?:的)?浏览器不支持\s*html5/i,
  /浏览器不支持\s*html5(?:\s*播放器|\s*视频)?/i,
  /不支持\s*html5\s*播放器/i,
  /does\s+not\s+support\s+html5/i,
  /video\s+format\s+or\s+mime\s+type\s+is\s+not\s+supported/i,
  /no\s+video\s+with\s+supported\s+format\s+and\s+mime\s+type\s+found/i,
  /\bMEDIA_ERR_SRC_NOT_SUPPORTED\b/i,
];

function matchesDomain(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

export function isProprietaryMediaUrl(url: string | null | undefined): boolean {
  if (typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  const hostname = parsed.hostname.toLowerCase();
  for (const domain of PROPRIETARY_MEDIA_DOMAINS) {
    if (matchesDomain(hostname, domain)) {
      return true;
    }
  }
  return DIRECT_PROPRIETARY_MEDIA_EXT_RE.test(parsed.pathname);
}

export function detectUnsupportedHtml5PlayerText(
  text: string | null | undefined,
): boolean {
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  return UNSUPPORTED_HTML5_PLAYER_PATTERNS.some((re) => re.test(trimmed));
}

export function selectLocalAiBrowserMode(
  input: LocalAiBrowserModeInput,
): LocalAiBrowserMode {
  if (input.cefReady && input.cefProprietaryCodecs === true) {
    return "cef";
  }
  if (input.hostdEnabled || input.hasHostdSession) {
    return "hostd-cdp";
  }
  if (input.cefReady) {
    return isProprietaryMediaUrl(input.url)
      ? "native-webview-recommended"
      : "cef";
  }
  return isProprietaryMediaUrl(input.url)
    ? "native-webview-recommended"
    : "hostd-cdp";
}
