import { createStore } from "./store";

export type SpaceGroupVisualStyle = "stack" | "badge" | "folder";

export interface SpaceGroup {
  id: string;
  /** Group display name; auto-generated from the first two space names on creation, freely renameable. */
  name: string;
  /** Whether the user explicitly renamed the group (false = auto-derived from member space names). */
  customNamed: boolean;
  /** Ordered list of space keys (`${deviceId}/${spaceId}`) belonging to this group. */
  spaceKeys: string[];
  /** Visual presentation style derived or customized for the group. */
  style: SpaceGroupVisualStyle;
  /** Optional accent hue token ("pink" | "sky" | "mint" | "lav" | "amber"). */
  accent?: "pink" | "sky" | "mint" | "lav" | "amber";
  /** Whether member spaces are currently expanded in the sidebar. */
  expanded: boolean;
  createdAt: number;
}

export interface SpaceGroupsState {
  groups: SpaceGroup[];
}

const STORAGE_KEY = "herdr-pocket-space-groups-v1";

function safeRead(): SpaceGroupsState {
  try {
    if (typeof localStorage === "undefined") return { groups: [] };
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { groups: [] };
    const parsed = JSON.parse(raw) as Partial<SpaceGroupsState>;
    return {
      groups: Array.isArray(parsed.groups)
        ? parsed.groups.filter((g) => g && typeof g.id === "string" && Array.isArray(g.spaceKeys) && g.spaceKeys.length >= 2)
        : [],
    };
  } catch {
    return { groups: [] };
  }
}

function safeWrite(state: SpaceGroupsState): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore storage errors
  }
}

export const spaceGroupsStore = createStore<SpaceGroupsState>(safeRead());

function commit(updater: (prev: SpaceGroupsState) => SpaceGroupsState): SpaceGroupsState {
  const next = updater(spaceGroupsStore.get());
  spaceGroupsStore.set(next);
  safeWrite(next);
  return next;
}

/**
 * Generates the default combined name from constituent space titles:
 * - 2 spaces: `"弹唱 · 有谱"`
 * - 3+ spaces: `"弹唱 · 有谱 等 3 个"`
 */
export function buildDefaultSpaceGroupName(spaceNames: readonly string[]): string {
  const clean = spaceNames.map((n) => n.trim()).filter(Boolean);
  if (clean.length === 0) return "组合空间";
  if (clean.length === 1) return clean[0]!;
  if (clean.length === 2) return `${clean[0]} · ${clean[1]}`;
  return `${clean[0]} · ${clean[1]} 等 ${clean.length} 个`;
}

/**
 * Derives a tailored visual accent & presentation style hint from the group's name
 * so renamed groups immediately reflect project semantics (e.g. music, AI, ops, web).
 */
export function inferSpaceGroupVisual(name: string): { accent: NonNullable<SpaceGroup["accent"]>; tag: string } {
  const lower = name.toLowerCase();
  if (/音|唱|谱|歌|music|audio|midi/.test(lower)) return { accent: "amber", tag: "音频" };
  if (/ai|模型|研究|kaggle|ml|agent|llm/.test(lower)) return { accent: "lav", tag: "AI" };
  if (/酒|店|餐|运维|服务|ops|prod|deploy/.test(lower)) return { accent: "mint", tag: "业务" };
  if (/web|博客|极客|前端|ui|design/.test(lower)) return { accent: "sky", tag: "产品" };
  return { accent: "pink", tag: "组合" };
}

/** Extracts the canonical owning device ID from a NUL-separated (`hostId\0name`) or slash-separated (`hostId/id`) space key. */
export function spaceKeyDeviceId(spaceKey: string): string | null {
  if (!spaceKey) return null;
  const nulIdx = spaceKey.indexOf("\u0000");
  if (nulIdx > 0) return spaceKey.slice(0, nulIdx);
  const slashIdx = spaceKey.indexOf("/");
  if (slashIdx > 0) return spaceKey.slice(0, slashIdx);
  return null;
}

/** Extracts the human-readable space name from a canonical space key, never exposing the owning machine ID prefix. */
export function spaceKeyDisplayName(spaceKey: string): string {
  if (!spaceKey) return "";
  const nulIdx = spaceKey.indexOf("\u0000");
  if (nulIdx >= 0) return spaceKey.slice(nulIdx + 1) || spaceKey;
  const slashIdx = spaceKey.indexOf("/");
  if (slashIdx >= 0) return spaceKey.slice(slashIdx + 1) || spaceKey;
  return spaceKey;
}

/** Returns true when two space keys belong to the same device (or when neither carries a device prefix). */
export function areSpacesSameDevice(a: string, b: string): boolean {
  const da = spaceKeyDeviceId(a);
  const db = spaceKeyDeviceId(b);
  if (!da || !db) return true;
  return da === db;
}

export function findGroupForSpace(spaceKey: string, state = spaceGroupsStore.get()): SpaceGroup | null {
  return state.groups.find((g) => g.spaceKeys.includes(spaceKey)) ?? null;
}

/**
 * Combines two spaces (or merges a space into an existing group) cleanly.
 * Guarantees each space belongs to at most one group.
 */
export function combineSpacesIntoGroup(
  sourceKey: string,
  targetKey: string,
  nameLookup: (key: string) => string,
): SpaceGroup | null {
  if (!sourceKey || !targetKey || sourceKey === targetKey) return null;
  if (!areSpacesSameDevice(sourceKey, targetKey)) return null;
  let createdOrUpdated: SpaceGroup | null = null;
  commit((prev) => {
    const targetGroup = prev.groups.find((g) => g.spaceKeys.includes(targetKey));
    const cleaned = prev.groups
      .map((g) => {
        if (targetGroup && g.id === targetGroup.id) return g;
        const filtered = g.spaceKeys.filter((k) => k !== sourceKey);
        return { ...g, spaceKeys: filtered };
      })
      .filter((g) => g.spaceKeys.length >= 2 || (targetGroup && g.id === targetGroup.id));

    if (targetGroup) {
      const nextKeys = targetGroup.spaceKeys.includes(sourceKey)
        ? targetGroup.spaceKeys
        : [...targetGroup.spaceKeys, sourceKey];
      const nextName = targetGroup.customNamed
        ? targetGroup.name
        : buildDefaultSpaceGroupName(nextKeys.map(nameLookup));
      const visual = inferSpaceGroupVisual(nextName);
      const updated: SpaceGroup = {
        ...targetGroup,
        spaceKeys: nextKeys,
        name: nextName,
        accent: targetGroup.accent ?? visual.accent,
        expanded: true,
      };
      createdOrUpdated = updated;
      return {
        groups: cleaned.map((g) => (g.id === targetGroup.id ? updated : g)),
      };
    }

    const keys = [targetKey, sourceKey];
    const autoName = buildDefaultSpaceGroupName(keys.map(nameLookup));
    const visual = inferSpaceGroupVisual(autoName);
    const fresh: SpaceGroup = {
      id: `sg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name: autoName,
      customNamed: false,
      spaceKeys: keys,
      style: "stack",
      accent: visual.accent,
      expanded: true,
      createdAt: Date.now(),
    };
    createdOrUpdated = fresh;
    return { groups: [fresh, ...cleaned] };
  });
  return createdOrUpdated;
}

export function moveSpaceIntoGroup(
  sourceKey: string,
  targetGroupId: string,
  nameLookup: (key: string) => string,
): SpaceGroup | null {
  if (!sourceKey || !targetGroupId) return null;
  let updatedGroup: SpaceGroup | null = null;
  commit((prev) => {
    const target = prev.groups.find((g) => g.id === targetGroupId);
    if (!target) return prev;
    if (target.spaceKeys.length > 0 && !areSpacesSameDevice(sourceKey, target.spaceKeys[0]!)) {
      return prev;
    }
    if (target.spaceKeys.includes(sourceKey)) {
      updatedGroup = target;
      return prev;
    }
    const nextGroups: SpaceGroup[] = [];
    for (const g of prev.groups) {
      if (g.id === targetGroupId) {
        const nextKeys = [...g.spaceKeys, sourceKey];
        const nextName = g.customNamed ? g.name : buildDefaultSpaceGroupName(nextKeys.map(nameLookup));
        const visual = inferSpaceGroupVisual(nextName);
        const nextGrp: SpaceGroup = {
          ...g,
          spaceKeys: nextKeys,
          name: nextName,
          accent: g.accent ?? visual.accent,
          expanded: true,
        };
        updatedGroup = nextGrp;
        nextGroups.push(nextGrp);
        continue;
      }
      const filtered = g.spaceKeys.filter((k) => k !== sourceKey);
      if (filtered.length >= 2) {
        const nextName = g.customNamed ? g.name : buildDefaultSpaceGroupName(filtered.map(nameLookup));
        nextGroups.push({ ...g, spaceKeys: filtered, name: nextName });
      }
    }
    return { groups: nextGroups };
  });
  return updatedGroup;
}

export function renameSpaceGroup(
  groupId: string,
  nextName: string,
  style?: SpaceGroupVisualStyle,
): SpaceGroup | null {
  const clean = nextName.trim();
  if (!clean) return null;
  let result: SpaceGroup | null = null;
  commit((prev) => ({
    groups: prev.groups.map((g) => {
      if (g.id !== groupId) return g;
      const visual = inferSpaceGroupVisual(clean);
      const updated: SpaceGroup = {
        ...g,
        name: clean,
        customNamed: true,
        accent: visual.accent,
        ...(style ? { style } : {}),
      };
      result = updated;
      return updated;
    }),
  }));
  return result;
}

export function toggleSpaceGroupExpanded(groupId: string): void {
  commit((prev) => ({
    groups: prev.groups.map((g) => (g.id === groupId ? { ...g, expanded: !g.expanded } : g)),
  }));
}

export function removeSpaceFromGroup(
  groupId: string,
  spaceKey: string,
  nameLookup?: (key: string) => string,
): void {
  commit((prev) => ({
    groups: prev.groups
      .map((g) => {
        if (g.id !== groupId) return g;
        const nextKeys = g.spaceKeys.filter((k) => k !== spaceKey);
        const nextName =
          !g.customNamed && nameLookup
            ? buildDefaultSpaceGroupName(nextKeys.map(nameLookup))
            : g.name;
        return { ...g, spaceKeys: nextKeys, name: nextName };
      })
      .filter((g) => g.spaceKeys.length >= 2),
  }));
}

export function ungroupSpaces(groupId: string): void {
  commit((prev) => ({
    groups: prev.groups.filter((g) => g.id !== groupId),
  }));
}

export function resetSpaceGroupsForTest(groups: SpaceGroup[] = []): void {
  spaceGroupsStore.set({ groups });
}
