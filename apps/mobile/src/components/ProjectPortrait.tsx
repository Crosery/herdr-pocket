import * as Native from "react-native";
import { Text } from "react-native-paper";
import type { BotAvatarId, ProjectBotRecord } from "@herdr-pocket/protocol";
import { fonts, radius, type Palette } from "../theme/tokens";
import { resolveDistinctAssistantGlyph } from "../lib/mobilePhoneAvatars";

// Metro requires literal asset paths. A new protocol avatar is a compile error until bundled.
const portraits = {
  "xiaoyang-color": () => require("../../assets/companions/color-xiaoyang/default.webp"),
  "fox-architect": () => require("../../assets/companions/posters/fox-architect.webp"),
  "kuro-cat": () => require("../../assets/companions/posters/kuro-cat.webp"),
  "panda-ops": () => require("../../assets/companions/posters/panda-ops.webp"),
  "shiba-dev": () => require("../../assets/companions/posters/shiba-dev.webp"),
  "xiaoyang-night": () => require("../../assets/companions/posters/xiaoyang-night.webp"),
  "alpaca-cloud": () => require("../../assets/bot-avatars/alpaca-cloud.webp"),
  "bear-mentor": () => require("../../assets/bot-avatars/bear-mentor.webp"),
  "bunny-pm": () => require("../../assets/bot-avatars/bunny-pm.webp"),
  "calico-writer": () => require("../../assets/bot-avatars/calico-writer.webp"),
  "corgi-frontend": () => require("../../assets/bot-avatars/corgi-frontend.webp"),
  "deer-design": () => require("../../assets/bot-avatars/deer-design.webp"),
  "dolphin-flow": () => require("../../assets/bot-avatars/dolphin-flow.webp"),
  "dragon-chief": () => require("../../assets/bot-avatars/dragon-chief.webp"),
  "duck-helper": () => require("../../assets/bot-avatars/duck-helper.webp"),
  "hamster-release": () => require("../../assets/bot-avatars/hamster-release.webp"),
  "hedgehog-guard": () => require("../../assets/bot-avatars/hedgehog-guard.webp"),
  "husky-debug": () => require("../../assets/bot-avatars/husky-debug.webp"),
  "koala-calm": () => require("../../assets/bot-avatars/koala-calm.webp"),
  "otter-qa": () => require("../../assets/bot-avatars/otter-qa.webp"),
  "owl-research": () => require("../../assets/bot-avatars/owl-research.webp"),
  "penguin-sec": () => require("../../assets/bot-avatars/penguin-sec.webp"),
  "redpanda-data": () => require("../../assets/bot-avatars/redpanda-data.webp"),
  "squirrel-fast": () => require("../../assets/bot-avatars/squirrel-fast.webp"),
} satisfies Record<BotAvatarId, () => Native.ImageSourcePropType>;

export { resolveDistinctAssistantGlyph as resolveDistinctPortraitGlyph };

type Portrait = Pick<ProjectBotRecord, "name" | "avatarId">;
export function ProjectPortrait({ bot, size, palette }: { bot: Portrait; size: number; palette: Palette }) {
  const id = bot.avatarId;
  const source = id && Object.hasOwn(portraits, id) ? portraits[id as BotAvatarId]() : undefined;
  return source ? <Native.Image accessible={false} source={source} resizeMode="contain"
    style={{ width:size, height:size, borderRadius:radius.pill }} /> : (
    <Text numberOfLines={1} style={{ color:palette.ink, fontFamily:fonts.bodyBold }}>
      {resolveDistinctAssistantGlyph(bot.name)}
    </Text>
  );
}
