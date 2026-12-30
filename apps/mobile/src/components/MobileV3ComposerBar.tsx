/**
 * Sleek 2-tier mobile chat composer (`MobileV3ComposerBar`) for Session Detail:
 * - Full-width 1–6 line multiline input (never crushed by adjacent model pills!) with
 *   optional reversible pull-up expand handle & visible collapse toggle.
 * - Single-row priority-yielding action bar powered by `computeMobilePriorityComposerFit`:
 *   protects 48dp hit targets for `+` trigger and Send/Stop FIRST, then gracefully yields
 *   effort label -> glyph -> short model name without wrapping or horizontal scrolling.
 * - Press-locked primary action intent guard (`createPrimaryActionIntentGuard`) so a Stop tap
 *   that finishes mid-press can NEVER misfire Send (and vice versa).
 * - IME Chinese composition safe (`blurOnSubmit={false}`, composition guard on hardware Enter).
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import * as ReactNative from "react-native";
import { Pressable, TextInput as RNTextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  computeMobilePriorityComposerFit,
  createPrimaryActionIntentGuard,
  type MobilePriorityComposerFit,
  type PrimaryActionIntent,
} from "../lib/mobileBottomBoundary";
import { resolveV3PrimaryActionTurnKey, shouldNoteV3NaturalEnd } from "../lib/mobileTapPerf";
import { bumpKeyboardShowSeq, useKeyboardState } from "../lib/useKeyboardState";
import { PocketMobileComposerShell, computeComposerKeyboardSync } from "./PocketMobileComposerShell";
import { triggerCommitHaptic, useReducedMotionFlag } from "../theme/pocketMotion";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { PocketActionSheet, type SheetAction } from "./pocket";

export interface MobileV3ComposerBarProps {
  agentKey: string;
  sessionKey?: string | null;
  sessionClearedAt?: number | null;
  programPid?: number | null;
  turnKey: string;
  harness: string;
  isShell: boolean;
  online: boolean;
  workingEffective: boolean;
  stopping: boolean;
  text: string;
  picturesCount: number;
  isBtwDraft: boolean;
  textScale: number;
  windowWidth: number;
  padLeft: number;
  padRight: number;
  /** Viewport-constrained upper bound for multiline input height (landscape-safe). */
  maxViewportInputHeight: number;
  hasModelControl: boolean;
  hasThinkingControl: boolean;
  effectiveCurrentModel?: string | null;
  effectiveCurrentThinking?: string | null;
  effectiveEffortText: string;
  modelOpen: boolean;
  plusActions: SheetAction[];
  onChangeText: (next: string) => void;
  onOpenModelPicker: (focus: "model" | "thinking") => void;
  onSend: () => void;
  onStop: () => void;
}

const EXPAND_DRAG_THRESHOLD_DY = -36;
const COLLAPSE_DRAG_THRESHOLD_DY = 32;

/** Reusable pull-up / tap handle to smoothly expand or collapse multiline composer editing. */
export const MobileV3ComposerExpandHandle = memo(function MobileV3ComposerExpandHandle({
  expanded,
  onToggle,
}: {
  expanded: boolean;
  onToggle: (next: boolean) => void;
}) {
  const p = usePalette();
  const reducedMotion = useReducedMotionFlag();
  const { keyboardOpen, keyboardHeight } = useKeyboardState();
  const keyboardSync = useMemo(
    () => computeComposerKeyboardSync({ keyboardOpen, keyboardHeight }),
    [keyboardHeight, keyboardOpen],
  );
  const PanResponderApi = (ReactNative as { PanResponder?: typeof ReactNative.PanResponder }).PanResponder;
  const handlers = useMemo(() => {
    if (!PanResponderApi?.create) return {};
    return PanResponderApi.create({
      onMoveShouldSetPanResponder: (_evt, g) => Math.abs(g.dy) > 10 && Math.abs(g.dy) > Math.abs(g.dx) * 1.4,
      onPanResponderRelease: (_evt, g) => {
        if (!expanded && g.dy <= EXPAND_DRAG_THRESHOLD_DY) {
          triggerCommitHaptic(reducedMotion);
          onToggle(true);
        } else if (expanded && g.dy >= COLLAPSE_DRAG_THRESHOLD_DY) {
          triggerCommitHaptic(reducedMotion);
          onToggle(false);
        }
      },
    }).panHandlers;
  }, [PanResponderApi, expanded, onToggle, reducedMotion]);

  return (
    <View
      {...handlers}
      style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", minHeight: 16, position: "relative" }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={expanded ? "收起编辑区" : "上拉或点按展开编辑区"}
        hitSlop={8}
        onPress={() => {
          triggerCommitHaptic(reducedMotion);
          onToggle(!expanded);
        }}
        style={{ paddingVertical: 4, paddingHorizontal: 18, alignItems: "center", justifyContent: "center" }}
      >
        <View
          style={{
            width: 28,
            height: 3.5,
            borderRadius: 2,
            backgroundColor: expanded ? p.primary : p.sheetHandle,
            opacity: expanded ? 0.85 : 0.7,
          }}
        />
      </Pressable>
      {expanded ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="收起展开的输入框"
          hitSlop={8}
          onPress={() => onToggle(false)}
          style={{ position: "absolute", right: 2, paddingHorizontal: 6, paddingVertical: 2 }}
        >
          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: p.accentText }}>收起</Text>
        </Pressable>
      ) : null}
    </View>
  );
});

/** Priority-yielding middle model + thinking pills shared by V3 composer surfaces. */
export const MobileV3ComposerMetaRow = memo(function MobileV3ComposerMetaRow({
  fit,
  harness,
  online,
  modelOpen,
  effectiveCurrentModel,
  effectiveEffortText,
  onOpenModelPicker,
}: {
  fit: MobilePriorityComposerFit;
  harness: string;
  online: boolean;
  modelOpen: boolean;
  effectiveCurrentModel?: string | null;
  effectiveEffortText: string;
  onOpenModelPicker: (focus: "model" | "thinking") => void;
}) {
  const p = usePalette();
  return (
    <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: fit.gap }}>
      {fit.modelMode !== "hidden" ? (
        <Pressable
          testID="mobile-v3-composer-model-pill"
          accessibilityRole="button"
          accessibilityLabel={
            effectiveCurrentModel
              ? `模型与思考强度：${fit.modelDisplayText || effectiveCurrentModel}，点按切换`
              : "切换模型与思考强度"
          }
          disabled={!online}
          hitSlop={4}
          onPress={() => onOpenModelPicker("model")}
          style={({ pressed }) => ({
            height: 36,
            ...(fit.modelMode === "glyph_only"
              ? { width: 38, paddingHorizontal: 0, justifyContent: "center" as const }
              : { maxWidth: fit.modelPillMaxWidth, paddingHorizontal: 10 }),
            borderRadius: 18,
            flexShrink: 1,
            minWidth: 0,
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            backgroundColor: pressed ? p.surface3 : modelOpen ? p.accentContainer : p.surface2,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: modelOpen ? p.primary : p.divider,
            opacity: online ? 1 : 0.45,
          })}
        >
          <ModelBrandIcon
            model={effectiveCurrentModel ?? undefined}
            provider={harness}
            size={15}
            color={modelOpen ? p.accentText : p.ink}
          />
          {fit.modelMode !== "glyph_only" ? (
            <>
              <Text
                numberOfLines={1}
                ellipsizeMode="middle"
                style={{
                  flexShrink: 1,
                  minWidth: 0,
                  fontFamily: fonts.mono,
                  fontSize: 12,
                  color: modelOpen ? p.accentText : p.ink,
                }}
              >
                {fit.modelDisplayText}
              </Text>
              <MaterialCommunityIcons name="chevron-down" size={13} color={p.muted} style={{ flexShrink: 0 }} />
            </>
          ) : null}
        </Pressable>
      ) : null}

      {fit.effortMode === "glyph" ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`思考等级：${effectiveEffortText}，点按切换`}
          disabled={!online}
          hitSlop={4}
          onPress={() => onOpenModelPicker("thinking")}
          style={({ pressed }) => ({
            width: 34,
            height: 34,
            borderRadius: 17,
            flexShrink: 0,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: pressed ? p.surface3 : p.surface2,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: p.divider,
            opacity: online ? 1 : 0.45,
          })}
        >
          <MaterialCommunityIcons name="brain" size={15} color={p.ink} />
        </Pressable>
      ) : null}
    </View>
  );
});

export const MobileV3ComposerBar = memo(function MobileV3ComposerBar({
  agentKey,
  sessionKey,
  sessionClearedAt,
  programPid,
  turnKey,
  harness,
  isShell,
  online,
  workingEffective,
  stopping,
  text,
  picturesCount,
  isBtwDraft,
  textScale,
  windowWidth,
  padLeft,
  padRight,
  maxViewportInputHeight,
  hasModelControl,
  hasThinkingControl,
  effectiveCurrentModel,
  effectiveCurrentThinking,
  effectiveEffortText,
  modelOpen,
  plusActions,
  onChangeText,
  onOpenModelPicker,
  onSend,
  onStop,
}: MobileV3ComposerBarProps) {
  const p = usePalette();
  const reducedMotion = useReducedMotionFlag();
  const { keyboardOpen, keyboardHeight } = useKeyboardState();
  const keyboardSync = useMemo(
    () => computeComposerKeyboardSync({ keyboardOpen, keyboardHeight }),
    [keyboardHeight, keyboardOpen],
  );
  const inputRef = useRef<ComponentRef<typeof RNTextInput>>(null);
  const inputFocusedRef = useRef(false);
  const [plusOpen, setPlusOpen] = useState(false);
  const [expandedEditor, setExpandedEditor] = useState(false);
  const [measuredRowWidth, setMeasuredRowWidth] = useState<number>(0);

  const canSend =
    online &&
    (isBtwDraft ? /^\/btw\s+\S/i.test(text.trim()) : Boolean(text.trim() || picturesCount > 0));
  const showStopOnly = online && workingEffective && !text.trim() && picturesCount === 0;
  const showStopBesideSend = online && workingEffective && canSend;
  const primaryIntent: PrimaryActionIntent = showStopOnly ? "stop" : "send";

  // Press-locked primary action intent + coyote-time guard (zero stop<->send misfire).
  const intentGuardRef = useRef(createPrimaryActionIntentGuard());
  const prevShownStopRef = useRef(showStopOnly);
  useEffect(() => {
    if (shouldNoteV3NaturalEnd(prevShownStopRef.current, showStopOnly, workingEffective)) {
      intentGuardRef.current.noteTransition("natural_end");
    }
    prevShownStopRef.current = showStopOnly;
  }, [showStopOnly, workingEffective]);

  useEffect(() => {
    intentGuardRef.current.onPressCancel();
    setExpandedEditor(false);
  }, [agentKey, sessionKey, sessionClearedAt, programPid]);

  // Measured inner row width falls back cleanly to viewport width minus horizontal padding/card chrome.
  const fallbackRowWidth = Math.max(200, Math.floor(windowWidth - padLeft - padRight - 22));
  const effectiveRowWidth = measuredRowWidth > 120 ? measuredRowWidth : fallbackRowWidth;

  const fit = useMemo(
    () =>
      computeMobilePriorityComposerFit({
        availableRowWidth: effectiveRowWidth,
        textScale,
        hasModelControl,
        hasThinkingControl: hasThinkingControl && Boolean(effectiveCurrentThinking),
        modelLabel: effectiveCurrentModel ?? undefined,
        effortLabel: effectiveEffortText,
        stopBesideSend: showStopBesideSend,
      }),
    [
      effectiveCurrentModel,
      effectiveCurrentThinking,
      effectiveEffortText,
      effectiveRowWidth,
      hasModelControl,
      hasThinkingControl,
      showStopBesideSend,
      textScale,
    ],
  );

  // Pull-up handle to smoothly expand multiline editor (strictly reversible, never sends/deletes!).
  const PanResponderApi = (ReactNative as { PanResponder?: typeof ReactNative.PanResponder }).PanResponder;
  const expandHandleHandlers = useMemo(() => {
    if (!PanResponderApi?.create) return {};
    return PanResponderApi.create({
      onMoveShouldSetPanResponder: (_evt, g) => Math.abs(g.dy) > 10 && Math.abs(g.dy) > Math.abs(g.dx) * 1.4,
      onPanResponderRelease: (_evt, g) => {
        if (!expandedEditor && g.dy <= EXPAND_DRAG_THRESHOLD_DY) {
          triggerCommitHaptic(reducedMotion);
          setExpandedEditor(true);
        } else if (expandedEditor && g.dy >= COLLAPSE_DRAG_THRESHOLD_DY) {
          triggerCommitHaptic(reducedMotion);
          setExpandedEditor(false);
        }
      },
    }).panHandlers;
  }, [PanResponderApi, expandedEditor, reducedMotion]);

  const hasDraft = Boolean(text.trim() || picturesCount > 0);
  const liveTurnKey = primaryIntent === "send" && hasDraft
    ? resolveV3PrimaryActionTurnKey({
        intent: primaryIntent,
        hasDraft: true,
        status: "",
        workingEffective,
      })
    : turnKey;

  const liveSnapshot = useMemo(
    () => ({
      intent: primaryIntent,
      targetKey: agentKey,
      turnKey: liveTurnKey,
      sessionKey: sessionKey ?? null,
      sessionClearedAt: sessionClearedAt ?? null,
      programPid: programPid ?? null,
    }),
    [agentKey, liveTurnKey, primaryIntent, programPid, sessionClearedAt, sessionKey],
  );
  const stopBesideSnapshot = useMemo(
    () => ({
      intent: "stop" as const,
      targetKey: agentKey,
      turnKey,
      sessionKey: sessionKey ?? null,
      sessionClearedAt: sessionClearedAt ?? null,
      programPid: programPid ?? null,
    }),
    [agentKey, programPid, sessionClearedAt, sessionKey, turnKey],
  );

  const handlePrimaryPressIn = useCallback(() => {
    intentGuardRef.current.onPressIn(liveSnapshot);
  }, [liveSnapshot]);

  const handleExplicitStopPressIn = useCallback(() => {
    intentGuardRef.current.onPressIn(stopBesideSnapshot);
  }, [stopBesideSnapshot]);

  const handlePrimaryPress = useCallback(() => {
    const decision = intentGuardRef.current.authorizePress(liveSnapshot);
    if (!decision.allowed) return;
    if (liveSnapshot.intent === "stop") {
      intentGuardRef.current.noteTransition("user_stop");
      triggerCommitHaptic(reducedMotion);
      onStop();
      return;
    }
    if (!canSend) return;
    const keepFocus = inputRef.current?.isFocused?.() || inputFocusedRef.current;
    triggerCommitHaptic(reducedMotion);
    onSend();
    setExpandedEditor(false);
    if (keepFocus) {
      requestAnimationFrame(() => {
        if (online) inputRef.current?.focus?.();
      });
    }
  }, [canSend, liveSnapshot, onSend, onStop, online, reducedMotion]);

  const handleExplicitStopPress = useCallback(() => {
    const decision = intentGuardRef.current.authorizePress(stopBesideSnapshot);
    if (!decision.allowed) return;
    intentGuardRef.current.noteTransition("user_stop");
    triggerCommitHaptic(reducedMotion);
    onStop();
  }, [onStop, reducedMotion, stopBesideSnapshot]);

  const scale = Number.isFinite(textScale) && textScale > 0 ? Math.min(1.6, Math.max(0.85, textScale)) : 1;
  const inputFontSize = Math.round(16 * scale * 10) / 10;
  const inputLineHeight = Math.round(24 * scale);
  const sixLinesMax = inputLineHeight * 6 + 16;
  const expandedMax = Math.max(sixLinesMax, Math.min(280, Math.round(maxViewportInputHeight * 1.6)));
  const computedMaxHeight = expandedEditor
    ? expandedMax
    : Math.max(inputLineHeight + 16, Math.min(sixLinesMax, maxViewportInputHeight));

  return (
    <PocketMobileComposerShell keyboardOpen={keyboardOpen} keyboardHeight={keyboardHeight} swipeToDismiss palette={p} reducedMotion={reducedMotion}>
      <View
        testID="mobile-v3-composer-card"
        style={{
          marginLeft: padLeft,
          marginRight: padRight,
          marginTop: space.xs,
          paddingHorizontal: 10,
          paddingTop: 4,
          paddingBottom: 8,
          borderRadius: 24,
          backgroundColor: p.surface,
          borderWidth: 1,
          borderColor: p.divider,
          shadowColor: p.shadow,
          shadowOpacity: p.dark ? 0.24 : 0.08,
          shadowRadius: 12,
          shadowOffset: { width: 0, height: 3 },
          elevation: p.dark ? 0 : 2,
          gap: 4,
        }}
      >
        {/* Reversible pull-up handle (drag up to expand editor, tap/drag down to restore) */}
        <View
          {...expandHandleHandlers}
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            minHeight: 16,
            position: "relative",
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={expandedEditor ? "收起编辑区" : "上拉或点按展开编辑区"}
            hitSlop={8}
            onPress={() => {
              triggerCommitHaptic(reducedMotion);
              setExpandedEditor((v) => !v);
            }}
            style={{ paddingVertical: 4, paddingHorizontal: 18, alignItems: "center", justifyContent: "center" }}
          >
            <View
              style={{
                width: 28,
                height: 3.5,
                borderRadius: 2,
                backgroundColor: expandedEditor ? p.primary : p.sheetHandle,
                opacity: expandedEditor ? 0.85 : 0.7,
              }}
            />
          </Pressable>
          {expandedEditor ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="收起展开的输入框"
              hitSlop={8}
              onPress={() => setExpandedEditor(false)}
              style={{ position: "absolute", right: 2, paddingHorizontal: 6, paddingVertical: 2 }}
            >
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: p.accentText }}>收起</Text>
            </Pressable>
          ) : null}
        </View>

        {/* Tier 1: Full-width multiline input (1–6 lines then inner scroll; Chinese IME composition safe) */}
        <RNTextInput
          ref={inputRef}
          value={text}
          onChangeText={onChangeText}
          onFocus={() => {
            inputFocusedRef.current = true;
            bumpKeyboardShowSeq();
          }}
          onBlur={() => {
            inputFocusedRef.current = false;
          }}
          blurOnSubmit={false}
          placeholder={
            !online
              ? "这台电脑离线了"
              : workingEffective
                ? "正在忙，随心输入排队…"
                : isShell
                  ? "输入终端命令…"
                  : "随心输入（输入 / 调用命令）…"
          }
          placeholderTextColor={p.faint}
          editable={online}
          multiline
          autoCapitalize={isShell || text.startsWith("/") ? "none" : undefined}
          autoCorrect={!isShell && !text.startsWith("/")}
          style={{
            width: "100%",
            minWidth: 0,
            fontFamily: fonts.body,
            fontSize: inputFontSize,
            lineHeight: inputLineHeight,
            color: p.ink,
            minHeight: expandedEditor ? Math.min(132, computedMaxHeight) : inputLineHeight + 12,
            maxHeight: computedMaxHeight,
            paddingHorizontal: 4,
            paddingTop: 2,
            paddingBottom: 6,
            textAlignVertical: "top",
          }}
          accessibilityLabel="发送给 agent 的内容"
        />

        {/* Tier 2: Single-row priority-yielding action strip (NEVER wraps, NEVER horizontally scrolls) */}
        <View
          onLayout={(e) => {
            const w = e.nativeEvent.layout.width;
            if (Number.isFinite(w) && w > 120 && Math.abs(w - measuredRowWidth) > 2) {
              setMeasuredRowWidth(w);
            }
          }}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: fit.gap,
            minHeight: fit.primaryVisualSize,
          }}
        >
          {/* Single `+` expand trigger (40dp visual + 4dp hitSlop = 48dp touch zone) */}
          <Pressable
            testID="mobile-v3-composer-plus"
            accessibilityRole="button"
            accessibilityLabel="更多输入工具（图片、文件、模型、思考等级、用量、快捷按键）"
            hitSlop={fit.primaryHitSlop}
            onPress={() => setPlusOpen(true)}
            style={({ pressed }) => ({
              width: fit.primaryVisualSize,
              height: fit.primaryVisualSize,
              borderRadius: fit.primaryVisualSize / 2,
              flexShrink: 0,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? p.surface3 : p.surface2,
              position: "relative",
            })}
          >
            <MaterialCommunityIcons name="plus" size={21} color={p.ink} />
            {picturesCount > 0 ? (
              <View
                pointerEvents="none"
                style={{
                  position: "absolute",
                  top: -2,
                  right: -2,
                  minWidth: 16,
                  height: 16,
                  borderRadius: 8,
                  paddingHorizontal: 4,
                  backgroundColor: p.primary,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text style={{ fontFamily: fonts.monoBold, fontSize: 9.5, color: p.onPrimary }}>
                  {picturesCount}
                </Text>
              </View>
            ) : null}
          </Pressable>

          {/* Priority-yielding middle metadata slot: yields smoothly as soft keyboard rises */}
          <View style={{ flex: 1, minWidth: 0, opacity: keyboardSync.auxiliaryCollapsed ? 0.45 : 0.45 + 0.55 * keyboardSync.companionProgress }}>
            <MobileV3ComposerMetaRow
              fit={fit}
              harness={harness}
              online={online}
              modelOpen={modelOpen}
              effectiveCurrentModel={effectiveCurrentModel}
              effectiveEffortText={effectiveEffortText}
              onOpenModelPicker={onOpenModelPicker}
            />
          </View>

          {/* Right primary action slot: 48dp hit target + press-locked intent guard */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: fit.gap, flexShrink: 0 }}>
            {showStopBesideSend ? (
              <Pressable
                testID="mobile-v3-composer-stop-beside"
                accessibilityRole="button"
                accessibilityLabel="中断当前运行"
                disabled={stopping}
                hitSlop={fit.primaryHitSlop}
                onPressIn={handleExplicitStopPressIn}
                onPress={handleExplicitStopPress}
                style={({ pressed }) => ({
                  width: fit.primaryVisualSize,
                  height: fit.primaryVisualSize,
                  borderRadius: fit.primaryVisualSize / 2,
                  flexShrink: 0,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: pressed ? p.surface3 : p.surface2,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: p.divider,
                  opacity: stopping ? 0.55 : 1,
                })}
              >
                <View style={{ width: 10, height: 10, borderRadius: 2.5, backgroundColor: p.ink }} />
              </Pressable>
            ) : null}

            <Pressable
              testID={showStopOnly ? "mobile-v3-composer-stop" : "mobile-v3-composer-send"}
              accessibilityRole="button"
              accessibilityLabel={
                showStopOnly
                  ? "中断当前运行"
                  : isBtwDraft
                    ? "发送旁路提问（不打断主线）"
                    : workingEffective
                      ? "发送（运行中将自动排队）"
                      : "发送"
              }
              disabled={showStopOnly ? stopping : !canSend}
              hitSlop={fit.primaryHitSlop}
              onPressIn={handlePrimaryPressIn}
              onPressOut={() => {
                /* Wait for onPress to consume; cancel if finger dragged off target */
              }}
              onPress={handlePrimaryPress}
              style={({ pressed }) => ({
                width: fit.primaryVisualSize,
                height: fit.primaryVisualSize,
                borderRadius: fit.primaryVisualSize / 2,
                flexShrink: 0,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: showStopOnly
                  ? pressed
                    ? p.surface3
                    : p.surface2
                  : !canSend
                    ? p.surface2
                    : pressed
                      ? p.primaryPressed
                      : p.primary,
                opacity: showStopOnly ? (stopping ? 0.55 : 1) : !canSend ? 0.6 : 1,
                transform: [{ scale: pressed && !reducedMotion ? 0.95 : 1 }],
              })}
            >
              {showStopOnly ? (
                <View style={{ width: 11, height: 11, borderRadius: 2.5, backgroundColor: p.ink }} />
              ) : (
                <MaterialCommunityIcons
                  name="arrow-up"
                  size={20}
                  color={canSend ? p.onPrimary : p.faint}
                />
              )}
            </Pressable>
          </View>
        </View>
      </View>

      {plusOpen ? (
        <PocketActionSheet
          visible
          onDismiss={() => setPlusOpen(false)}
          title="输入工具"
          sub="图片、文件、快捷按键、模型与用量"
          actions={plusActions}
        />
      ) : null}
    </PocketMobileComposerShell>
  );
});

const StyleSheet = ReactNative.StyleSheet;
