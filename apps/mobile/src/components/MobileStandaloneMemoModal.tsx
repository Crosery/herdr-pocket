/**
 * Standalone external Memo modal for Native Mobile (`MobileDefaultHomeHeader`, V3 Hub & external return path).
 *
 * Mounts `MobilePhoneMemoTab` directly inside an isolated sheet modal with the exact same
 * `mobilePhoneMemoStore` and verbatim data — NEVER mounting or opening `MobileAssistantPhoneSheet`.
 * Uses a single Back button (`onBackToPhone`) and routes Android hardware Back through `onRegisterBackHandler`
 * so edit-mode Back always auto-saves cleanly before dismissing.
 */
import { memo, useCallback, useMemo, useRef } from "react";
import * as ReactNative from "react-native";
import { StyleSheet, View } from "react-native";
import * as safeArea from "react-native-safe-area-context";
import {
  resolveMobilePhoneAppearance,
  resolveMobilePhoneEffectivePalette,
  useMobilePhoneSkins,
  type MobilePhoneSkinPalette,
} from "../lib/mobilePhoneSkins";
import { MobilePhoneMemoTab } from "./MobilePhoneMemoTab";
import type { Palette } from "../theme/tokens";

export interface MobileStandaloneMemoModalProps {
  visible: boolean;
  palette: Palette;
  assistantId?: string;
  assistantName: string;
  fetchImpl?: typeof fetch;
  onDismiss: () => void;
  onOpenAdvancedMemories: (ctx?: { assistantId?: string; assistantName?: string; memoId?: string }) => void;
  onStatusHint?: (msg: string) => void;
}

export const MobileStandaloneMemoModal = memo(function MobileStandaloneMemoModal({
  visible,
  palette: p,
  assistantId = "main",
  assistantName,
  fetchImpl,
  onDismiss,
  onOpenAdvancedMemories,
  onStatusHint,
}: MobileStandaloneMemoModalProps) {
  const skinState = useMobilePhoneSkins((s) => s);
  const insets = typeof safeArea.useSafeAreaInsets === "function" ? safeArea.useSafeAreaInsets() : { top: 0, bottom: 0 };
  const childBackRef = useRef<(() => boolean) | null>(null);

  const skin = useMemo<MobilePhoneSkinPalette>(() => {
    const base = resolveMobilePhoneEffectivePalette(resolveMobilePhoneAppearance(assistantId, skinState), Boolean(p.dark));
    return {
      ...base,
      screen: p.page,
      surfaceSoft: p.surface,
      line: p.divider,
      ink: p.ink,
      muted: p.muted,
    };
  }, [assistantId, skinState, p.dark, p.page, p.surface, p.divider, p.ink, p.muted]);

  const handleRequestClose = useCallback(() => {
    if (childBackRef.current?.()) return;
    onDismiss();
  }, [onDismiss]);

  if (!visible) return null;
  const ModalComp = (ReactNative as { Modal?: typeof ReactNative.Modal }).Modal;
  const content = (
    <View
      testID="mobile-standalone-memo-modal"
      style={[styles.root, { backgroundColor: p.page, paddingTop: insets.top, paddingBottom: insets.bottom }]}
    >
      <View style={styles.body}>
        <MobilePhoneMemoTab
          assistantId={assistantId}
          assistantName={assistantName}
          skin={skin}
          fetchImpl={fetchImpl}
          onBackToPhone={onDismiss}
          onOpenAdvancedMemories={onOpenAdvancedMemories}
          onStatusHint={onStatusHint}
          onRegisterBackHandler={(fn) => { childBackRef.current = fn; }}
        />
      </View>
    </View>
  );
  if (!ModalComp) return content;
  return (
    <ModalComp
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={handleRequestClose}
    >
      {content}
    </ModalComp>
  );
});

const styles = StyleSheet.create({
  root: { flex: 1 },
  body: { flex: 1 },
});
