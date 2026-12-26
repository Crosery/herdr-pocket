/**
 * Authoritative `space.delete` payload builder for Mobile clients.
 *
 * Only sends `spaceId` when backed by a verified `SpaceInfo.id` from `spaces.list`.
 * Never synthesizes `spaceId` from display name `spaceName` (which breaks spaces whose
 * real `id !== name` and risks targeting an unrelated space whose `id` matches `name`).
 */

export interface SpaceInfoLike {
  id?: string | null;
  name?: string | null;
}

export interface MobileSpaceDeletePayload {
  spaceId?: string;
  spaceName: string;
}

export function resolveAuthoritativeSpaceId(
  spaces: readonly SpaceInfoLike[] | undefined,
  spaceName: string,
): string | undefined {
  const target = spaceName.trim();
  if (!target || !spaces?.length) return undefined;
  const matchedIds = new Set<string>();
  for (const sp of spaces) {
    const name = typeof sp?.name === "string" ? sp.name.trim() : "";
    const id = typeof sp?.id === "string" ? sp.id.trim() : "";
    if (name === target && id) matchedIds.add(id);
  }
  if (matchedIds.size !== 1) return undefined;
  return [...matchedIds][0];
}

export function buildMobileSpaceDeletePayload(
  spaceName: string,
  authoritativeSpaceId?: string | null,
): MobileSpaceDeletePayload {
  const cleanName = spaceName.trim();
  const cleanId = typeof authoritativeSpaceId === "string" ? authoritativeSpaceId.trim() : "";
  if (cleanId) {
    return { spaceId: cleanId, spaceName: cleanName };
  }
  return { spaceName: cleanName };
}
