import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Agent, Device } from "@herdr-pocket/protocol";
import {
  buildMobileProjectDirectory,
  collectDuplicateSpaceNames,
  formatActiveSpaceScopeLabel,
  matchesActiveSpaceScope,
  normalizeActiveSpaceScope,
  resolveActiveSpaceScope,
  sameActiveSpaceScope,
  type ActiveSpaceScope,
  type ProjectSummaryItem,
} from "./mobileProjectLocator";
import {
  normalizeMobileAgentQuickFilter,
  type MobileAgentQuickFilter,
} from "./mobileQuickSessions";

/**
 * Persisted project/space scope state shared by Classic `agents.tsx` and V3 `ExperimentalSessionsHub`:
 * - Initializes from persisted `savedScope` and mirrors external changes (hydration, server switch, sign-out).
 * - Stays interactive even in isolated tests with partial settings stubs.
 * - Gracefully falls back to `全部` (`null`) once the live host snapshot proves a saved project vanished.
 */
export function usePersistedMobileSpaceScope(input: {
  savedScope: ActiveSpaceScope | null | undefined;
  directory: readonly ProjectSummaryItem[];
  hostFilter: string | null;
  snapshotReady: boolean;
  persist: (next: ActiveSpaceScope | null) => void;
}): {
  activeScope: ActiveSpaceScope | null;
  setScope: (next: ActiveSpaceScope | null) => void;
} {
  const { savedScope, directory, hostFilter, snapshotReady, persist } = input;
  const normalizedSaved = useMemo(() => normalizeActiveSpaceScope(savedScope), [savedScope]);
  const [localScope, setLocalScope] = useState<ActiveSpaceScope | null>(() => normalizedSaved);
  const prevSavedRef = useRef<ActiveSpaceScope | null>(normalizedSaved);

  useEffect(() => {
    if (!sameActiveSpaceScope(prevSavedRef.current, normalizedSaved)) {
      prevSavedRef.current = normalizedSaved;
      setLocalScope(normalizedSaved);
    }
  }, [normalizedSaved]);

  const resolved = useMemo(
    () =>
      resolveActiveSpaceScope({
        saved: localScope,
        directory,
        hostFilter,
        snapshotReady,
      }),
    [directory, hostFilter, localScope, snapshotReady],
  );

  useEffect(() => {
    if (!resolved.shouldClearSaved) return;
    setLocalScope(null);
    if (normalizedSaved !== null) {
      prevSavedRef.current = null;
      persist(null);
    }
  }, [normalizedSaved, persist, resolved.shouldClearSaved]);

  const setScope = useCallback(
    (next: ActiveSpaceScope | null) => {
      const clean = normalizeActiveSpaceScope(next);
      setLocalScope(clean);
      persist(clean);
    },
    [persist],
  );

  return { activeScope: resolved.active, setScope };
}

/**
 * Persisted quick status filter (`all` / `active` / `blocked` / `done`) backed by `useSettings`
 * with server-switch/sign-out sync and local fallback for partial test stubs.
 */
export function usePersistedMobileQuickFilter(input: {
  savedFilter: MobileAgentQuickFilter | undefined;
  persist: (next: MobileAgentQuickFilter) => void;
}): [MobileAgentQuickFilter, (next: MobileAgentQuickFilter) => void] {
  const { savedFilter, persist } = input;
  const normalizedSaved = normalizeMobileAgentQuickFilter(savedFilter);
  const [localFilter, setLocalFilter] = useState<MobileAgentQuickFilter>(() => normalizedSaved);
  const prevSavedRef = useRef<MobileAgentQuickFilter>(normalizedSaved);

  useEffect(() => {
    if (prevSavedRef.current !== normalizedSaved) {
      prevSavedRef.current = normalizedSaved;
      setLocalFilter(normalizedSaved);
    }
  }, [normalizedSaved]);

  const setFilter = useCallback(
    (next: MobileAgentQuickFilter) => {
      const clean = normalizeMobileAgentQuickFilter(next);
      setLocalFilter(clean);
      persist(clean);
    },
    [persist],
  );

  return [localFilter, setFilter];
}

/**
 * Cohesive project/space scope derivation for V3 `ExperimentalSessionsHub`:
 * computes cross-device duplicate space names, project directory, persisted scope restoration
 * with vanished-project fallback, disambiguated display label, and strictly scoped agents.
 */
export function useMobileProjectScopeView(input: {
  all: readonly Agent[];
  hostScoped: readonly Agent[];
  devices: Readonly<Record<string, Pick<Device, "id" | "name" | "online">>>;
  hostFilter: string | null;
  snapshotReady: boolean;
  savedScope: ActiveSpaceScope | null | undefined;
  isOnline: (a: Agent) => boolean;
  persist: (next: ActiveSpaceScope | null) => void;
  getSpaceName?: (a: Agent) => string | null;
}) {
  const { all, hostScoped, devices, hostFilter, snapshotReady, savedScope, isOnline, persist, getSpaceName } = input;
  const duplicateSpaceNames = useMemo(() => collectDuplicateSpaceNames(all, getSpaceName), [all, getSpaceName]);
  const projectDirectory = useMemo(
    () => buildMobileProjectDirectory(hostScoped, devices, isOnline, getSpaceName),
    [devices, getSpaceName, hostScoped, isOnline],
  );
  const { activeScope, setScope } = usePersistedMobileSpaceScope({
    savedScope,
    directory: projectDirectory,
    hostFilter,
    snapshotReady,
    persist,
  });
  const activeLabel = useMemo(
    () => formatActiveSpaceScopeLabel(activeScope, devices, duplicateSpaceNames),
    [activeScope, devices, duplicateSpaceNames],
  );
  const scoped = useMemo(
    () => hostScoped.filter((a) => matchesActiveSpaceScope(a, activeScope, getSpaceName)),
    [activeScope, getSpaceName, hostScoped],
  );
  return { duplicateSpaceNames, projectDirectory, activeScope, setScope, activeLabel, scoped };
}
