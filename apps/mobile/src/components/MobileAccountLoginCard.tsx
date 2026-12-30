/**
 * Inline terminal-free 2-step account login card for Mobile (`accounts.loginStart` / `accounts.loginPoll`).
 * Supports optional alias, 1-tap browser open, 1-tap link copy, monospace device code copy,
 * cancel action, and automatic collapse + highlight when login completes.
 */
import { memo, useCallback, useEffect, useRef, useState } from "react";
import * as ReactNative from "react-native";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { ManagedAccountProvider, RegisteredAccountView } from "@herdr-pocket/protocol";
import {
  invokeMobileLoginPoll,
  invokeMobileLoginStart,
  type MobileHostRpcInvoker,
  type MobileLoginSessionView,
} from "../lib/mobileQuotaRecoveryClient";
import { call } from "../lib/relay";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";

const LOGIN_POLL_INTERVAL_MS = 1_500;
const hostRpc = call as unknown as MobileHostRpcInvoker;

export interface MobileAccountLoginCardProps {
  readonly hostId: string;
  readonly provider: ManagedAccountProvider;
  readonly providerTitle: string;
  readonly initialAlias?: string;
  readonly autoStart?: boolean;
  readonly onCompleted: (captured?: RegisteredAccountView) => void;
  readonly onClose: () => void;
}

export const MobileAccountLoginCard = memo(function MobileAccountLoginCard({
  hostId,
  provider,
  providerTitle,
  initialAlias = "",
  autoStart = false,
  onCompleted,
  onClose,
}: MobileAccountLoginCardProps) {
  const p = usePalette();
  const [alias, setAlias] = useState(initialAlias);
  const [session, setSession] = useState<MobileLoginSessionView | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<"url" | "code" | null>(null);
  const mountedRef = useRef(true);
  const completedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const startLogin = useCallback(async () => {
    if (starting) return;
    setStarting(true);
    setError(null);
    completedRef.current = false;
    try {
      const res = await invokeMobileLoginStart(hostRpc, hostId, {
        provider,
        label: alias.trim() || undefined,
      });
      if (!mountedRef.current) return;
      setSession(res);
      if (res.status === "completed") {
        completedRef.current = true;
        onCompleted(res.capturedAccount);
      } else if (res.status === "failed" || res.status === "expired") {
        setError(res.error || "发起登录失败，请稍后重试");
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) setStarting(false);
    }
  }, [alias, hostId, onCompleted, provider, starting]);

  useEffect(() => {
    if (autoStart && !session && !starting && !error) {
      void startLogin();
    }
  }, [autoStart, error, session, startLogin, starting]);

  useEffect(() => {
    if (!session?.sessionId) return;
    if (session.status !== "starting" && session.status !== "awaiting_user") return;
    const timer = setInterval(() => {
      void invokeMobileLoginPoll(hostRpc, hostId, { sessionId: session.sessionId })
        .then((next) => {
          if (!mountedRef.current) return;
          setSession(next);
          if (next.status === "completed" && !completedRef.current) {
            completedRef.current = true;
            onCompleted(next.capturedAccount);
          } else if (next.status === "failed" || next.status === "expired") {
            setError(next.error || (next.status === "expired" ? "登录已超时，请重新发起" : "登录未完成"));
          }
        })
        .catch(() => undefined);
    }, LOGIN_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [hostId, onCompleted, session?.sessionId, session?.status]);

  const handleCancel = useCallback(() => {
    const sid = session?.sessionId;
    if (sid && (session.status === "starting" || session.status === "awaiting_user")) {
      void invokeMobileLoginPoll(hostRpc, hostId, { sessionId: sid, cancel: true }).catch(() => undefined);
    }
    onClose();
  }, [hostId, onClose, session?.sessionId, session?.status]);

  const handleCopy = useCallback((field: "url" | "code", value: string) => {
    void import("expo-clipboard")
      .then((m) => m.setStringAsync(value))
      .then(() => {
        setCopiedField(field);
        setTimeout(() => setCopiedField((cur) => (cur === field ? null : cur)), 1600);
      })
      .catch(() => undefined);
  }, []);

  const awaiting = session && (session.status === "starting" || session.status === "awaiting_user");

  return (
    <View
      testID={`mobile-account-login-card-${provider}`}
      style={{
        backgroundColor: p.surface,
        borderRadius: radius.md,
        borderWidth: 1,
        borderColor: p.accentBorder,
        padding: space.md,
        gap: space.sm,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text numberOfLines={1} style={{ flex: 1, fontFamily: fonts.bodyBold, fontSize: 13, color: p.ink }}>
          登录 {providerTitle} 账号
        </Text>
        <Pressable
          testID="mobile-account-login-close"
          accessibilityRole="button"
          accessibilityLabel="取消登录"
          hitSlop={6}
          onPress={handleCancel}
          style={{ padding: 2 }}
        >
          <MaterialCommunityIcons name="close" size={16} color={p.muted} />
        </Pressable>
      </View>

      {!awaiting ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {ReactNative.TextInput ? (
            <ReactNative.TextInput
              testID="mobile-account-login-alias-input"
              value={alias}
              onChangeText={setAlias}
              placeholder="可选别名，如：个人 / 工作"
              placeholderTextColor={p.faint}
              editable={!starting}
              style={{
                flex: 1,
                minWidth: 0,
                minHeight: 38,
                paddingHorizontal: 10,
                borderRadius: radius.sm,
                backgroundColor: p.surface2,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: p.divider,
                color: p.ink,
                fontFamily: fonts.body,
                fontSize: 13,
              }}
            />
          ) : null}
          <Pressable
            testID="mobile-account-login-start-btn"
            disabled={starting}
            accessibilityRole="button"
            onPress={() => void startLogin()}
            style={({ pressed }) => ({
              minHeight: 38,
              paddingHorizontal: 14,
              borderRadius: radius.pill,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? p.primaryPressed : p.primary,
              opacity: starting ? 0.6 : 1,
            })}
          >
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.onPrimary }}>
              {starting ? "准备中…" : "开始登录"}
            </Text>
          </Pressable>
        </View>
      ) : (
        <View style={{ gap: 8 }}>
          <Text style={{ fontSize: 12, color: p.muted }}>
            {session.instruction || "在浏览器完成授权后将自动登记并刷新额度，无需打开终端。"}
          </Text>
          {session.userCode ? (
            <Pressable
              testID="mobile-account-login-usercode"
              accessibilityRole="button"
              accessibilityLabel={`复制验证码 ${session.userCode}`}
              onPress={() => handleCopy("code", session.userCode!)}
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: 12,
                paddingVertical: 8,
                borderRadius: radius.sm,
                backgroundColor: p.surface2,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: p.divider,
              }}
            >
              <Text style={{ fontFamily: fonts.monoBold, fontSize: 16, letterSpacing: 1.5, color: p.ink }}>
                {session.userCode}
              </Text>
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: p.accentText }}>
                {copiedField === "code" ? "已复制" : "复制设备码"}
              </Text>
            </Pressable>
          ) : null}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            {session.authUrl ? (
              <>
                <Pressable
                  testID="mobile-account-login-open-browser"
                  accessibilityRole="button"
                  onPress={() => void ReactNative.Linking?.openURL(session.authUrl!).catch(() => setError("无法拉起系统浏览器，请复制链接打开"))}
                  style={({ pressed }) => ({
                    flex: 1,
                    minHeight: 38,
                    paddingHorizontal: 12,
                    borderRadius: radius.pill,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 6,
                    backgroundColor: pressed ? p.primaryPressed : p.primary,
                  })}
                >
                  <MaterialCommunityIcons name="open-in-new" size={15} color={p.onPrimary} />
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.onPrimary }}>打开浏览器登录</Text>
                </Pressable>
                <Pressable
                  testID="mobile-account-login-copy-url"
                  accessibilityRole="button"
                  accessibilityLabel="复制登录链接"
                  onPress={() => handleCopy("url", session.authUrl!)}
                  style={({ pressed }) => ({
                    minHeight: 38,
                    paddingHorizontal: 12,
                    borderRadius: radius.pill,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 5,
                    backgroundColor: pressed ? p.surface3 : p.surface2,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: p.divider,
                  })}
                >
                  <MaterialCommunityIcons name={copiedField === "url" ? "check" : "content-copy"} size={14} color={p.ink} />
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.ink }}>
                    {copiedField === "url" ? "已复制" : "复制链接"}
                  </Text>
                </Pressable>
              </>
            ) : (
              <Text style={{ fontSize: 12, color: p.muted }}>正在获取安全登录链接…</Text>
            )}
          </View>
        </View>
      )}

      {error ? (
        <Text testID="mobile-account-login-error" style={{ fontSize: 12, color: p.error }}>
          {error}
        </Text>
      ) : null}
    </View>
  );
});
