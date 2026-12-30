/**
 * Self-contained lightweight topbar quota status dot + lazy `MobileQuotasModal` trigger.
 * Keeps hub first-paint cost zero while allowing 1-tap access to quota quick-switch
 * and Switch & Resume directly from Assistant & Sessions topbars.
 */
import { memo, useEffect, useMemo, useState, type ComponentType } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { summarizeMobileTopbarQuotaDot } from "../lib/mobileQuotaRecoveryClient";
import { useLive } from "../lib/store";
import { fonts, type Palette } from "../theme/tokens";

interface QuotasModalModule {
  readonly MobileQuotasModal: ComponentType<{ visible: boolean; onDismiss: () => void; state: unknown }>;
  readonly useMobileMultiHostQuotas: (active?: boolean) => unknown;
}

let cachedQuotasMod: QuotasModalModule | null = null;

function LazyMobileQuotasModalHost({
  mod,
  visible,
  onDismiss,
}: {
  mod: QuotasModalModule;
  visible: boolean;
  onDismiss: () => void;
}) {
  const state = mod.useMobileMultiHostQuotas(visible);
  const Modal = mod.MobileQuotasModal;
  return <Modal visible={visible} onDismiss={onDismiss} state={state} />;
}

export const MobileHeaderQuotaButton = memo(function MobileHeaderQuotaButton({
  palette: p,
  testID = "mobile-topbar-quota-dot",
  compact = false,
}: {
  palette: Palette;
  testID?: string;
  compact?: boolean;
}) {
  const agentsByHost = useLive((s) => s.agents);
  const devices = useLive((s) => s.devices);
  const [open, setOpen] = useState(false);
  const [mod, setMod] = useState<QuotasModalModule | null>(() => cachedQuotasMod);

  const onlineHostsCount = useMemo(
    () => Object.values(devices).filter((d) => d.kind === "host" && d.online).length,
    [devices],
  );

  const dot = useMemo(
    () =>
      summarizeMobileTopbarQuotaDot({
        alerts: [],
        agentsByHost,
        devices,
        onlineHostCount: onlineHostsCount,
      }),
    [agentsByHost, devices, onlineHostsCount],
  );

  useEffect(() => {
    if (!open || mod) return;
    let alive = true;
    void import("./MobileQuotasModal")
      .then((loaded) => {
        const next: QuotasModalModule = {
          MobileQuotasModal: loaded.MobileQuotasModal as QuotasModalModule["MobileQuotasModal"],
          useMobileMultiHostQuotas: loaded.useMobileMultiHostQuotas as QuotasModalModule["useMobileMultiHostQuotas"],
        };
        cachedQuotasMod = next;
        if (alive) setMod(next);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [mod, open]);

  if (!dot.visible) return null;

  const isAlert = dot.severity === "exhausted" || dot.severity === "critical";
  const isWarn = dot.severity === "warn";
  const dotColor = isAlert ? p.error : isWarn ? p.warn : p.mint;
  const size = compact ? 32 : 36;

  return (
    <>
      <Pressable
        testID={testID}
        accessibilityRole="button"
        accessibilityLabel={dot.label}
        hitSlop={6}
        onPress={() => setOpen(true)}
        style={({ pressed }) => ({
          height: size,
          minWidth: size,
          paddingHorizontal: dot.stuckCount > 0 ? 8 : 6,
          borderRadius: size / 2,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 4,
          backgroundColor: pressed
            ? p.surface3
            : isAlert
              ? p.errorContainer
              : isWarn
                ? p.warnContainer
                : p.surface2,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: isAlert ? p.errorBorder : p.divider,
        })}
      >
        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: dotColor }} />
        <MaterialCommunityIcons
          name="gauge"
          size={compact ? 15 : 16}
          color={isAlert ? p.error : isWarn ? p.warn : p.ink}
        />
        {dot.stuckCount > 0 ? (
          <Text style={{ fontFamily: fonts.monoBold, fontSize: 10.5, color: p.error }}>
            {dot.stuckCount}
          </Text>
        ) : null}
      </Pressable>
      {open && mod ? (
        <LazyMobileQuotasModalHost mod={mod} visible={open} onDismiss={() => setOpen(false)} />
      ) : null}
    </>
  );
});
