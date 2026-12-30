import { memo, useMemo } from "react";
import { Image, View, type ImageSourcePropType } from "react-native";
import { isLiveAvatarId, type LiveAvatarRigConfigV1 } from "@herdr-pocket/protocol";
import {
  DEFAULT_MOBILE_COMPANION_ID,
  normalizeMobileCompanionId,
  resolveMobileCompanionStaticPosterPath,
} from "../lib/mobileCompanion";
import { MOBILE_LIVE_AVATAR_ASSETS } from "../lib/liveAvatarPresets";
import { useSettings } from "../lib/store";
import { usePalette } from "../theme/theme";
import { resolveMobileCompanionStaticPoster } from "./MobileLivingCompanion";

export const MOBILE_BRAND_DEFAULT_AVATAR: ImageSourcePropType = require("../../assets/brand/logo.png");

export interface MobileProductBrandAvatarResolution {
  sourceKind: "live-diy" | "official";
  avatarId: string;
  assetPath: string;
  customImageUri?: string;
}

const SAFE_BRAND_CUSTOM_URI_RE =
  /^(?:data:image\/(?:png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=\s]+|https?:\/\/\S+|file:\/\/\S+)$/i;

/**
 * Pure helper resolving which product/brand avatar Mobile displays for the active assistant/DIY config.
 * Supports `rig.presetId === "custom-upload"` with validated `customImageDataUrl` / `customSourceDataUrl`.
 */
export function resolveMobileProductBrandAvatarMeta(state: {
  companionId?: string | null;
  lastBuiltInCompanionId?: string | null;
  liveAvatarDiyEnabled?: boolean;
  liveAvatarRig?: (LiveAvatarRigConfigV1 & { customImageDataUrl?: string | null; customSourceDataUrl?: string | null }) | null;
  customImageDataUrl?: string | null;
}): MobileProductBrandAvatarResolution {
  const activeId = (state.companionId ?? DEFAULT_MOBILE_COMPANION_ID).trim();
  if (state.liveAvatarDiyEnabled && isLiveAvatarId(activeId) && state.liveAvatarRig) {
    if (state.liveAvatarRig.presetId === "custom-upload") {
      const candidate = (state.customImageDataUrl ?? state.liveAvatarRig.customImageDataUrl ?? state.liveAvatarRig.customSourceDataUrl ?? "").trim();
      if (candidate && SAFE_BRAND_CUSTOM_URI_RE.test(candidate)) {
        return {
          sourceKind: "live-diy",
          avatarId: activeId,
          assetPath: "custom-upload",
          customImageUri: candidate,
        };
      }
    }
    const preset =
      state.liveAvatarRig.presetId === "custom-upload" ? "cloud-lamb" : state.liveAvatarRig.presetId;
    return {
      sourceKind: "live-diy",
      avatarId: activeId,
      assetPath: `live-rigs/${preset}/preview.webp`,
    };
  }
  const builtInId = normalizeMobileCompanionId(
    isLiveAvatarId(activeId) ? state.lastBuiltInCompanionId : activeId,
  );
  return {
    sourceKind: "official",
    avatarId: builtInId,
    assetPath:
      builtInId === DEFAULT_MOBILE_COMPANION_ID
        ? "brand/logo.png"
        : resolveMobileCompanionStaticPosterPath(builtInId),
  };
}

/**
 * Lightweight Mobile `<ProductBrandAvatar />` on pure `#FFFFFF` white background:
 * - Default: 1st full-color Xiaoyang on `#FFFFFF`;
 * - Official companion selected: displays that companion on `#FFFFFF`;
 * - Live2D DIY enabled & selected: follows the DIY avatar's static thumbnail (0 animation/GPU overhead).
 */
export const ProductBrandAvatar = memo(function ProductBrandAvatar({
  size = 40,
  active = false,
  rounded = "circle",
  accessibilityLabel = "Atmamis",
}: {
  size?: number;
  active?: boolean;
  rounded?: "circle" | "squircle";
  accessibilityLabel?: string;
}) {
  const p = usePalette();
  const companionId = useSettings((s) => s.companionId);
  const lastBuiltInCompanionId = useSettings((s) => s.lastBuiltInCompanionId);
  const liveAvatarDiyEnabled = useSettings((s) => s.liveAvatarDiyEnabled);
  const liveAvatarRig = useSettings((s) => s.liveAvatarRig);

  const meta = useMemo(
    () =>
      resolveMobileProductBrandAvatarMeta({
        companionId,
        lastBuiltInCompanionId,
        liveAvatarDiyEnabled,
        liveAvatarRig,
      }),
    [companionId, lastBuiltInCompanionId, liveAvatarDiyEnabled, liveAvatarRig],
  );

  const source: ImageSourcePropType = useMemo(() => {
    if (meta.sourceKind === "live-diy") {
      if (meta.customImageUri) return { uri: meta.customImageUri };
      return MOBILE_LIVE_AVATAR_ASSETS[meta.assetPath] ?? MOBILE_BRAND_DEFAULT_AVATAR;
    }
    if (meta.avatarId === DEFAULT_MOBILE_COMPANION_ID) {
      return MOBILE_BRAND_DEFAULT_AVATAR;
    }
    return resolveMobileCompanionStaticPoster(meta.avatarId, "idle");
  }, [meta]);

  const borderRadius = rounded === "circle" ? size / 2 : Math.max(6, Math.round(size * 0.25));
  const innerSize = Math.max(1, size - 2);
  const innerRadius = rounded === "circle" ? innerSize / 2 : Math.max(4, borderRadius - 1);

  return (
    <View
      accessible
      accessibilityRole="image"
      accessibilityLabel={accessibilityLabel}
      style={{
        width: size,
        height: size,
        borderRadius,
        backgroundColor: "#FFFFFF",
        borderWidth: active ? 1.5 : 1,
        borderColor: active ? p.primary : p.divider,
        overflow: "hidden",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Image
        source={source}
        resizeMode="cover"
        fadeDuration={0}
        style={{ width: innerSize, height: innerSize, borderRadius: innerRadius }}
      />
    </View>
  );
});
