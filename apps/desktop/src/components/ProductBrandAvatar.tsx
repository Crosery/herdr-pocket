import { memo, type CSSProperties } from "react";
import {
  assistantAvatarStore,
  resolveProductBrandAvatar,
} from "../lib/assistantAvatarStore";
import { assetUrl } from "../lib/bridge";

/**
 * Maximum side length (px) strictly guaranteed to render as a lightweight static `<img>`
 * (zero WebGL contexts, zero canvas allocations, zero animation loops).
 */
export const PRODUCT_BRAND_AVATAR_STATIC_MAX_PX = 44;

export interface ProductBrandAvatarProps {
  /** Square side length in CSS pixels (default 20). */
  size?: number;
  className?: string;
  alt?: string;
  /** Border radius override; defaults to a crisp squircle (~25% of size). */
  radius?: number | string;
  testId?: string;
  style?: CSSProperties;
}

/**
 * Unified product/brand avatar driven live by `assistantAvatarStore`:
 * - Default: 1st official full-color Xiaoyang on pure `#FFFFFF` white background;
 * - Official companion selected: displays that exact companion on pure `#FFFFFF`;
 * - Live2D DIY or custom photo selected: follows that exact DIY/custom avatar everywhere;
 * - Always renders a lightweight static `<img>` at `<= 44px` (0 extra WebGL contexts).
 */
export const ProductBrandAvatar = memo(function ProductBrandAvatar({
  size = 20,
  className,
  alt = "",
  radius,
  testId,
  style,
}: ProductBrandAvatarProps) {
  const avatarId = assistantAvatarStore.use((s) => s.avatarId);
  const lastBuiltInAvatarId = assistantAvatarStore.use((s) => s.lastBuiltInAvatarId);
  const customAvatars = assistantAvatarStore.use((s) => s.customAvatars);
  const liveAvatarDiyEnabled = assistantAvatarStore.use((s) => s.liveAvatarDiyEnabled);
  const liveAvatarRig = assistantAvatarStore.use((s) => s.liveAvatarRig);
  const liveAvatarSnapshotDataUrl = assistantAvatarStore.use((s) => s.liveAvatarSnapshotDataUrl);
  const liveAvatarCustomSourceDataUrl = assistantAvatarStore.use((s) => s.liveAvatarCustomSourceDataUrl);

  const resolved = resolveProductBrandAvatar(assetUrl, {
    avatarId,
    lastBuiltInAvatarId,
    customAvatars,
    liveAvatarDiyEnabled,
    liveAvatarRig,
    liveAvatarSnapshotDataUrl,
    liveAvatarCustomSourceDataUrl,
    customName: "",
    customMotionPacks: {},
  });

  const resolvedRadius = radius ?? Math.max(4, Math.round(size * 0.25));

  return (
    <img
      src={resolved.src}
      alt={alt}
      width={size}
      height={size}
      draggable={false}
      decoding="sync"
      className={className}
      data-testid={testId}
      data-product-brand-avatar="true"
      data-avatar-kind={resolved.sourceKind}
      data-avatar-id={resolved.avatarId}
      style={{
        width: size,
        height: size,
        borderRadius: resolvedRadius,
        backgroundColor: "#FFFFFF",
        objectFit: "cover",
        display: "block",
        flexShrink: 0,
        ...style,
      }}
    />
  );
});
