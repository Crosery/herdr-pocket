/**
 * Single shared lazy `PocketSheet` host for Assistant Hub bottom sheets.
 * Always resolves colors from theme tokens (`palette` prop or `usePalette()`), never hardcoded literals.
 */
import { useEffect, useState, type ComponentType, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space, type Palette } from "../../theme/tokens";

export type ExpPocketSheetProps = {
  visible: boolean;
  onDismiss: () => void;
  title?: string;
  sub?: string;
  scroll?: boolean;
  footer?: ReactNode;
  maxHeight?: `${number}%` | number;
  children: ReactNode;
};

let cachedPocketSheet: ComponentType<ExpPocketSheetProps> | null = null;
let pocketSheetLoadPromise: Promise<ComponentType<ExpPocketSheetProps> | null> | null = null;
let pocketSheetImporter: () => Promise<{ PocketSheet?: unknown }> = () => import("../pocket");

export function registerPocketSheetImporter(importer: () => Promise<{ PocketSheet?: unknown }>): void {
  pocketSheetImporter = importer;
}

export function warmPocketSheetModule(): Promise<ComponentType<ExpPocketSheetProps> | null> {
  if (cachedPocketSheet) return Promise.resolve(cachedPocketSheet);
  if (!pocketSheetLoadPromise) {
    pocketSheetLoadPromise = pocketSheetImporter()
      .then((m) => {
        if (m?.PocketSheet) cachedPocketSheet = m.PocketSheet as ComponentType<ExpPocketSheetProps>;
        return cachedPocketSheet;
      })
      .catch(() => null);
  }
  return pocketSheetLoadPromise;
}

export function ExpSheet({
  palette: paletteProp,
  ...props
}: ExpPocketSheetProps & { palette?: Palette }) {
  const themePalette = usePalette();
  const p = paletteProp ?? themePalette;
  const [SheetImpl, setSheetImpl] = useState<ComponentType<ExpPocketSheetProps> | null>(() => cachedPocketSheet);

  useEffect(() => {
    if (!props.visible || SheetImpl) return;
    let alive = true;
    void warmPocketSheetModule().then((impl) => {
      if (alive && impl) setSheetImpl(() => impl);
    });
    return () => {
      alive = false;
    };
  }, [props.visible, SheetImpl]);

  if (!props.visible) return null;
  if (SheetImpl) return <SheetImpl {...props} />;

  // Pre-load transient shell using theme tokens only (preserves t077 opaque surface contract when PocketSheet chunk is pending).
  return (
    <View style={[styles.backdrop, { backgroundColor: p.scrim }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="关闭"
        onPress={props.onDismiss}
        style={{ flex: 1 }}
      />
      <View
        style={[
          styles.card,
          {
            backgroundColor: p.surface,
            borderColor: p.divider,
          },
        ]}
      >
        {props.title ? (
          <Text
            style={{
              fontFamily: fonts.bodyBold,
              fontSize: 16,
              marginBottom: space.sm,
              color: p.ink,
            }}
          >
            {props.title}
          </Text>
        ) : null}
        {props.scroll === false ? (
          props.children
        ) : (
          <ScrollView style={styles.scroll} keyboardShouldPersistTaps="handled">
            {props.children}
          </ScrollView>
        )}
        {props.footer ? (
          <View style={[styles.footer, { borderTopColor: p.divider }]}>{props.footer}</View>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    top: 0,
    justifyContent: "flex-end",
    zIndex: 40,
  },
  card: {
    maxHeight: "76%",
    borderTopLeftRadius: radius.xl,
    borderTopRightRadius: radius.xl,
    padding: space.lg,
    borderTopWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  scroll: {
    flexShrink: 1,
    minHeight: 0,
  },
  footer: {
    paddingTop: space.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
});
