import { useCallback, useEffect, useRef, useState } from "react";
import { Platform } from "react-native";
import { sharedIosModalCoordinator } from "./iosModalCoordinator";

let nextIosModalSlotId = 1;

/**
 * Serializes native `<Modal>` presentation on iOS so two modals (`PocketSheet` + `PocketDialog`
 * or sheet-to-sheet handoff) never overlap in UIKit's `RCTModalHostViewController` stack.
 */
export function useSerializedModalVisible(visible: boolean): {
  modalVisible: boolean;
  onNativeDismiss: () => void;
} {
  const isIos = Platform.OS === "ios";
  const slotIdRef = useRef<number | null>(null);
  if (slotIdRef.current === null) {
    slotIdRef.current = nextIosModalSlotId++;
  }
  const [granted, setGranted] = useState<boolean>(() => !isIos && visible);

  useEffect(() => {
    if (!isIos) {
      setGranted(visible);
      return;
    }
    const id = slotIdRef.current!;
    if (!visible) {
      setGranted(false);
      sharedIosModalCoordinator.release(id, false);
      return;
    }
    let alive = true;
    sharedIosModalCoordinator.request(id, () => {
      if (alive) setGranted(true);
      else sharedIosModalCoordinator.release(id, true);
    });
    return () => {
      alive = false;
      sharedIosModalCoordinator.release(id, false);
    };
  }, [isIos, visible]);

  const onNativeDismiss = useCallback(() => {
    if (isIos && slotIdRef.current !== null) {
      sharedIosModalCoordinator.release(slotIdRef.current, true);
    }
  }, [isIos]);

  return { modalVisible: visible && granted, onNativeDismiss };
}
