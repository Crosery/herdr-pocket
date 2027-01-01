import { useCallback, useMemo, useState } from "react";
import type { Agent } from "@herdr-pocket/protocol";
import {
  computeNextAgentFoldState, groupAgentsByHostSpace, MOBILE_SPACE_AUTO_FOLD_MIN_SPACES,
  shouldAutoFoldQuietSpaceGroup, type SessionsTriagePartition,
} from "../../lib/mobileProjectLocator";

/** Alerts remain pinned outside collapsible rows, but still keep their own projects active. */
export function useSessionSpaceGroups(
  enabled: boolean, triage: SessionsTriagePartition, getSpace: (agent: Agent) => string | null,
  foldedGroups: readonly string[], save: (patch: { foldedGroups: string[] }) => void,
) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const view = useMemo(() => {
    if (!enabled) return { groups: null, working: triage.working, done: triage.done };
    const pinned = new Set(triage.needsYou);
    const running = new Set(triage.working);
    const completed = new Set(triage.done);
    // Unassigned work has no project header and retains its dedicated status section.
    const named = (agent: Agent) => Boolean(getSpace(agent));
    const rows = [...triage.needsYou.filter(named), ...triage.working.filter(named), ...triage.done.filter(named), ...triage.rest];
    const spaces = groupAgentsByHostSpace(rows, getSpace);
    const groups = spaces.map(group => {
      const folded = shouldAutoFoldQuietSpaceGroup({
        foldKey: group.foldKey, canFold: true, spaceCount: spaces.length, totalAgents: rows.length,
        blocked: group.items.filter(a => pinned.has(a)).length,
        working: group.items.filter(a => running.has(a)).length,
        unreadDone: group.items.filter(a => completed.has(a)).length,
        explicitlyFoldedGroups: foldedGroups, manuallyExpandedSpaceFolds: expanded,
      });
      const hasActivity = group.items.some(a => pinned.has(a) || running.has(a) || completed.has(a));
      return { ...group, folded, hasActivity, items: group.items.filter(a => !pinned.has(a)) };
    }).filter(group => group.items.length);
    return { groups, working: triage.working.filter(a => !named(a)), done: triage.done.filter(a => !named(a)) };
  }, [enabled, triage, getSpace, foldedGroups, expanded]);

  const toggleFold = useCallback((key: string, currentlyFolded: boolean) => {
    const next = computeNextAgentFoldState({ key, currentlyFolded, explicitlyFoldedGroups: foldedGroups, manuallyExpandedGroups: expanded });
    setExpanded(next.manuallyExpandedGroups);
    save({ foldedGroups: next.foldedGroups });
  }, [expanded, foldedGroups, save]);
  const directory = useMemo(() => {
    if (!view.groups || view.groups.length < MOBILE_SPACE_AUTO_FOLD_MIN_SPACES) return null;
    const keys = new Set(view.groups.map(g => g.foldKey));
    const allFolded = view.groups.every(g => g.folded);
    const hasActivity = view.groups.some(g => g.hasActivity);
    return {
      spaceCount: keys.size, allFolded,
      onToggleCollapseAll: () => {
        const unrelated = foldedGroups.filter(k => !keys.has(k));
        // A quiet-only directory would otherwise auto-fold again on every tap.
        setExpanded(previous => {
          const next = new Set([...previous].filter(k => !keys.has(k)));
          if (allFolded && !hasActivity) for (const key of keys) next.add(key);
          return next;
        });
        save({ foldedGroups: allFolded ? unrelated : [...unrelated, ...keys] });
      },
    };
  }, [view.groups, foldedGroups, save]);
  return { ...view, toggleFold, directory };
}
