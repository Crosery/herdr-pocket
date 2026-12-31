/**
 * Concise error-title classifier & non-blocking Swarm partial-failure warning banner for mobile detail view.
 */
import { View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { classifyAgentErrorKind, type Agent } from "@herdr-pocket/protocol";
import { fonts, radius, space, type Palette } from "../theme/tokens";

export function describeMobileAgentErrorTitle(agent: Pick<Agent, "statusNote" | "errorKind">): string {
  switch (classifyAgentErrorKind(agent.statusNote, agent.errorKind)) {
    case "quota": return "额度已耗尽";
    case "credits": return "余额/积分不足";
    case "rate_limit": return "触发限流，已暂停运行";
    case "network": return "网络异常已暂停";
    case "auth": return "登录/鉴权失效";
    case "provider": return "模型服务异常";
    default: return "它出错停下了";
  }
}

export function MobileSwarmWarningBanner({
  agent,
  palette: p,
  marginLeft,
  marginRight,
}: {
  agent: Pick<Agent, "subagentsFailed" | "warningNote">;
  palette: Palette;
  marginLeft: number;
  marginRight: number;
}) {
  const failedSubagents = Math.max(0, agent.subagentsFailed ?? 0);
  if (failedSubagents <= 0 && !agent.warningNote?.trim()) return null;
  const warnText = agent.warningNote?.trim() || `有 ${failedSubagents} 个子任务执行失败`;
  return (
    <View
      accessibilityLiveRegion="polite"
      testID="mobile-swarm-warning-card"
      style={{
        marginLeft,
        marginRight,
        marginBottom: space.sm,
        backgroundColor: p.errorContainer,
        borderRadius: radius.card,
        paddingHorizontal: space.md,
        paddingVertical: space.sm,
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
      }}
    >
      <MaterialCommunityIcons name="alert-circle-outline" size={16} color={p.error} />
      <Text numberOfLines={2} style={{ flex: 1, minWidth: 0, fontFamily: fonts.bodySemi, fontSize: 13, color: p.error }}>
        {warnText}
      </Text>
    </View>
  );
}
