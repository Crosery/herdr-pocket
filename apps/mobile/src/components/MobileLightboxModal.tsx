/**
 * Full-screen interactive media lightbox for Mobile (`apps/mobile` iOS & Android),
 * mirroring Desktop `PocketLightbox`:
 * - Frosted dark theater scrim with safe-area header (filename, `W × H`, size, `i / N`, close)
 * - Pinch / double-tap / button zoom (`- / % / + / 适应 / 原尺寸 / 旋转 90° / 底纹`)
 * - Smooth clamped 2D panning when zoomed, swipe & `← / →` gallery navigation, thumbnail strip
 * - Copy path (`expo-clipboard`) and open/save via `PocketNative.openCachedMediaFile` or HTTP(S) URL
 */
import { useCallback, useMemo, useState } from "react";
import { Image, Linking, Modal, Pressable, ScrollView, View } from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Clipboard from "expo-clipboard";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { PocketNative } from "../../modules/pocket-native";
import {
  MOBILE_LIGHTBOX_FIT_ZOOM,
  MOBILE_LIGHTBOX_ROTATION_STEP_DEG,
  MOBILE_LIGHTBOX_ZOOM_EPSILON,
  clampLightboxZoom,
  computeFittedImageBox,
  decodeBase64ToBytes,
  formatLightboxMeta,
  formatLightboxZoomPercent,
  formatMobileByteSize,
  inferMobilePreviewMime,
  isLightboxSize,
  normalizeRotationDeg,
  stepLightboxZoom,
  wrapLightboxIndex,
  type LightboxSize,
} from "../lib/filePreview";
import { horizontalPad } from "../lib/layoutMetrics";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";
import { MobileInteractiveImageStage } from "./MobileRichPreviewRenderers";
import { PocketSpinner } from "./pocket";
import { PocketToast } from "./ui";

export interface MobileLightboxItem {
  id: string;
  name: string;
  /** Image URI (`data:...`, `http(s)://...`, or `file://...`). */
  uri?: string;
  /** Optional file path shown in copy-path action. */
  path?: string;
  /** Optional MIME type (e.g. `image/png`, `image/jpeg`). */
  mime?: string;
  /** Optional raw byte size for header metadata (`736 KB`). */
  sizeBytes?: number;
  /** Optional pre-formatted size string. */
  sizeLabel?: string;
  /** Optional known natural pixel dimensions. */
  width?: number;
  height?: number;
}

export interface MobileLightboxModalProps {
  visible: boolean;
  items: readonly MobileLightboxItem[];
  index: number;
  onIndexChange?: (nextIndex: number) => void;
  onClose: () => void;
  /** Optional custom external open/save handler (e.g. from `MobileFileViewerModal`). */
  onOpenExternal?: (item: MobileLightboxItem) => void | Promise<void>;
  /** True while the active item URI is being downloaded asynchronously. */
  loadingItem?: boolean;
  /** Optional status text displayed during asynchronous download. */
  loadingLabel?: string;
  /** Optional error text for the active item. */
  errorText?: string | null;
}

const DATA_URI_BASE64_RE = /^data:([^;,]+);base64,([A-Za-z0-9+/=_\s-]+)$/i;
const HTTP_URL_RE = /^https?:\/\//i;
const THEATER_SCRIM = "rgba(11, 12, 17, 0.94)";
const THEATER_GLASS = "rgba(26, 28, 36, 0.88)";
const THEATER_GLASS_ACTIVE = "rgba(44, 48, 60, 0.94)";
const THEATER_BORDER = "rgba(255, 255, 255, 0.14)";
const THEATER_INK = "#F4F4F5";
const THEATER_MUTED = "rgba(244, 244, 245, 0.72)";
const LIGHTBOX_THUMB_SIZE = 44;
const LIGHTBOX_TOAST_DURATION_MS = 1800;

function sanitizeCacheFileName(name: string, mime: string): string {
  const clean = name.replace(/[\\/:*?"<>|]/g, "_").trim() || "image";
  if (/\.[a-z0-9]{2,5}$/i.test(clean)) return clean;
  const sub = mime.split("/")[1]?.split("+")[0]?.toLowerCase() ?? "png";
  const ext = sub === "jpeg" ? "jpg" : sub;
  return `${clean}.${ext}`;
}

export function MobileLightboxModal({
  visible,
  items,
  index,
  onIndexChange,
  onClose,
  onOpenExternal,
  loadingItem = false,
  loadingLabel,
  errorText = null,
}: MobileLightboxModalProps) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const count = items.length;
  const safeIndex = wrapLightboxIndex(index, count);
  const current = count > 0 ? items[safeIndex] : undefined;

  const [scale, setScale] = useState(MOBILE_LIGHTBOX_FIT_ZOOM);
  const [rotationDeg, setRotationDeg] = useState(0);
  const [checker, setChecker] = useState(false);
  const [stage, setStage] = useState<LightboxSize>({ w: 0, h: 0 });
  const [decoded, setDecoded] = useState<LightboxSize | null>(null);
  const [openingExternal, setOpeningExternal] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const initialNatural = useMemo<LightboxSize | null>(
    () => {
      const size = { w: current?.width ?? 0, h: current?.height ?? 0 };
      return isLightboxSize(size) ? size : null;
    },
    [current?.height, current?.width],
  );

  const natural = initialNatural ?? decoded;

  // Late metadata for the same item must not reset a gesture or rotation.
  const [shown, setShown] = useState({ id: current?.id, uri: current?.uri, visible });
  if (shown.id !== current?.id || shown.uri !== current?.uri || shown.visible !== visible) {
    setShown({ id: current?.id, uri: current?.uri, visible });
    setScale(MOBILE_LIGHTBOX_FIT_ZOOM);
    setRotationDeg(0);
    setDecoded(null);
  }

  const fitted = useMemo(
    () => computeFittedImageBox(natural, stage, rotationDeg),
    [natural, rotationDeg, stage],
  );
  const isAtFit = Math.abs(scale - MOBILE_LIGHTBOX_FIT_ZOOM) <= MOBILE_LIGHTBOX_ZOOM_EPSILON;
  const isAtActual =
    natural !== null && Math.abs(scale - fitted.actualScale) <= MOBILE_LIGHTBOX_ZOOM_EPSILON;

  const go = useCallback(
    (delta: 1 | -1) => {
      if (count < 2 || !onIndexChange) return;
      onIndexChange(wrapLightboxIndex(safeIndex + delta, count));
    },
    [count, onIndexChange, safeIndex],
  );

  const handleCopyPath = useCallback(() => {
    const targetPath = current?.path;
    if (!targetPath) return;
    void Clipboard.setStringAsync(targetPath).then(() => {
      setToastMsg("已复制文件路径");
    });
  }, [current?.path]);

  const canOpenExternally = Boolean(
    onOpenExternal ||
      (current?.uri && HTTP_URL_RE.test(current.uri)) ||
      (current?.uri &&
        DATA_URI_BASE64_RE.test(current.uri) &&
        PocketNative?.writeMediaCacheChunk &&
        PocketNative?.commitMediaCacheFile &&
        PocketNative?.openCachedMediaFile),
  );

  const handleOpenExternal = useCallback(async () => {
    if (!current || openingExternal) return;
    setOpeningExternal(true);
    try {
      if (onOpenExternal) {
        await onOpenExternal(current);
        return;
      }
      const uri = current.uri ?? "";
      if (HTTP_URL_RE.test(uri)) {
        await Linking.openURL(uri);
        return;
      }
      const dataMatch = DATA_URI_BASE64_RE.exec(uri);
      if (
        dataMatch &&
        PocketNative?.writeMediaCacheChunk &&
        PocketNative?.commitMediaCacheFile &&
        PocketNative?.openCachedMediaFile
      ) {
        const mime = dataMatch[1] || inferMobilePreviewMime(current.name, current.mime);
        const rawB64 = dataMatch[2]!.replace(/\s+/g, "");
        const bytes = decodeBase64ToBytes(rawB64);
        const fileName = sanitizeCacheFileName(current.name, mime);
        const cacheKey = `lightbox\u0000${current.id}\u0000${bytes.length}`;
        if (!PocketNative.mediaCacheHas?.(cacheKey, fileName, bytes.length)) {
          await PocketNative.writeMediaCacheChunk(cacheKey, fileName, 0, rawB64, true);
          await PocketNative.commitMediaCacheFile(cacheKey, fileName, bytes.length);
        }
        const ok = await PocketNative.openCachedMediaFile(cacheKey, fileName, mime);
        if (!ok) setToastMsg("无法调起系统图片查看器");
        return;
      }
      setToastMsg("当前版本暂不支持外部保存，请截图或升级客户端");
    } catch {
      setToastMsg("打开或保存图片失败");
    } finally {
      setOpeningExternal(false);
    }
  }, [current, onOpenExternal, openingExternal]);

  const sizeLabel = current?.sizeLabel || formatMobileByteSize(current?.sizeBytes);
  const metaText = formatLightboxMeta({
    sizeLabel,
    natural,
    index: safeIndex,
    count,
  });

  const padLeft = horizontalPad(space.md, insets.left);
  const padRight = horizontalPad(space.md, insets.right);

  return (
    <Modal
      visible={visible && Boolean(current)}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <View style={{ flex: 1, backgroundColor: THEATER_SCRIM }}>
        {/* Safe-area Top Bar */}
        <View
          style={{
            paddingTop: insets.top + space.xs,
            paddingBottom: space.xs,
            paddingLeft: padLeft,
            paddingRight: padRight,
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            zIndex: 4,
          }}
        >
          <View
            style={{
              flex: 1,
              minWidth: 0,
              flexDirection: "row",
              alignItems: "center",
              gap: space.xs,
              paddingHorizontal: space.sm,
              paddingVertical: 7,
              borderRadius: radius.pill,
              backgroundColor: THEATER_GLASS,
              borderWidth: 1,
              borderColor: THEATER_BORDER,
            }}
          >
            <MaterialCommunityIcons name="image-outline" size={16} color={THEATER_MUTED} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text numberOfLines={1} style={{ color: THEATER_INK, fontFamily: fonts.bodyBold, fontSize: 13.5 }}>
                {current?.name || "图片预览"}
              </Text>
              {metaText ? (
                <Text numberOfLines={1} style={{ color: THEATER_MUTED, fontFamily: fonts.mono, fontSize: 11 }}>
                  {metaText}
                </Text>
              ) : null}
            </View>
          </View>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭图片预览"
            onPress={onClose}
            hitSlop={6}
            style={({ pressed }) => ({
              width: 38,
              height: 38,
              borderRadius: radius.pill,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? THEATER_GLASS_ACTIVE : THEATER_GLASS,
              borderWidth: 1,
              borderColor: THEATER_BORDER,
            })}
          >
            <MaterialCommunityIcons name="close" size={20} color={THEATER_INK} />
          </Pressable>
        </View>

        {/* Main Interactive Stage */}
        <View style={{ flex: 1, minHeight: 0, position: "relative" }}>
          {loadingItem ? (
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: space.sm }}>
              <PocketSpinner size={28} />
              <Text style={{ color: THEATER_MUTED, fontSize: 13 }}>
                {loadingLabel || "正在加载原图…"}
              </Text>
            </View>
          ) : errorText ? (
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: space.xl, gap: space.sm }}>
              <MaterialCommunityIcons name="image-broken-variant" size={38} color={THEATER_MUTED} />
              <Text style={{ color: THEATER_INK, fontSize: 13.5, textAlign: "center" }}>{errorText}</Text>
            </View>
          ) : current?.uri ? (
            <MobileInteractiveImageStage
              key={current.id}
              uri={current.uri}
              alt={current.name}
              darkBackdrop
              checker={checker}
              initialNatural={initialNatural}
              scale={scale}
              rotationDeg={rotationDeg}
              onScaleChange={(next) => setScale(clampLightboxZoom(next))}
              onNaturalSize={setDecoded}
              onStageSize={setStage}
              onSwipePrev={count > 1 && onIndexChange ? () => go(-1) : undefined}
              onSwipeNext={count > 1 && onIndexChange ? () => go(1) : undefined}
            />
          ) : (
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: space.sm }}>
              <PocketSpinner size={24} />
              <Text style={{ color: THEATER_MUTED, fontSize: 13 }}>正在准备图片…</Text>
            </View>
          )}

          {/* Gallery Previous / Next Buttons */}
          {count > 1 && onIndexChange ? (
            <>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="上一张图片"
                onPress={() => go(-1)}
                style={({ pressed }) => ({
                  position: "absolute",
                  left: padLeft,
                  top: "50%",
                  marginTop: -22,
                  width: 44,
                  height: 44,
                  borderRadius: radius.pill,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: pressed ? THEATER_GLASS_ACTIVE : THEATER_GLASS,
                  borderWidth: 1,
                  borderColor: THEATER_BORDER,
                })}
              >
                <MaterialCommunityIcons name="chevron-left" size={24} color={THEATER_INK} />
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="下一张图片"
                onPress={() => go(1)}
                style={({ pressed }) => ({
                  position: "absolute",
                  right: padRight,
                  top: "50%",
                  marginTop: -22,
                  width: 44,
                  height: 44,
                  borderRadius: radius.pill,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: pressed ? THEATER_GLASS_ACTIVE : THEATER_GLASS,
                  borderWidth: 1,
                  borderColor: THEATER_BORDER,
                })}
              >
                <MaterialCommunityIcons name="chevron-right" size={24} color={THEATER_INK} />
              </Pressable>
            </>
          ) : null}
        </View>

        {/* Bottom Thumbnail Strip + Floating Control Pill */}
        <View
          style={{
            paddingBottom: Math.max(insets.bottom, space.sm) + space.xs,
            paddingTop: space.xs,
            gap: space.xs,
            alignItems: "center",
          }}
        >
          {count > 1 && onIndexChange ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={{ flexGrow: 0, maxWidth: "100%" }}
              contentContainerStyle={{ paddingHorizontal: padLeft, gap: 6, alignItems: "center" }}
            >
              {items.map((item, idx) => {
                const active = idx === safeIndex;
                return (
                  <Pressable
                    key={item.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    accessibilityLabel={`切换到第 ${idx + 1} 张：${item.name}`}
                    onPress={() => onIndexChange(idx)}
                    style={{
                      width: LIGHTBOX_THUMB_SIZE,
                      height: LIGHTBOX_THUMB_SIZE,
                      borderRadius: radius.xs,
                      overflow: "hidden",
                      borderWidth: active ? 2 : 1,
                      borderColor: active ? p.primary : THEATER_BORDER,
                      backgroundColor: THEATER_GLASS,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    {item.uri ? (
                      <Image source={{ uri: item.uri }} resizeMode="cover" style={{ width: "100%", height: "100%" }} />
                    ) : (
                      <Text style={{ color: THEATER_MUTED, fontFamily: fonts.mono, fontSize: 11 }}>{idx + 1}</Text>
                    )}
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}

          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={{ flexGrow: 0, maxWidth: "100%" }}
            contentContainerStyle={{ paddingHorizontal: padLeft, alignItems: "center" }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 8,
                paddingVertical: 6,
                borderRadius: radius.pill,
                backgroundColor: THEATER_GLASS,
                borderWidth: 1,
                borderColor: THEATER_BORDER,
              }}
            >
              <DockIconButton
                icon="magnify-minus-outline"
                label="缩小"
                onPress={() => setScale((cur) => stepLightboxZoom(cur, -1))}
              />
              <Text
                style={{
                  color: THEATER_INK,
                  fontFamily: fonts.monoBold,
                  fontSize: 12,
                  minWidth: 44,
                  textAlign: "center",
                }}
              >
                {formatLightboxZoomPercent(scale)}
              </Text>
              <DockIconButton
                icon="magnify-plus-outline"
                label="放大"
                onPress={() => setScale((cur) => stepLightboxZoom(cur, 1))}
              />

              <View style={{ width: 1, height: 18, backgroundColor: THEATER_BORDER, marginHorizontal: 3 }} />

              <DockTextPill
                label="适应"
                active={isAtFit}
                accentBg={p.accentContainer}
                accentFg={p.accentText}
                onPress={() => setScale(MOBILE_LIGHTBOX_FIT_ZOOM)}
              />
              <DockTextPill
                label="原尺寸"
                active={isAtActual}
                disabled={!natural}
                accentBg={p.accentContainer}
                accentFg={p.accentText}
                onPress={() => {
                  if (natural) setScale(fitted.actualScale);
                }}
              />

              <View style={{ width: 1, height: 18, backgroundColor: THEATER_BORDER, marginHorizontal: 3 }} />

              <DockIconButton
                icon="rotate-right"
                label="顺时针旋转 90 度"
                onPress={() =>
                  setRotationDeg((deg) => normalizeRotationDeg(deg + MOBILE_LIGHTBOX_ROTATION_STEP_DEG))
                }
              />
              <DockIconButton
                icon="checkerboard"
                label="切换透明背景底纹"
                active={checker}
                accentBg={p.accentContainer}
                accentFg={p.accentText}
                onPress={() => setChecker((v) => !v)}
              />

              {current?.path ? (
                <DockIconButton icon="content-copy" label="复制路径" onPress={handleCopyPath} />
              ) : null}

              {canOpenExternally ? (
                <DockIconButton
                  icon="open-in-new"
                  label="用系统打开或保存图片"
                  disabled={openingExternal}
                  onPress={() => void handleOpenExternal()}
                />
              ) : null}
            </View>
          </ScrollView>
        </View>

        <PocketToast
          visible={Boolean(toastMsg)}
          message={toastMsg}
          tone="info"
          duration={LIGHTBOX_TOAST_DURATION_MS}
          bottom={Math.max(insets.bottom, space.sm) + 76}
          onDismiss={() => setToastMsg(null)}
        />
      </View>
    </Modal>
  );
}

function DockIconButton({
  icon,
  label,
  active,
  disabled,
  accentBg,
  accentFg,
  onPress,
}: {
  icon: keyof typeof MaterialCommunityIcons.glyphMap;
  label: string;
  active?: boolean;
  disabled?: boolean;
  accentBg?: string;
  accentFg?: string;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: active, disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={4}
      style={({ pressed }) => ({
        width: 34,
        height: 34,
        borderRadius: radius.pill,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: active
          ? (accentBg ?? THEATER_GLASS_ACTIVE)
          : pressed
            ? THEATER_GLASS_ACTIVE
            : "transparent",
        opacity: disabled ? 0.4 : 1,
      })}
    >
      <MaterialCommunityIcons
        name={icon}
        size={18}
        color={active ? (accentFg ?? THEATER_INK) : THEATER_INK}
      />
    </Pressable>
  );
}

function DockTextPill({
  label,
  active,
  disabled,
  accentBg,
  accentFg,
  onPress,
}: {
  label: string;
  active?: boolean;
  disabled?: boolean;
  accentBg: string;
  accentFg: string;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: active, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        height: 30,
        paddingHorizontal: 10,
        borderRadius: radius.pill,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: active ? accentBg : pressed ? THEATER_GLASS_ACTIVE : "transparent",
        opacity: disabled ? 0.4 : 1,
      })}
    >
      <Text
        style={{
          color: active ? accentFg : THEATER_INK,
          fontFamily: active ? fonts.bodyBold : fonts.bodySemi,
          fontSize: 12,
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}
