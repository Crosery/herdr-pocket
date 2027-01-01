/**
 * Native Pocket Official Server & Google / GitHub OAuth Sign-In Card.
 *
 * - Probes the target server for enabled OAuth providers and hides completely on plain
 *   self-hosted Relays without OAuth enabled.
 * - Renders official 4-color Google G & GitHub Octocat vector SVGs (via react-native-svg
 *   with clean vector-icon fallback in bare Node unit harnesses).
 * - Starts PKCE OAuth with canonical `herdrpocket://auth/callback`, verifies fragment-only
 *   callbacks against in-flight `state`, verifies account identity, enrolls this mobile device,
 *   and displays a concise 3-step quick-start guide after sign-in.
 * - Light & Dark themed strictly via `usePalette()`, zero emojis, zero raw tokens in UI/logs.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import * as RN from "react-native";
const { Pressable, StyleSheet, View } = RN;
const RnImage = RN.Image;
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { pairingMustRestartLink } from "../lib/linkRestart";
import {
  CANONICAL_MOBILE_OAUTH_REDIRECT_URI,
  MobileOfficialAuthError,
  clearOfficialAuthSession,
  clearPendingOAuthAttempt,
  enrollOAuthDevice,
  fetchAuthProviders,
  fetchOAuthMe,
  formatOAuthProviderLabel,
  isOfficialOAuthCallbackUrl,
  loadOfficialAuthSession,
  loadPendingOAuthAttempt,
  logoutOAuthSession,
  mintOAuthPairCode,
  normalizeOfficialServerUrl,
  redactOfficialAuthText,
  saveOfficialAuthSession,
  savePendingOAuthAttempt,
  startOAuthLogin,
  verifyPendingOAuthCallback,
  type MobileAuthProvidersSummary,
  type MobileOAuthDeviceEnrollment,
  type MobileOAuthPairCodeResult,
  type MobileOAuthProvider,
  type MobileOfficialAuthStorage,
  type PendingOAuthLoginAttempt,
  type StoredOfficialAuthSession,
} from "../lib/mobileOfficialAuth";
import { defaultDeviceName } from "../lib/session";
import { useSettings } from "../lib/store";
import { usePalette } from "../theme/theme";
import { fonts, radius, space, type Palette } from "../theme/tokens";

type AnySvgComponent = ComponentType<Record<string, unknown>>;

let cachedSvgMod: { Svg: AnySvgComponent; Path: AnySvgComponent } | null | undefined;
function resolveSvgComponents(): { Svg: AnySvgComponent; Path: AnySvgComponent } | null {
  if (cachedSvgMod !== undefined) return cachedSvgMod;
  try {
    // Metro resolves literal require("react-native-svg") synchronously; bare Node tests fall back cleanly.
    const mod = typeof require === "function" ? (require("react-native-svg") as Record<string, unknown>) : null;
    const Svg = (mod?.Svg ?? mod?.default) as AnySvgComponent | undefined;
    const Path = mod?.Path as AnySvgComponent | undefined;
    cachedSvgMod = Svg && Path ? { Svg, Path } : null;
  } catch {
    cachedSvgMod = null;
  }
  return cachedSvgMod;
}

function OfficialProviderGlyph({ provider, color }: { provider: MobileOAuthProvider; color: string }) {
  const svg = resolveSvgComponents();
  if (provider === "google") {
    if (svg) {
      const { Svg, Path } = svg;
      return (
        <Svg width={18} height={18} viewBox="0 0 18 18" testID="mobile-oauth-icon-google">
          <Path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.71-1.57 2.68-3.89 2.68-6.62Z" />
          <Path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.81.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.71H.96v2.33A9 9 0 0 0 9 18Z" />
          <Path fill="#FBBC05" d="M3.97 10.71a5.41 5.41 0 0 1 0-3.42V4.96H.96a9 9 0 0 0 0 8.08l3.01-2.33Z" />
          <Path fill="#EA4335" d="M9 3.58c1.32 0 2.51.45 3.44 1.35l2.58-2.58C13.46.89 11.43 0 9 0A9 9 0 0 0 .96 4.96l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58Z" />
        </Svg>
      );
    }
    return <MaterialCommunityIcons name="google" size={18} color="#4285F4" />;
  }
  if (svg) {
    const { Svg, Path } = svg;
    return (
      <Svg width={18} height={18} viewBox="0 0 16 16" testID="mobile-oauth-icon-github">
        <Path
          fill={color}
          d="M8 0.5a7.5 7.5 0 0 0-2.37 14.62c.38.07.52-.16.52-.36v-1.28c-2.1.46-2.55-1.01-2.55-1.01-.34-.88-.84-1.11-.84-1.11-.69-.47.05-.46.05-.46.76.05 1.16.78 1.16.78.67 1.16 1.77.82 2.2.63.07-.49.26-.82.48-1.01-1.68-.19-3.44-.84-3.44-3.73 0-.82.3-1.5.78-2.03-.08-.19-.34-.96.07-2 0 0 .64-.2 2.09.78a7.2 7.2 0 0 1 3.8 0c1.45-.98 2.09-.78 2.09-.78.41 1.04.15 1.81.07 2 .49.53.78 1.21.78 2.03 0 2.9-1.77 3.54-3.45 3.72.27.23.51.7.51 1.41v2.09c0 .2.14.44.52.36A7.5 7.5 0 0 0 8 0.5Z"
        />
      </Svg>
    );
  }
  return <MaterialCommunityIcons name="github" size={18} color={color} />;
}

function InlineSpinner({ size = 14, color }: { size?: number; color: string }) {
  return <MaterialCommunityIcons name="loading" size={size} color={color} />;
}

const DEFAULT_PROBE_DEBOUNCE_MS = 220;

export interface MobileOfficialServerCardProps {
  serverUrl?: string | null;
  compact?: boolean;
  embedded?: boolean;
  deviceName?: string;
  onSignedIn?: (session: StoredOfficialAuthSession, enrolled?: MobileOAuthDeviceEnrollment) => void;
  onSignedOut?: () => void;
  onOpenAuthUrl?: (authorizeUrl: string) => Promise<void> | void;
  onActivateDevice?: (enrolled: MobileOAuthDeviceEnrollment, serverUrl: string) => Promise<void> | void;
  fetchImpl?: typeof fetch;
  storage?: MobileOfficialAuthStorage;
  probeDebounceMs?: number;
}

async function defaultActivateEnrolledDevice(enrolled: MobileOAuthDeviceEnrollment, serverUrl: string): Promise<void> {
  const { server: prevServer, deviceId: prevDeviceId } = useSettings.getState();
  const restart = pairingMustRestartLink({ server: prevServer, deviceId: prevDeviceId }, { server: serverUrl, deviceId: enrolled.device.id });
  const { getMobileServerProfilesManager } = await import("../lib/mobileServerProfileRuntime");
  const profiles = getMobileServerProfilesManager();
  await profiles.archiveActiveProfile().catch(() => undefined);
  const { startLink, stopLink } = await import("../lib/relay");
  stopLink();
  const { saveToken } = await import("../lib/auth");
  await saveToken(enrolled.token);
  useSettings.getState().set({ server: serverUrl, deviceId: enrolled.device.id, deviceName: enrolled.device.name, lastServer: serverUrl });
  await profiles.archiveProfile({ server: serverUrl, deviceId: enrolled.device.id, deviceName: enrolled.device.name, token: enrolled.token }).catch(() => undefined);
  if (restart) startLink(serverUrl, enrolled.token);
}

function isUnsupportedBridgeStatus(err: unknown): boolean {
  return err instanceof MobileOfficialAuthError && (err.status === 404 || err.status === 405 || err.status === 501);
}

function OAuthProviderButton({
  provider, palette: p, loading, disabled, onPress,
}: {
  provider: MobileOAuthProvider; palette: Palette; loading: boolean; disabled: boolean; onPress: () => void;
}) {
  const isGitHub = provider === "github";
  const label = isGitHub ? "使用 GitHub 登录" : "使用 Google 登录";
  const bg = isGitHub ? (p.dark ? p.surface3 : p.ink) : p.surface;
  const pressedBg = isGitHub ? (p.dark ? p.surface2 : p.muted) : p.surface3;
  const fg = isGitHub ? (p.dark ? p.ink : p.surface) : p.ink;
  const borderColor = isGitHub ? (p.dark ? p.divider : p.ink) : p.divider;

  return (
    <Pressable
      testID={`official-oauth-${provider}-btn`}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: disabled || loading, busy: loading }}
      disabled={disabled || loading}
      onPress={onPress}
      style={({ pressed }) => [
        styles.providerBtn,
        { backgroundColor: pressed ? pressedBg : bg, borderColor, opacity: disabled && !loading ? 0.5 : 1, transform: [{ scale: pressed ? 0.98 : 1 }] },
      ]}
    >
      {loading ? <InlineSpinner size={16} color={fg} /> : <OfficialProviderGlyph provider={provider} color={fg} />}
      <Text numberOfLines={1} style={[styles.providerBtnLabel, { color: fg }]}>
        {loading ? `正在前往 ${formatOAuthProviderLabel(provider)}…` : label}
      </Text>
    </Pressable>
  );
}

export const MobileOfficialServerCard = memo(function MobileOfficialServerCard({
  serverUrl,
  compact = false,
  embedded = false,
  deviceName,
  onSignedIn,
  onSignedOut,
  onOpenAuthUrl,
  onActivateDevice,
  fetchImpl,
  storage,
  probeDebounceMs = DEFAULT_PROBE_DEBOUNCE_MS,
}: MobileOfficialServerCardProps) {
  const p = usePalette();
  const activeAppServer = useSettings((s) => s.server);
  const normalizedServer = useMemo(() => normalizeOfficialServerUrl(serverUrl), [serverUrl]);
  const normalizedActiveAppServer = useMemo(() => normalizeOfficialServerUrl(activeAppServer), [activeAppServer]);

  const [providers, setProviders] = useState<MobileAuthProvidersSummary | null>(null);
  const [probeState, setProbeState] = useState<"loading" | "ready" | "unavailable">("loading");
  const [probeNonce, setProbeNonce] = useState(0);
  const [session, setSession] = useState<StoredOfficialAuthSession | null>(null);
  const [deviceConnected, setDeviceConnected] = useState(false);
  const [switchingDevice, setSwitchingDevice] = useState(false);
  const [startingProvider, setStartingProvider] = useState<MobileOAuthProvider | null>(null);
  const [pendingAttempt, setPendingAttempt] = useState<PendingOAuthLoginAttempt | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [mintingCode, setMintingCode] = useState(false);
  const [pairCode, setPairCode] = useState<MobileOAuthPairCodeResult | null>(null);
  const [pairCodeCopied, setPairCodeCopied] = useState(false);
  const [atmaUpCopied, setAtmaUpCopied] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const probeSeqRef = useRef(0);
  const pendingRef = useRef<PendingOAuthLoginAttempt | null>(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  useEffect(() => { pendingRef.current = pendingAttempt; }, [pendingAttempt]);

  const completeCallbackUrl = useCallback(
    async (rawUrl: string | null | undefined) => {
      if (!isOfficialOAuthCallbackUrl(rawUrl)) return;
      const pending = pendingRef.current ?? (await loadPendingOAuthAttempt({ storage }).catch(() => null));
      if (!pending) {
        if (aliveRef.current) setErrorText("未找到待完成的登录请求，请重新点击登录");
        return;
      }
      const verified = verifyPendingOAuthCallback(rawUrl!, pending);
      await clearPendingOAuthAttempt(storage);
      pendingRef.current = null;
      if (aliveRef.current) {
        setPendingAttempt(null);
        setStartingProvider(null);
      }
      if (!verified.ok) {
        if (aliveRef.current) setErrorText(redactOfficialAuthText(verified.message));
        return;
      }

      try {
        const me = await fetchOAuthMe(pending.serverUrl, verified.session.sessionToken, { fetchImpl });
        const nextSession: StoredOfficialAuthSession = {
          serverUrl: pending.serverUrl,
          sessionToken: verified.session.sessionToken,
          provider: me.provider,
          tenantId: me.tenantId,
          expiresAt: me.expiresAt,
          account: me.account,
          savedAt: Date.now(),
        };
        await saveOfficialAuthSession(nextSession, storage);

        let enrolled: MobileOAuthDeviceEnrollment | undefined;
        try {
          enrolled = await enrollOAuthDevice(pending.serverUrl, nextSession.sessionToken, deviceName?.trim() || defaultDeviceName(), { fetchImpl });
          await (onActivateDevice ?? defaultActivateEnrolledDevice)(enrolled, pending.serverUrl);
        } catch (enrollErr) {
          if (!isUnsupportedBridgeStatus(enrollErr) && aliveRef.current) {
            setErrorText(redactOfficialAuthText(enrollErr instanceof Error ? enrollErr.message : "账号已登录，但自动注册设备未完成"));
          }
        }
        if (!aliveRef.current) return;
        setSession(nextSession);
        setDeviceConnected(Boolean(enrolled));
        if (enrolled) setErrorText(null);
        onSignedIn?.(nextSession, enrolled);
      } catch (err) {
        if (aliveRef.current) setErrorText(redactOfficialAuthText(err instanceof Error ? err.message : "登录验证失败，请重试"));
      }
    },
    [deviceName, fetchImpl, onActivateDevice, onSignedIn, storage],
  );

  useEffect(() => {
    let active = true;
    let sub: { remove: () => void } | null = null;
    void import("expo-linking")
      .then((Linking) => {
        if (!active) return;
        void Linking.getInitialURL()
          .then((initialUrl) => { if (active && initialUrl && isOfficialOAuthCallbackUrl(initialUrl)) void completeCallbackUrl(initialUrl); })
          .catch(() => undefined);
        sub = Linking.addEventListener("url", ({ url }) => { if (active && isOfficialOAuthCallbackUrl(url)) void completeCallbackUrl(url); });
      })
      .catch(() => undefined);
    return () => { active = false; sub?.remove(); };
  }, [completeCallbackUrl]);

  useEffect(() => {
    const seq = ++probeSeqRef.current;
    setErrorText(null);
    setPairCode(null);
    setPairCodeCopied(false);
    if (!normalizedServer) {
      setProviders(null);
      setProbeState("unavailable");
      setSession(null);
      setDeviceConnected(false);
      return;
    }

    setProbeState("loading");
    const controller = new AbortController();
    const runProbe = async () => {
      const [summary, saved] = await Promise.all([
        fetchAuthProviders(normalizedServer, { fetchImpl, signal: controller.signal }).catch(() => null),
        loadOfficialAuthSession({ serverUrl: normalizedServer, storage }),
      ]);
      if (!aliveRef.current || probeSeqRef.current !== seq) return;
      setProviders(summary);
      setProbeState(summary ? "ready" : "unavailable");
      if (!saved) {
        setSession(null);
        setDeviceConnected(false);
        return;
      }
      setSession(saved);
      try {
        const freshMe = await fetchOAuthMe(normalizedServer, saved.sessionToken, { fetchImpl, signal: controller.signal });
        if (!aliveRef.current || probeSeqRef.current !== seq) return;
        const refreshed: StoredOfficialAuthSession = {
          ...saved, provider: freshMe.provider, tenantId: freshMe.tenantId, expiresAt: freshMe.expiresAt, account: freshMe.account,
        };
        setSession(refreshed);
        await saveOfficialAuthSession(refreshed, storage).catch(() => undefined);
      } catch (err) {
        if (!aliveRef.current || probeSeqRef.current !== seq) return;
        if (err instanceof MobileOfficialAuthError && err.status === 401) {
          await clearOfficialAuthSession(storage);
          setSession(null);
          setDeviceConnected(false);
        }
      }
    };
    if (probeDebounceMs <= 0) {
      void runProbe();
      return () => controller.abort();
    }
    const timer = setTimeout(() => void runProbe(), probeDebounceMs);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [normalizedServer, fetchImpl, storage, probeDebounceMs, probeNonce]);

  const handleStartOAuth = useCallback(
    async (provider: MobileOAuthProvider) => {
      if (!normalizedServer || startingProvider || signingOut) return;
      setErrorText(null);
      setStartingProvider(provider);
      try {
        const started = await startOAuthLogin(normalizedServer, provider, CANONICAL_MOBILE_OAUTH_REDIRECT_URI, { fetchImpl });
        const attempt: PendingOAuthLoginAttempt = { serverUrl: normalizedServer, provider, state: started.state, expiresAt: started.expiresAt };
        pendingRef.current = attempt;
        await savePendingOAuthAttempt(attempt, storage);
        if (aliveRef.current) setPendingAttempt(attempt);
        await (onOpenAuthUrl ?? (async (url: string) => { const Linking = await import("expo-linking"); await Linking.openURL(url); }))(started.authorizeUrl);
      } catch (err) {
        pendingRef.current = null;
        await clearPendingOAuthAttempt(storage);
        if (aliveRef.current) {
          setPendingAttempt(null);
          setErrorText(redactOfficialAuthText(err instanceof Error ? err.message : "无法打开账号授权页面，请重试"));
        }
      } finally {
        if (aliveRef.current) setStartingProvider(null);
      }
    },
    [fetchImpl, normalizedServer, onOpenAuthUrl, signingOut, startingProvider, storage],
  );

  const handleCancelPending = useCallback(() => {
    pendingRef.current = null;
    setPendingAttempt(null);
    setStartingProvider(null);
    setErrorText("已取消账号登录");
    void clearPendingOAuthAttempt(storage);
  }, [storage]);

  const handleLogout = useCallback(async () => {
    if (!session || signingOut) return;
    setSigningOut(true);
    setErrorText(null);
    try {
      await logoutOAuthSession(session.serverUrl, session.sessionToken, { fetchImpl }).catch(() => undefined);
      await clearOfficialAuthSession(storage);
      await clearPendingOAuthAttempt(storage);
      if (!aliveRef.current) return;
      setSession(null);
      setDeviceConnected(false);
      setPairCode(null);
      onSignedOut?.();
    } catch (err) {
      if (aliveRef.current) setErrorText(redactOfficialAuthText(err instanceof Error ? err.message : "退出登录失败，请重试"));
    } finally {
      if (aliveRef.current) setSigningOut(false);
    }
  }, [fetchImpl, onSignedOut, session, signingOut, storage]);

  const handleMintPairCode = useCallback(async () => {
    if (!session || mintingCode) return;
    setMintingCode(true);
    setErrorText(null);
    setPairCodeCopied(false);
    try {
      const minted = await mintOAuthPairCode(session.serverUrl, session.sessionToken, { fetchImpl });
      if (aliveRef.current) setPairCode(minted);
    } catch (err) {
      if (!aliveRef.current) return;
      setErrorText(
        isUnsupportedBridgeStatus(err)
          ? "当前服务器暂不支持账号直接生成电脑配对码"
          : redactOfficialAuthText(err instanceof Error ? err.message : "生成电脑配对码失败"),
      );
    } finally {
      if (aliveRef.current) setMintingCode(false);
    }
  }, [fetchImpl, mintingCode, session]);

  const handleCopyPairCode = useCallback(async () => {
    if (!pairCode) return;
    await import("expo-clipboard").then((Clipboard) => Clipboard.setStringAsync(pairCode.code)).catch(() => undefined);
    if (aliveRef.current) setPairCodeCopied(true);
  }, [pairCode]);

  const handleCopyAtmaUp = useCallback(async () => {
    await import("expo-clipboard").then((Clipboard) => Clipboard.setStringAsync("atma up")).catch(() => undefined);
    if (aliveRef.current) setAtmaUpCopied(true);
  }, []);

  const handleActivateSessionDevice = useCallback(async () => {
    if (!session || switchingDevice || signingOut) return;
    setSwitchingDevice(true);
    setErrorText(null);
    try {
      const enrolled = await enrollOAuthDevice(session.serverUrl, session.sessionToken, deviceName?.trim() || defaultDeviceName(), { fetchImpl });
      await (onActivateDevice ?? defaultActivateEnrolledDevice)(enrolled, session.serverUrl);
      if (!aliveRef.current) return;
      setDeviceConnected(true);
      onSignedIn?.(session, enrolled);
    } catch (err) {
      if (!aliveRef.current) return;
      setErrorText(
        isUnsupportedBridgeStatus(err)
          ? "当前服务器暂不支持一键签发移动设备凭证，请使用配对码连接"
          : redactOfficialAuthText(err instanceof Error ? err.message : "切换官方服务器失败，请重试"),
      );
    } finally {
      if (aliveRef.current) setSwitchingDevice(false);
    }
  }, [deviceName, fetchImpl, onActivateDevice, onSignedIn, session, signingOut, switchingDevice]);

  if (!normalizedServer) return null;
  const hasEnabledProvider = Boolean(providers?.github.enabled || providers?.google.enabled);
  if (!session && !hasEnabledProvider) {
    if (!embedded) return null;
    return (
      <View testID="mobile-official-server-card" style={{ gap: space.sm }}>
        {probeState === "loading" ? (
          <View testID="official-oauth-loading" style={[styles.pendingRow, { backgroundColor: p.surface2, borderColor: p.divider }]}>
            <InlineSpinner size={14} color={p.accentText} />
            <Text style={{ flex: 1, fontFamily: fonts.body, fontSize: 12.5, color: p.muted }}>正在连接官方高速节点并获取登录方式…</Text>
          </View>
        ) : (
          <View testID="official-oauth-unavailable" style={{ gap: space.sm }}>
            <View style={styles.errorRow}>
              <MaterialCommunityIcons name="cloud-alert-outline" size={16} color={p.muted} style={{ marginTop: 1 }} />
              <Text style={{ flex: 1, fontFamily: fonts.body, fontSize: 12.5, lineHeight: 18, color: p.muted }}>
                {probeState === "unavailable" ? "暂时无法连接官方服务器，请检查网络后重试。" : "当前官方服务器暂未开启账号登录，可展开下方「高级」使用配对码连接。"}
              </Text>
            </View>
            <Pressable
              testID="official-oauth-retry-btn"
              accessibilityRole="button"
              accessibilityLabel="重新检测官方服务器"
              onPress={() => setProbeNonce((n) => n + 1)}
              style={[styles.inlineActionBtn, { backgroundColor: p.accentContainer, borderColor: p.accentBorder }]}
            >
              <MaterialCommunityIcons name="refresh" size={14} color={p.accentText} />
              <Text style={[styles.inlineActionText, { color: p.accentText }]}>重试连接</Text>
            </Pressable>
          </View>
        )}
      </View>
    );
  }

  const accountName = session?.account?.displayName || "已登录账号";
  const accountSub = session?.account?.primaryEmail || (session ? `租户 ${session.tenantId.slice(0, 12)}` : "");
  const avatarUrl = session?.account?.avatarUrl;
  const hostLabel = (session?.serverUrl ?? normalizedServer).replace(/^https?:\/\//i, "");
  const alreadyOnSessionServer = Boolean(session && normalizedActiveAppServer === session.serverUrl);
  const canSwitchToSessionServer = Boolean(session && !deviceConnected && !alreadyOnSessionServer);
  const switchingFromOtherServer = Boolean(normalizedActiveAppServer && !alreadyOnSessionServer);

  const innerContent = (
    <View style={{ gap: compact ? space.sm : space.md }}>
      {!embedded ? (
        <View style={styles.headerRow}>
          <View style={[styles.iconBadge, { backgroundColor: p.accentContainer, borderColor: p.accentBorder }]}>
            <MaterialCommunityIcons name="shield-account-outline" size={18} color={p.accentText} />
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text numberOfLines={1} style={[styles.title, { color: p.ink }]}>{session ? "已登录官方服务器账号" : "使用账号登录服务器"}</Text>
            <Text numberOfLines={1} style={[styles.hostMono, { color: p.muted }]}>{hostLabel}</Text>
          </View>
        </View>
      ) : null}

      {session ? (
        <View testID="official-oauth-signed-in" style={{ gap: space.sm }}>
          <View style={[styles.accountBox, { backgroundColor: p.surface2, borderColor: p.divider }]}>
            <View style={[styles.avatarWrap, { backgroundColor: p.accentContainer, borderColor: p.divider }]}>
              {avatarUrl && RnImage ? (
                <RnImage testID="official-oauth-avatar" source={{ uri: avatarUrl }} style={styles.avatarImg} resizeMode="cover" />
              ) : (
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: p.accentText }}>{accountName.slice(0, 1).toUpperCase()}</Text>
              )}
            </View>
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <View style={styles.nameRow}>
                <Text numberOfLines={1} style={[styles.accountName, { color: p.ink }]}>{accountName}</Text>
                <View style={[styles.providerChip, { backgroundColor: p.accentContainer, borderColor: p.accentBorder }]}>
                  <MaterialCommunityIcons name={session.provider === "github" ? "github" : "google"} size={11} color={p.accentText} />
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 10.5, color: p.accentText }}>{formatOAuthProviderLabel(session.provider)}</Text>
                </View>
              </View>
              {accountSub ? <Text numberOfLines={1} style={{ fontFamily: fonts.body, fontSize: 12, color: p.muted }}>{accountSub}</Text> : null}
            </View>
          </View>

          {deviceConnected ? (
            <View testID="official-oauth-device-connected" style={[styles.statusNote, { backgroundColor: p.mintContainer }]}>
              <MaterialCommunityIcons name="check-decagram-outline" size={14} color={p.mint} />
              <Text style={{ flex: 1, fontFamily: fonts.bodySemi, fontSize: 12, color: p.mint }}>已自动为本机签发连接凭证并接入官方高速节点</Text>
            </View>
          ) : null}

          {!compact ? (
            <View testID="mobile-onboarding-3step" style={[styles.guideCard, { backgroundColor: p.surface2, borderColor: p.divider }]}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.ink }}>开始使用 3 步引导</Text>
              <View style={styles.guideRow}>
                <Text style={[styles.guideText, { color: p.muted }]}>1. 在电脑终端运行 atma up 上线你的设备</Text>
                <Pressable
                  testID="mobile-onboarding-copy-atma-up"
                  accessibilityRole="button"
                  accessibilityLabel="复制 atma up 命令"
                  onPress={() => void handleCopyAtmaUp()}
                  style={({ pressed }) => [styles.smallActionBtn, { backgroundColor: pressed ? p.surface3 : p.surface, borderColor: p.divider }]}
                >
                  <MaterialCommunityIcons name={atmaUpCopied ? "check" : "content-copy"} size={12} color={p.accentText} />
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: p.accentText }}>{atmaUpCopied ? "已复制" : "复制命令"}</Text>
                </Pressable>
              </View>
              <Text style={[styles.guideText, { color: p.muted }]}>2. 返回首页打开第一个空间或发起对话</Text>
              <Text style={[styles.guideText, { color: p.muted }]}>3. 随时可在设置中重看引导或管理已连接设备</Text>
            </View>
          ) : null}

          <Text style={{ fontFamily: fonts.body, fontSize: 11.5, lineHeight: 17, color: p.faint }}>
            账号仅用于控制面身份认证，端到端加密消息密钥始终保存在本机。
          </Text>

          {pairCode ? (
            <View testID="official-oauth-pair-code-box" style={[styles.pairCodeBox, { backgroundColor: p.surface2, borderColor: p.divider }]}>
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: p.muted }}>电脑接入配对码</Text>
                <Text selectable style={{ fontFamily: fonts.monoBold, fontSize: 15, color: p.ink }}>{pairCode.code}</Text>
              </View>
              <Pressable testID="official-oauth-copy-code-btn" accessibilityRole="button" accessibilityLabel="复制电脑配对码" onPress={() => void handleCopyPairCode()} style={({ pressed }) => [styles.smallActionBtn, { backgroundColor: pressed ? p.surface3 : p.surface, borderColor: p.divider }]}>
                <MaterialCommunityIcons name={pairCodeCopied ? "check" : "content-copy"} size={14} color={p.accentText} />
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.accentText }}>{pairCodeCopied ? "已复制" : "复制"}</Text>
              </Pressable>
            </View>
          ) : null}

          <View style={styles.signedInActions}>
            {canSwitchToSessionServer ? (
              <Pressable
                testID="official-oauth-switch-server-btn"
                accessibilityRole="button"
                accessibilityLabel={switchingFromOtherServer ? "一键切用官方香港服务器" : "用此账号连接本机"}
                disabled={switchingDevice || signingOut}
                onPress={() => void handleActivateSessionDevice()}
                style={({ pressed }) => [styles.secondaryActionBtn, { backgroundColor: pressed ? p.surface3 : p.accentContainer, borderColor: p.primary, opacity: switchingDevice || signingOut ? 0.55 : 1 }]}
              >
                {switchingDevice ? <InlineSpinner size={14} color={p.accentText} /> : <MaterialCommunityIcons name="cloud-check-outline" size={15} color={p.accentText} />}
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.accentText }}>
                  {switchingDevice ? "正在切换…" : switchingFromOtherServer ? "一键切用官方香港服务器" : "用此账号连接本机"}
                </Text>
              </Pressable>
            ) : null}
            {!compact ? (
              <Pressable testID="official-oauth-mint-code-btn" accessibilityRole="button" accessibilityLabel="生成电脑配对码" disabled={mintingCode || signingOut} onPress={() => void handleMintPairCode()} style={({ pressed }) => [styles.secondaryActionBtn, { backgroundColor: pressed ? p.surface3 : p.surface2, borderColor: p.divider, opacity: mintingCode || signingOut ? 0.55 : 1 }]}>
                {mintingCode ? <InlineSpinner size={14} color={p.accentText} /> : <MaterialCommunityIcons name="laptop" size={15} color={p.accentText} />}
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.ink }}>生成电脑配对码</Text>
              </Pressable>
            ) : null}
            <Pressable testID="official-oauth-logout-btn" accessibilityRole="button" accessibilityLabel="退出登录" disabled={signingOut} onPress={() => void handleLogout()} style={({ pressed }) => [styles.logoutBtn, { backgroundColor: pressed ? p.errorPressed : p.errorContainer, borderColor: p.dark ? p.divider : p.errorBorder, opacity: signingOut ? 0.6 : 1 }]}>
              {signingOut ? <InlineSpinner size={14} color={p.error} /> : <MaterialCommunityIcons name="logout" size={15} color={p.error} />}
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.error }}>退出登录</Text>
            </Pressable>
          </View>
        </View>
      ) : (
        <View style={{ gap: space.sm }}>
          {!embedded ? (
            <Text style={{ fontFamily: fonts.body, fontSize: 12.5, lineHeight: 18, color: p.muted }}>
              连接官方高速节点 · 端到端加密，使用 Google 或 GitHub 登录即可接入设备。
            </Text>
          ) : null}
          <View style={{ gap: space.sm }}>
            {providers?.google.enabled ? (
              <OAuthProviderButton provider="google" palette={p} loading={startingProvider === "google"} disabled={Boolean(startingProvider)} onPress={() => void handleStartOAuth("google")} />
            ) : null}
            {providers?.github.enabled ? (
              <OAuthProviderButton provider="github" palette={p} loading={startingProvider === "github"} disabled={Boolean(startingProvider)} onPress={() => void handleStartOAuth("github")} />
            ) : null}
          </View>
          {pendingAttempt ? (
            <View testID="official-oauth-pending-bar" style={[styles.pendingRow, { backgroundColor: p.surface2, borderColor: p.divider }]}>
              <InlineSpinner size={14} color={p.accentText} />
              <Text style={{ flex: 1, fontFamily: fonts.body, fontSize: 12, color: p.muted }}>
                等待 {formatOAuthProviderLabel(pendingAttempt.provider)} 授权返回…
              </Text>
              <Pressable accessibilityRole="button" accessibilityLabel="取消登录" onPress={handleCancelPending} style={styles.textCancelBtn}>
                <Text style={[styles.inlineActionText, { color: p.accentText }]}>取消登录</Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      )}

      {errorText ? (
        <View testID="official-oauth-error" accessibilityRole="alert" style={styles.errorRow}>
          <MaterialCommunityIcons name="alert-circle-outline" size={15} color={p.error} style={{ marginTop: 1 }} />
          <Text style={{ flex: 1, fontFamily: fonts.body, fontSize: 12.5, lineHeight: 18, color: p.error }}>{errorText}</Text>
          <Pressable testID="official-oauth-retry-btn" accessibilityRole="button" accessibilityLabel="重试" onPress={() => { setErrorText(null); setProbeNonce((n) => n + 1); }} style={styles.textCancelBtn}>
            <Text style={[styles.inlineActionText, { color: p.accentText }]}>重试</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );

  if (embedded) return <View testID="mobile-official-server-card">{innerContent}</View>;
  if (compact) return <View testID="mobile-official-server-card" style={[styles.compactCard, { backgroundColor: p.surface, borderColor: p.divider }]}>{innerContent}</View>;
  return <View testID="mobile-official-server-card" style={[styles.fullCard, { backgroundColor: p.surface, borderColor: p.divider }]}>{innerContent}</View>;
});

const styles = StyleSheet.create({
  fullCard: { borderRadius: radius.card, borderWidth: 1, padding: space.xl },
  compactCard: { borderRadius: radius.md, borderWidth: 1, padding: space.lg },
  inlineActionBtn: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, borderRadius: radius.sm, borderWidth: 1, paddingHorizontal: space.md, paddingVertical: space.xs },
  inlineActionText: { fontFamily: fonts.bodySemi, fontSize: 13 },
  textCancelBtn: { paddingHorizontal: space.sm, paddingVertical: 4 },
  headerRow: { flexDirection: "row", alignItems: "center", gap: space.sm },
  iconBadge: { width: 34, height: 34, borderRadius: 11, borderWidth: 1, alignItems: "center", justifyContent: "center" },
  title: { fontFamily: fonts.bodyBold, fontSize: 15 },
  hostMono: { fontFamily: fonts.mono, fontSize: 11.5 },
  providerBtn: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 9, minHeight: 45, paddingHorizontal: 16, borderRadius: radius.pill, borderWidth: 1 },
  providerBtnLabel: { fontFamily: fonts.bodyBold, fontSize: 14 },
  accountBox: { flexDirection: "row", alignItems: "center", gap: space.md, padding: space.md, borderRadius: radius.md, borderWidth: 1 },
  avatarWrap: { width: 40, height: 40, borderRadius: 20, borderWidth: 1, alignItems: "center", justifyContent: "center", overflow: "hidden" },
  avatarImg: { width: 40, height: 40, borderRadius: 20 },
  nameRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  accountName: { fontFamily: fonts.bodyBold, fontSize: 14.5, flexShrink: 1 },
  providerChip: { flexDirection: "row", alignItems: "center", gap: 3, paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.pill, borderWidth: 1 },
  statusNote: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 10, paddingVertical: 7, borderRadius: radius.sm },
  guideCard: { gap: 6, padding: space.md, borderRadius: radius.md, borderWidth: 1 },
  guideRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  guideText: { flex: 1, fontFamily: fonts.body, fontSize: 12, lineHeight: 17 },
  pairCodeBox: { flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.sm, borderWidth: 1 },
  smallActionBtn: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 10, paddingVertical: 6, borderRadius: radius.pill, borderWidth: 1 },
  signedInActions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm },
  secondaryActionBtn: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, minHeight: 38, paddingHorizontal: 12, borderRadius: radius.pill, borderWidth: 1 },
  logoutBtn: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, minHeight: 38, paddingHorizontal: 14, borderRadius: radius.pill, borderWidth: 1 },
  pendingRow: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 8, borderRadius: radius.sm, borderWidth: 1 },
  errorRow: { flexDirection: "row", alignItems: "center", gap: 6 },
});
