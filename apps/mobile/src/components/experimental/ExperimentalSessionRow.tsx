import { memo } from "react";
import { StyleSheet, View } from "react-native";
import type { Agent } from "@herdr-pocket/protocol";
import { MobileSessionRow } from "../MobileSessionRow";
import { HarnessAvatar } from "../ui";
import { sameAgentRowFields } from "../../lib/mobileRenderStability";
import { usePalette } from "../../theme/theme";
import { radius, space } from "../../theme/tokens";

export interface ExperimentalSessionRowProps {
  agent: Agent;
  online: boolean;
  hostName: string | null;
  showSpaceName?: boolean;
  showDivider: boolean;
  firstInCard: boolean;
  lastInCard: boolean;
  accentCard: boolean;
  minuteBucket: number;
  onOpen: (agent: Agent) => void;
  onOpenTerminal?: (agent: Agent) => void;
  onCopyPath?: (agent: Agent) => void;
  onLongPressPreview?: (agent: Agent) => void;
}

export function sameExperimentalSessionRowProps(
  a: ExperimentalSessionRowProps,
  b: ExperimentalSessionRowProps,
): boolean {
  return (
    a.online === b.online &&
    a.hostName === b.hostName &&
    a.showSpaceName === b.showSpaceName &&
    a.showDivider === b.showDivider &&
    a.firstInCard === b.firstInCard &&
    a.lastInCard === b.lastInCard &&
    a.accentCard === b.accentCard &&
    a.minuteBucket === b.minuteBucket &&
    a.onOpen === b.onOpen &&
    a.onOpenTerminal === b.onOpenTerminal &&
    a.onCopyPath === b.onCopyPath &&
    a.onLongPressPreview === b.onLongPressPreview &&
    sameAgentRowFields(a.agent, b.agent)
  );
}

export const ExperimentalSessionRow = memo(function ExperimentalSessionRow({
  agent,
  online,
  hostName,
  showSpaceName = true,
  showDivider,
  firstInCard,
  lastInCard,
  accentCard,
  onOpen,
  onOpenTerminal,
  onCopyPath,
  onLongPressPreview,
}: ExperimentalSessionRowProps) {
  const p = usePalette();
  const cardBorderColor = accentCard ? p.accentBorder : p.divider;
  return (
    <View
      style={{
        backgroundColor: p.surface,
        borderLeftWidth: StyleSheet.hairlineWidth,
        borderRightWidth: StyleSheet.hairlineWidth,
        borderLeftColor: cardBorderColor,
        borderRightColor: cardBorderColor,
        borderTopWidth: firstInCard ? StyleSheet.hairlineWidth : 0,
        borderTopColor: cardBorderColor,
        borderBottomWidth: lastInCard ? StyleSheet.hairlineWidth : 0,
        borderBottomColor: cardBorderColor,
        borderTopLeftRadius: firstInCard ? radius.card : 0,
        borderTopRightRadius: firstInCard ? radius.card : 0,
        borderBottomLeftRadius: lastInCard ? radius.card : 0,
        borderBottomRightRadius: lastInCard ? radius.card : 0,
        overflow: "hidden",
        marginBottom: lastInCard ? space.md : 0,
      }}
    >
      <MobileSessionRow
        agent={agent}
        online={online}
        palette={p}
        avatar={<HarnessAvatar harness={agent.harness} isShell={agent.isShell} dim={!online} size={34} />}
        hostName={hostName}
        showSpaceName={showSpaceName}
        showDivider={showDivider && !firstInCard}
        inNeedsYouSection={accentCard}
        onPress={onOpen}
        onOpenTerminal={onOpenTerminal}
        onCopyPath={onCopyPath}
        onLongPressPreview={onLongPressPreview}
      />
    </View>
  );
}, sameExperimentalSessionRowProps);
