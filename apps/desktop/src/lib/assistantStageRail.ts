/** Shared geometry for the desktop stage and incoming event previews. No runtime dependencies. */
export type StageRailMode = "none" | "card" | "bot-side" | "bot-side-wide" | "drawer" | "browser";

export function resolveStageRailReservedPx(stageWidth: number, railMode: StageRailMode): number {
  switch (railMode) {
    case "card":
      return 292;
    case "bot-side":
      return 424;
    case "drawer":
      return 516;
    case "bot-side-wide":
      return 596;
    case "browser": {
      if (!Number.isFinite(stageWidth)) return 520;
      return Math.max(436, Math.min(716, Math.round(stageWidth * 0.5 - 56)));
    }
    default:
      return 0;
  }
}
