import { useEffect, useRef, useState, type MutableRefObject } from "react";

/**
 * Manages optional browser Pointer Lock lifecycle for `PortalRemoteStage`.
 * Handles `pointerlockchange` / `pointerlockerror`, graceful degradation when
 * `requestPointerLock` is unsupported or rejected, and cleanup on unmount / mode change.
 */
export function usePortalPointerLock(opts: {
  stageRef: MutableRefObject<HTMLDivElement | null>;
  active: boolean;
  canLock: boolean;
  onLockChange?: (locked: boolean) => void;
  onUnlock?: () => void;
}): { pointerLocked: boolean; pointerLockedRef: MutableRefObject<boolean> } {
  const [pointerLocked, setPointerLocked] = useState(false);
  const pointerLockedRef = useRef(false);
  const onLockChangeRef = useRef(opts.onLockChange);
  onLockChangeRef.current = opts.onLockChange;
  const onUnlockRef = useRef(opts.onUnlock);
  onUnlockRef.current = opts.onUnlock;

  useEffect(() => {
    if (typeof document === "undefined") return;
    const syncLock = () => {
      const locked = Boolean(opts.stageRef.current && document.pointerLockElement === opts.stageRef.current);
      if (pointerLockedRef.current !== locked) {
        pointerLockedRef.current = locked;
        setPointerLocked(locked);
        onLockChangeRef.current?.(locked);
        if (!locked) onUnlockRef.current?.();
      }
    };
    const onErr = () => {
      pointerLockedRef.current = false;
      setPointerLocked(false);
      onLockChangeRef.current?.(false);
    };
    document.addEventListener("pointerlockchange", syncLock);
    document.addEventListener("pointerlockerror", onErr);
    return () => {
      document.removeEventListener("pointerlockchange", syncLock);
      document.removeEventListener("pointerlockerror", onErr);
      if (opts.stageRef.current && document.pointerLockElement === opts.stageRef.current) {
        try {
          document.exitPointerLock?.();
        } catch {
          // ignore
        }
      }
    };
  }, [opts.stageRef]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const el = opts.stageRef.current;
    if (!el) return;
    const wantLock = Boolean(opts.active && opts.canLock);
    const isLocked = document.pointerLockElement === el;
    if (wantLock && !isLocked) {
      try {
        const res = (el as HTMLElement & { requestPointerLock?: () => Promise<void> | void }).requestPointerLock?.();
        if (res && typeof (res as Promise<void>).catch === "function") {
          (res as Promise<void>).catch(() => onLockChangeRef.current?.(false));
        }
      } catch {
        onLockChangeRef.current?.(false);
      }
    } else if (!wantLock && isLocked) {
      try {
        document.exitPointerLock?.();
      } catch {
        // ignore
      }
    }
  }, [opts.active, opts.canLock, opts.stageRef]);

  return { pointerLocked, pointerLockedRef };
}
