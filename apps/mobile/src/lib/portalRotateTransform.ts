/**
 * Explicit rotation transform helper for React Native Fabric stage views.
 * Always returns an array (`[]` when unrotated) so Fabric's `processTransform`
 * never receives `undefined`/`null` on landscape -> portrait transitions (T-035).
 */
export function resolvePortalRotateTransform(rotated: boolean): Array<{ rotate: string }> {
  return rotated ? [{ rotate: "90deg" }] : [];
}
