/**
 * Unified 3-tab middle directory pane (伙伴 | 通讯录) for Native Mobile Companion Phone.
 * - Purely controlled by parent navigation state (`section` + `onSelectSection`) — NEVER runs an effect
 *   that overwrites `team.route`, so `发起群聊` / `新建专项` / `群详情` / Back all work cleanly on one stack.
 * - Main phone owns E2EE Partners (`MobilePhonePartnerTab`) alongside Internal Contacts (`MobileTeamPane`).
 * - Specialist phones default to Internal Contacts (`MobileTeamPane`) and never inherit main's partner account.
 */
import { memo } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { MobilePhoneSkinPalette } from "../lib/mobilePhoneSkins";
import type { MobilePhoneSeat } from "../lib/mobilePhoneTeam";
import { fonts } from "../theme/tokens";
import { MobilePhonePartnerTab } from "./MobilePhonePartnerTab";
import { MobileTeamPane } from "./mobilePhoneTeam";
import type { MobileTeam } from "./mobilePhoneTeamSession";

export type MobilePhoneUnifiedBottomTabId = "messages" | "partners" | "contacts" | "activity" | "sources";

export function resolveMobilePhoneUnifiedBottomTabs(teaEnabled: boolean): readonly MobilePhoneUnifiedBottomTabId[] {
  return teaEnabled ? ["messages", "partners", "activity", "sources"] : ["messages", "contacts", "activity", "sources"];
}

export interface MobilePhoneDirectoryPaneProps {
  section: "partners" | "contacts";
  onSelectSection: (next: "partners" | "contacts") => void;
  isMain: boolean;
  partnersEnabled: boolean;
  assistantId: string;
  assistantName: string;
  skin: MobilePhoneSkinPalette;
  isDark: boolean;
  reducedMotion: boolean;
  team: MobileTeam;
  seats: readonly MobilePhoneSeat[];
  onSelectSeat: (id: string) => void;
  onSwitchToMainPartners: () => void;
  onOpenPartnerRoom: (roomId: string) => void;
  onActivityPing?: (label: string) => void;
  onRegisterBackHandler?: (handler: (() => boolean) | null) => void;
}

export const MobilePhoneDirectoryPane = memo(function MobilePhoneDirectoryPane({
  section,
  onSelectSection,
  isMain,
  partnersEnabled,
  assistantId,
  assistantName,
  skin,
  isDark,
  reducedMotion,
  team,
  seats,
  onSelectSeat,
  onSwitchToMainPartners,
  onOpenPartnerRoom,
  onActivityPing,
  onRegisterBackHandler,
}: MobilePhoneDirectoryPaneProps) {
  return (
    <View testID="mobile-phone-directory-pane" style={styles.root}>
      <View testID="mobile-phone-directory-switch" style={[styles.switchBar, { borderBottomColor: skin.line, backgroundColor: skin.screen }]}>
        <Pressable
          testID="mobile-phone-dir-partners"
          accessibilityRole="tab"
          accessibilityState={{ selected: section === "partners" }}
          onPress={() => onSelectSection("partners")}
          style={[styles.pill, { backgroundColor: section === "partners" ? skin.onlineSoft : skin.surfaceSoft, borderColor: section === "partners" ? skin.online : skin.line }]}
        >
          <Text style={{ fontFamily: section === "partners" ? fonts.bodyBold : fonts.bodySemi, fontSize: 11.5, color: section === "partners" ? skin.online : skin.muted }}>
            伙伴{isMain && !partnersEnabled ? " · 未开启" : ""}
          </Text>
        </Pressable>
        <Pressable
          testID="mobile-phone-dir-contacts"
          accessibilityRole="tab"
          accessibilityState={{ selected: section === "contacts" }}
          onPress={() => onSelectSection("contacts")}
          style={[styles.pill, { backgroundColor: section === "contacts" ? skin.onlineSoft : skin.surfaceSoft, borderColor: section === "contacts" ? skin.online : skin.line }]}
        >
          <Text style={{ fontFamily: section === "contacts" ? fonts.bodyBold : fonts.bodySemi, fontSize: 11.5, color: section === "contacts" ? skin.online : skin.muted }}>
            通讯录
          </Text>
        </Pressable>
      </View>

      {section === "contacts" ? (
        <MobileTeamPane
          key={team.scope}
          team={team}
          seats={seats}
          skin={skin}
          select={onSelectSeat}
          partners={() => {
            if (isMain) onSelectSection("partners");
            else onSwitchToMainPartners();
          }}
        />
      ) : isMain ? (
        <MobilePhonePartnerTab
          skin={skin}
          isDark={isDark}
          assistantId={assistantId}
          assistantName={assistantName}
          onRegisterBackHandler={onRegisterBackHandler}
          reducedMotion={reducedMotion}
          onOpenPartnerRoom={onOpenPartnerRoom}
          onActivityPing={onActivityPing}
        />
      ) : (
        <View testID="mobile-phone-specialist-partner-notice" style={styles.emptyWrap}>
          <View style={[styles.emptyCard, { backgroundColor: skin.surfaceSoft, borderColor: skin.line }]}>
            <MaterialCommunityIcons name="account-heart-outline" size={24} color={skin.online} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: skin.ink }}>这部手机未绑定伙伴</Text>
            <Text style={{ fontSize: 12, color: skin.muted, textAlign: "center", lineHeight: 18 }}>
              伙伴账号仅属于主助理的随身手机，不会与「{assistantName}」共享。可在上方「通讯录」查看内部成员与群聊。
            </Text>
            <Pressable
              testID="mobile-phone-switch-main-partners"
              accessibilityRole="button"
              onPress={onSwitchToMainPartners}
              style={[styles.ctaBtn, { backgroundColor: skin.onlineSoft, borderColor: skin.online }]}
            >
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: skin.online }}>切到主助理的手机</Text>
            </Pressable>
          </View>
        </View>
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  root: { flex: 1 },
  switchBar: { flexDirection: "row", gap: 6, paddingHorizontal: 10, paddingVertical: 6, borderBottomWidth: 1 },
  pill: { flex: 1, alignItems: "center", justifyContent: "center", paddingVertical: 6, borderRadius: 9, borderWidth: 1 },
  emptyWrap: { flex: 1, padding: 14, justifyContent: "center" },
  emptyCard: { padding: 18, borderRadius: 14, borderWidth: 1, alignItems: "center", gap: 9 },
  ctaBtn: { marginTop: 4, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 10, borderWidth: 1 },
});
