/**
 * Mobile Lossless Multi-Server Switcher + Official Server Account Card.
 *
 * Keeps previously configured self-hosted & official server profiles (and their SecureStore
 * device tokens) intact so users can switch between servers in 1 tap without re-pairing or
 * losing their old server configuration.
 *
 * Strictly themed via `usePalette()`, zero emojis, zero raw tokens in UI or logs.
 */
import { memo, useCallback, useEffect, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { OFFICIAL_RELAY_DISPLAY_NAME } from "@herdr-pocket/protocol";
import { mobileRouter as router } from "../lib/routerReadiness";
import { classifyMobileServerMode } from "../lib/mobileUiHelpers";
import type { SavedMobileServerProfile } from "../lib/mobileServerProfiles";
import { getMobileServerProfilesManager } from "../lib/mobileServerProfileRuntime";
import { useSettings } from "../lib/store";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";
import { MobileOfficialServerSwitchCard, type MobileOfficialServerSwitchCardProps } from "./MobileOfficialServerSwitchCard";

export interface MobileServerSwitcherCardProps extends MobileOfficialServerSwitchCardProps {
  onSwitched?: () => void;
}

export const MobileServerSwitcherCard = memo(function MobileServerSwitcherCard(props: MobileServerSwitcherCardProps) {
  const p = usePalette();
  const currentServer = useSettings((s) => s.server);
  const currentDeviceId = useSettings((s) => s.deviceId);
  const [profiles, setProfiles] = useState<SavedMobileServerProfile[]>([]);
  const [switchingUrl, setSwitchingUrl] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const reloadProfiles = useCallback(async () => {
    const mgr = getMobileServerProfilesManager();
    await mgr.archiveActiveProfile().catch(() => undefined);
    const list = await mgr.loadProfiles();
    setProfiles(list);
  }, []);

  useEffect(() => {
    void reloadProfiles();
    const mgr = getMobileServerProfilesManager();
    return mgr.subscribe(() => {
      void mgr.loadProfiles().then(setProfiles).catch(() => undefined);
    });
  }, [currentDeviceId, currentServer, reloadProfiles]);

  const normalizedCurrent = (currentServer ?? "").trim().replace(/\/+$/, "").toLowerCase();
  const otherProfiles = profiles.filter((item) => item.server.trim().replace(/\/+$/, "").toLowerCase() !== normalizedCurrent);

  const handleSwitch = useCallback(
    async (profile: SavedMobileServerProfile) => {
      if (switchingUrl) return;
      setSwitchingUrl(profile.server);
      setNotice(null);
      try {
        const res = await getMobileServerProfilesManager().switchToServer(profile.server);
        if (res.ok) {
          setNotice("已切换服务器，原服务器连接已保留");
          props.onSwitched?.();
        } else {
          setNotice("该服务器登录凭证已失效，请重新扫码配对");
        }
      } catch {
        setNotice("切换服务器失败，请稍后重试");
      } finally {
        setSwitchingUrl(null);
      }
    },
    [props, switchingUrl],
  );

  const handleRemove = useCallback(async (profile: SavedMobileServerProfile) => {
    await getMobileServerProfilesManager().removeProfile(profile.server).catch(() => undefined);
  }, []);

  return (
    <View testID="mobile-server-switcher-wrap" style={{ gap: space.sm }}>
      <MobileOfficialServerSwitchCard
        {...props}
        onSwitched={() => {
          void reloadProfiles();
          props.onSwitched?.();
        }}
      />

      {otherProfiles.length > 0 ? (
        <View
          testID="mobile-saved-servers-card"
          style={[styles.card, { backgroundColor: p.surface, borderColor: p.divider }]}
        >
          <View style={styles.headerRow}>
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text style={[styles.title, { color: p.ink }]}>已保存的服务器（{otherProfiles.length}）</Text>
              <Text style={[styles.sub, { color: p.muted }]}>一键切回已配对的旧服或官方服，互不覆盖连接信息</Text>
            </View>
            <Pressable
              testID="mobile-add-other-server-btn"
              accessibilityRole="button"
              accessibilityLabel="连接其他服务器"
              onPress={() => router.push("/connect")}
              style={({ pressed }) => [
                styles.addBtn,
                { backgroundColor: pressed ? p.surface3 : p.surface2, borderColor: p.divider },
              ]}
            >
              <MaterialCommunityIcons name="plus" size={14} color={p.ink} />
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: p.ink }}>添加</Text>
            </Pressable>
          </View>

          {otherProfiles.map((item) => {
            const mode = classifyMobileServerMode(item.server);
            const busy = switchingUrl === item.server;
            const title = item.kind === "official" ? OFFICIAL_RELAY_DISPLAY_NAME : mode.label;
            return (
              <View
                key={item.server}
                testID={`mobile-saved-server-row-${item.kind}`}
                style={[styles.row, { backgroundColor: p.surface2, borderColor: p.divider }]}
              >
                <View style={[styles.iconBox, { backgroundColor: p.surface, borderColor: p.divider }]}>
                  <MaterialCommunityIcons name={item.kind === "official" ? "cloud-outline" : mode.icon} size={16} color={p.accentText} />
                </View>
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.ink }}>
                    {title}
                  </Text>
                  <Text numberOfLines={1} style={{ fontFamily: fonts.mono, fontSize: 11, color: p.muted }}>
                    {item.deviceName}
                  </Text>
                </View>
                <Pressable
                  testID={`mobile-switch-saved-server-${item.kind}`}
                  accessibilityRole="button"
                  accessibilityLabel={`切换到 ${title}`}
                  disabled={switchingUrl !== null}
                  onPress={() => void handleSwitch(item)}
                  style={({ pressed }) => [
                    styles.switchBtn,
                    { backgroundColor: pressed ? p.surface3 : p.accentContainer, borderColor: p.accentBorder, opacity: switchingUrl !== null && !busy ? 0.5 : 1 },
                  ]}
                >
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: p.accentText }}>
                    {busy ? "切换中…" : "切换"}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`移除已保存的 ${title}`}
                  disabled={switchingUrl !== null}
                  onPress={() => void handleRemove(item)}
                  hitSlop={6}
                  style={{ padding: 4 }}
                >
                  <MaterialCommunityIcons name="close" size={15} color={p.faint} />
                </Pressable>
              </View>
            );
          })}

          {notice ? (
            <Text testID="mobile-saved-server-notice" style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.accentText }}>
              {notice}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  card: { borderRadius: radius.card, borderWidth: 1, padding: space.md, gap: space.sm },
  headerRow: { flexDirection: "row", alignItems: "center", gap: space.sm },
  title: { fontFamily: fonts.bodyBold, fontSize: 13.5 },
  sub: { fontFamily: fonts.body, fontSize: 11.5 },
  addBtn: { flexDirection: "row", alignItems: "center", gap: 3, paddingHorizontal: 10, paddingVertical: 5, borderRadius: radius.pill, borderWidth: 1 },
  row: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 8, borderRadius: radius.md, borderWidth: 1 },
  iconBox: { width: 30, height: 30, borderRadius: 9, borderWidth: 1, alignItems: "center", justifyContent: "center" },
  switchBtn: { paddingHorizontal: 11, paddingVertical: 5, borderRadius: radius.pill, borderWidth: 1 },
});
