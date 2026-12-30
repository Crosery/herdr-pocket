/**
 * Compact mobile account management strip (A1/A2):
 * - Expired accounts immediately expose an inline `重新登录` button launching `MobileAccountLoginCard`
 * - Quick `+ 登录` triggers per managed provider
 * - Inline account alias rename (`accounts.rename`) & auto-switch pause toggle (`accounts.policy.set`)
 */
import { memo, useCallback, useState } from "react";
import * as ReactNative from "react-native";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { ManagedAccountProvider, RegisteredAccountView } from "@herdr-pocket/protocol";
import {
  classifyMobileAccountRowState,
  invokeMobilePolicyGet,
  invokeMobilePolicySet,
  invokeMobileRenameAccount,
  isMobileAccountPausedForAutoSwitch,
  toggleMobilePausedAccountId,
  type MobileAutoAccountSwitchPolicy,
  type MobileHostRpcInvoker,
} from "../lib/mobileQuotaRecoveryClient";
import { call } from "../lib/relay";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";
import { MobileAccountLoginCard } from "./MobileAccountLoginCard";

const hostRpc = call as unknown as MobileHostRpcInvoker;

const PROVIDER_TITLES: Record<ManagedAccountProvider, string> = {
  google: "Antigravity",
  codex: "Codex",
  claude: "Claude",
};

export const MobileAccountManageStrip = memo(function MobileAccountManageStrip({
  accounts,
  onlineHosts,
  onChanged,
}: {
  accounts: readonly RegisteredAccountView[];
  onlineHosts: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  onChanged: (hostId: string, provider: ManagedAccountProvider, note?: string) => Promise<void>;
}) {
  const p = usePalette();
  const primaryHostId = onlineHosts[0]?.id ?? "";
  const [loginTarget, setLoginTarget] = useState<{ hostId: string; provider: ManagedAccountProvider; alias?: string; autoStart?: boolean } | null>(null);
  const [renameTarget, setRenameTarget] = useState<{ hostId: string; acct: RegisteredAccountView } | null>(null);
  const [renameText, setRenameText] = useState("");
  const [policyByHost, setPolicyByHost] = useState<Record<string, MobileAutoAccountSwitchPolicy>>({});
  const [busy, setBusy] = useState(false);

  const expiredAccounts = accounts.filter((a) => classifyMobileAccountRowState(a) === "expired");

  const ensurePolicy = useCallback(async (hostId: string): Promise<MobileAutoAccountSwitchPolicy | null> => {
    if (policyByHost[hostId]) return policyByHost[hostId]!;
    try {
      const res = await invokeMobilePolicyGet(hostRpc, hostId);
      if (res?.policy) {
        setPolicyByHost((prev) => ({ ...prev, [hostId]: res.policy }));
        return res.policy;
      }
    } catch {
      /* host may not support policy yet */
    }
    return null;
  }, [policyByHost]);

  const handleRenameSubmit = useCallback(async () => {
    if (!renameTarget || !renameText.trim() || busy) return;
    setBusy(true);
    try {
      const res = await invokeMobileRenameAccount(hostRpc, renameTarget.hostId, {
        provider: renameTarget.acct.provider,
        accountId: renameTarget.acct.id,
        label: renameText.trim(),
      });
      setRenameTarget(null);
      setRenameText("");
      await onChanged(renameTarget.hostId, renameTarget.acct.provider, res.ok ? "已更新账号别名" : res.error || "重命名失败");
    } catch (err) {
      await onChanged(renameTarget.hostId, renameTarget.acct.provider, `重命名失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }, [busy, onChanged, renameTarget, renameText]);

  const handleTogglePause = useCallback(async (acct: RegisteredAccountView) => {
    const hid = acct.hostId || primaryHostId;
    if (!hid || busy) return;
    setBusy(true);
    try {
      const current = await ensurePolicy(hid);
      const nextPaused = toggleMobilePausedAccountId(current, acct.provider, acct.id);
      const res = await invokeMobilePolicySet(hostRpc, hid, { pausedAccountIds: nextPaused });
      if (res?.policy) setPolicyByHost((prev) => ({ ...prev, [hid]: res.policy }));
      const nowPaused = isMobileAccountPausedForAutoSwitch(res?.policy, acct.provider, acct.id);
      await onChanged(hid, acct.provider, nowPaused ? `已暂停 ${acct.label} 自动切入` : `已恢复 ${acct.label} 自动切入`);
    } catch (err) {
      await onChanged(hid, acct.provider, `更新自动切入失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }, [busy, ensurePolicy, onChanged, primaryHostId]);

  if (!primaryHostId) return null;

  return (
    <View testID="mobile-account-manage-strip" style={{ gap: 8 }}>
      {expiredAccounts.map((acct) => {
        const hid = acct.hostId || primaryHostId;
        return (
          <View key={`exp:${hid}:${acct.id}`} testID={`mobile-account-expired-${acct.id}`} style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: space.md, paddingVertical: 8, borderRadius: radius.md, backgroundColor: p.errorContainer, borderWidth: 1, borderColor: p.errorBorder }}>
            <MaterialCommunityIcons name="account-alert-outline" size={16} color={p.error} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.error }}>{acct.label} · 已过期</Text>
              <Text numberOfLines={1} style={{ fontSize: 11, color: p.muted }}>{PROVIDER_TITLES[acct.provider]} 登录态已失效</Text>
            </View>
            <Pressable
              testID={`mobile-account-relogin-${acct.id}`}
              accessibilityRole="button"
              onPress={() => setLoginTarget({ hostId: hid, provider: acct.provider, alias: acct.label, autoStart: true })}
              style={({ pressed }) => ({ paddingHorizontal: 10, paddingVertical: 6, borderRadius: radius.pill, backgroundColor: pressed ? p.primaryPressed : p.primary })}
            >
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: p.onPrimary }}>重新登录</Text>
            </Pressable>
          </View>
        );
      })}

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {(["google", "codex", "claude"] as const).map((prov) => (
          <Pressable
            key={prov}
            testID={`mobile-account-add-login-${prov}`}
            accessibilityRole="button"
            onPress={() => setLoginTarget({ hostId: primaryHostId, provider: prov })}
            style={({ pressed }) => ({ paddingHorizontal: 10, paddingVertical: 6, borderRadius: radius.pill, backgroundColor: pressed ? p.surface3 : p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, flexDirection: "row", alignItems: "center", gap: 4 })}
          >
            <MaterialCommunityIcons name="account-plus-outline" size={14} color={p.accentText} />
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: p.ink }}>登录 {PROVIDER_TITLES[prov]}</Text>
          </Pressable>
        ))}
        {accounts.length > 0 ? (
          <Pressable
            testID="mobile-account-quick-manage-btn"
            accessibilityRole="button"
            onPress={() => {
              const target = accounts.find((a) => !a.isActive) ?? accounts[0]!;
              setRenameTarget({ hostId: target.hostId || primaryHostId, acct: target });
              setRenameText(target.label);
            }}
            style={({ pressed }) => ({ paddingHorizontal: 10, paddingVertical: 6, borderRadius: radius.pill, backgroundColor: pressed ? p.surface3 : p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider })}
          >
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: p.muted }}>别名与自动切入</Text>
          </Pressable>
        ) : null}
      </View>

      {renameTarget ? (
        <View testID="mobile-account-rename-row" style={{ gap: 6, padding: space.sm, borderRadius: radius.md, backgroundColor: p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {ReactNative.TextInput ? (
              <ReactNative.TextInput
                testID="mobile-account-rename-input"
                value={renameText}
                onChangeText={setRenameText}
                placeholder="输入新别名"
                placeholderTextColor={p.faint}
                style={{ flex: 1, minHeight: 36, paddingHorizontal: 10, borderRadius: radius.sm, backgroundColor: p.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, color: p.ink, fontSize: 13 }}
              />
            ) : null}
            <Pressable disabled={busy || !renameText.trim()} onPress={() => void handleRenameSubmit()} style={{ paddingHorizontal: 12, minHeight: 36, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: p.primary }}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: p.onPrimary }}>保存</Text>
            </Pressable>
            <Pressable onPress={() => setRenameTarget(null)} style={{ paddingHorizontal: 8, minHeight: 36, justifyContent: "center" }}>
              <Text style={{ fontSize: 12, color: p.muted }}>取消</Text>
            </Pressable>
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {accounts.slice(0, 4).map((a) => {
              const hid = a.hostId || primaryHostId;
              const paused = isMobileAccountPausedForAutoSwitch(policyByHost[hid], a.provider, a.id);
              return (
                <Pressable key={`pause:${a.id}`} testID={`mobile-account-toggle-pause-${a.id}`} disabled={busy} onPress={() => void handleTogglePause(a)} style={{ paddingHorizontal: 9, paddingVertical: 5, borderRadius: radius.pill, backgroundColor: paused ? p.warnContainer : p.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider }}>
                  <Text style={{ fontSize: 11.5, color: paused ? p.warn : p.ink }}>
                    {a.label} · {paused ? "已暂停自动切换" : "暂停自动切入"}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}

      {loginTarget ? (
        <MobileAccountLoginCard
          hostId={loginTarget.hostId}
          provider={loginTarget.provider}
          providerTitle={PROVIDER_TITLES[loginTarget.provider]}
          initialAlias={loginTarget.alias}
          autoStart={loginTarget.autoStart}
          onCompleted={(captured) => {
            const { hostId, provider } = loginTarget;
            setLoginTarget(null);
            void onChanged(hostId, provider, captured ? `已登记新账号：${captured.label}` : "登录完成，已刷新账号列表");
          }}
          onClose={() => setLoginTarget(null)}
        />
      ) : null}
    </View>
  );
});
