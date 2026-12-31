/**
 * Single-source-of-truth helpers for mobile pairing, demo-mode isolation,
 * walkthrough control alignment, and readable monospace pair-code typography.
 */
import { Platform, type TextStyle } from "react-native";
import type { Palette } from "../theme/tokens";
import { isMockServer } from "./mockFlag";

export type InviteScreenMode = "demo" | "real";

/**
 * Crisp readable monospace font for pair codes and countdown timers so
 * ambiguous glyphs (`0`/`O`, `1`/`I`/`l`, `6`/`8`/`9`) stay unmistakably clear.
 */
export function resolvePairCodeMonoFont(): string {
  return Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" }) ?? "monospace";
}

export const PAIR_CODE_MONO_FONT: string = resolvePairCodeMonoFont();

/** Concise real-mode QR scan instruction designed to avoid single-character orphan wrapping. */
export const REAL_INVITE_SCAN_CAPTION = "用另一台手机扫码即可接入";

export function resolveInviteScreenMode(server: string | null | undefined): InviteScreenMode {
  return isMockServer(server) ? "demo" : "real";
}

export function buildPairCodeTextStyle(expired: boolean, p: Palette): TextStyle {
  return {
    fontFamily: resolvePairCodeMonoFont(),
    fontWeight: "700",
    fontSize: 24,
    lineHeight: 32,
    letterSpacing: 1.5,
    fontVariant: ["tabular-nums"],
    color: expired ? p.faint : p.ink,
  };
}

export function buildPairCountdownTextStyle(expired: boolean, p: Palette): TextStyle {
  return {
    fontFamily: resolvePairCodeMonoFont(),
    fontWeight: "700",
    fontSize: 15,
    fontVariant: ["tabular-nums"],
    color: expired ? p.error : p.ink,
  };
}

export interface PairSuccessPresentation {
  isDemo: boolean;
  badge?: string;
  title: string;
  sub: string;
}

/**
 * Ensures entering demo mode never presents a misleading real "配对成功" celebration,
 * while real server pairing keeps the original confirmation copy intact.
 */
export function resolvePairSuccessPresentation(
  server: string | null | undefined,
  realSub = "小羊开始帮你盯着啦",
): PairSuccessPresentation {
  if (isMockServer(server)) {
    return {
      isDemo: true,
      badge: "演示模式 · 本地模拟",
      title: "已进入演示模式",
      sub: "当前仅使用本机模拟数据，不会连接真实设备",
    };
  }
  return {
    isDemo: false,
    title: "配对成功",
    sub: realSub,
  };
}

export type JoinRequestGuardResult =
  | { kind: "allow"; isDemo: boolean }
  | { kind: "invalid"; title: string; body: string }
  | { kind: "unpaired"; title: string; body: string; actionLabel: string }
  | { kind: "demo_blocks_real_join"; title: string; body: string; actionLabel: string }
  | { kind: "mismatch"; title: string; body: string };

const bareHost = (url: string) => url.replace(/^https?:\/\//i, "");

/**
 * Prevents demo mode from silently fake-approving a real server's device join QR.
 * Real join QRs require exiting demo mode and connecting to that server first.
 */
export function resolveJoinRequestGuard(
  mine: string | null | undefined,
  theirs: string | null | undefined,
  id: string | null | undefined,
): JoinRequestGuardResult {
  if (!theirs || !id) {
    return { kind: "invalid", title: "这个二维码不完整", body: "让对方重新显示一次二维码。" };
  }
  if (!mine) {
    return {
      kind: "unpaired",
      title: "这台手机还没连上",
      body: "先把这台手机连到服务器，才能让别的设备加入。",
      actionLabel: "去连接",
    };
  }
  const mineDemo = isMockServer(mine);
  const theirsDemo = isMockServer(theirs);
  if (mineDemo && !theirsDemo) {
    return {
      kind: "demo_blocks_real_join",
      title: "当前处于演示模式",
      body: `这个加入二维码属于 ${bareHost(theirs)}，但手机当前处于演示模拟状态，不会接入真实设备。请先退出演示并连接同一服务器后再扫码。`,
      actionLabel: "退出演示，去连接服务器",
    };
  }
  if (!mineDemo && theirs !== mine) {
    return {
      kind: "mismatch",
      title: "不是同一个服务器",
      body: `这个二维码属于 ${bareHost(theirs)}，这台手机连的是 ${bareHost(mine)}。`,
    };
  }
  return { kind: "allow", isDemo: mineDemo };
}

export interface DevicesWalkthroughCopy {
  badge: string;
  title: string;
  body: string;
  actionHint: string;
  extraActionLabel: string;
}

/**
 * Single source for walkthrough step 0 copy, strictly aligned with the real button
 * and stack header label ("邀请设备" -> `/pair-new`) on the Devices screen.
 */
export function resolveDevicesWalkthroughCopy(server: string | null | undefined): DevicesWalkthroughCopy {
  if (isMockServer(server)) {
    return {
      badge: "演示设备",
      title: "在「设备」页查看演示设备",
      body: "这里展示演示模式里的模拟电脑。点顶部「邀请设备」可体验模拟接入或连接真实服务器；点电脑可筛选它的 Agent。",
      actionHint: "当前位于「设备」页（演示模式），可点下方按钮看看",
      extraActionLabel: "打开邀请设备",
    };
  }
  return {
    badge: "设备与配对",
    title: "在「设备」页管理已连电脑",
    body: "点顶部「扫一扫」或「邀请设备」可接入新电脑与手机；点任意在线电脑可只看那台电脑的 Agent。",
    actionHint: "当前已切到「设备」页，点下方按钮试试",
    extraActionLabel: "打开邀请设备",
  };
}
