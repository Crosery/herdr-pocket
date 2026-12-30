/**
 * Shared React hook for server-scoped persisted mobile session locator state
 * (selected project + device disambiguation, activeOnly, doneOnly, groupMode).
 * Automatically re-hydrates on Relay server switch and clears stale project filters
 * once a non-empty snapshot loads without the previously selected project.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentStatus } from "@herdr-pocket/protocol";
import { settingsStore } from "../lib/store";
import {
  loadPersistedMobileLocatorState,
  normalizeMobileLocatorScope,
  resolveActiveProjectSelection,
  savePersistedMobileLocatorState,
  type MobileProjectSelection,
  type ProjectDirectoryEntry,
} from "./mobileSessionFilters";

export interface UsePersistedMobileLocatorOptions {
  readonly projects: readonly ProjectDirectoryEntry[];
  readonly hasLoadedSnapshot: boolean;
}

export function usePersistedMobileLocator({
  projects,
  hasLoadedSnapshot,
}: UsePersistedMobileLocatorOptions) {
  const server = settingsStore.use((s) => s.server);
  const scope = normalizeMobileLocatorScope(server);

  const initial = loadPersistedMobileLocatorState(server);
  const [projectSelection, setProjectSelection] = useState<MobileProjectSelection | null>(() =>
    initial.spaceFilter
      ? { space: initial.spaceFilter, deviceId: initial.spaceDeviceId }
      : null,
  );
  const [activeOnly, setActiveOnly] = useState<boolean>(() => initial.activeOnly);
  const [statusFilter, setStatusFilter] = useState<AgentStatus | null>(() =>
    initial.doneOnly ? "done" : null,
  );
  const [groupMode, setGroupMode] = useState<"space" | "status">(() => initial.groupMode);
  const hydratedScopeRef = useRef<string>(scope);

  // Re-hydrate cleanly when switching Relay servers without leaking previous server state.
  useEffect(() => {
    if (hydratedScopeRef.current === scope) return;
    const loaded = loadPersistedMobileLocatorState(server);
    hydratedScopeRef.current = scope;
    setProjectSelection(
      loaded.spaceFilter ? { space: loaded.spaceFilter, deviceId: loaded.spaceDeviceId } : null,
    );
    setActiveOnly(loaded.activeOnly);
    setStatusFilter(loaded.doneOnly ? "done" : null);
    setGroupMode(loaded.groupMode);
  }, [scope, server]);

  const activeProject = resolveActiveProjectSelection(projectSelection, projects);

  // Auto-clean stale persisted project once a non-empty snapshot has loaded without it.
  useEffect(() => {
    if (!hasLoadedSnapshot || !projectSelection) return;
    if (!activeProject) {
      setProjectSelection(null);
    }
  }, [hasLoadedSnapshot, projectSelection, activeProject]);

  // Persist changes strictly under the hydrated server scope.
  useEffect(() => {
    if (hydratedScopeRef.current !== scope) return;
    savePersistedMobileLocatorState(server, {
      spaceFilter: projectSelection?.space ?? null,
      spaceDeviceId: projectSelection?.deviceId ?? null,
      doneOnly: !activeOnly && statusFilter === "done",
      activeOnly,
      groupMode,
    });
  }, [scope, server, projectSelection, activeOnly, statusFilter, groupMode]);

  const selectProject = useCallback((next: MobileProjectSelection | null) => {
    setProjectSelection(next);
  }, []);

  const toggleProjectEntry = useCallback((entry: ProjectDirectoryEntry) => {
    setProjectSelection((prev) => {
      if (
        prev &&
        prev.space === entry.space &&
        (!prev.deviceId || prev.deviceId === entry.deviceId)
      ) {
        return null;
      }
      return { space: entry.space, deviceId: entry.deviceId };
    });
  }, []);

  const resetAllFilters = useCallback(() => {
    setActiveOnly(false);
    setStatusFilter(null);
    setProjectSelection(null);
  }, []);

  return {
    projectSelection,
    activeProject,
    activeOnly,
    setActiveOnly,
    statusFilter,
    setStatusFilter,
    groupMode,
    setGroupMode,
    selectProject,
    toggleProjectEntry,
    resetAllFilters,
  };
}
