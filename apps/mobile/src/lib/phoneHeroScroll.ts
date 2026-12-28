/** Header dimensions in dp. Keep the compact target bigger than a touch target. */
export const PORTRAIT = 72;
export const CONDENSED = 52;

/** An inverted chat list reports zero at the latest message. Make the hysteresis
 * larger than the height difference so relayout alone can't flip the state.
 * Only the portrait needs to hear about transitions, not the chat screen. */
export function createHeroScroll() {
  let condensed = false;
  const subscribers = new Set<(small: boolean) => void>();
  return {
    update(offset: number) {
      const next = condensed ? offset >= CONDENSED / 2 : offset > PORTRAIT;
      if (next === condensed) return;
      condensed = next;
      for (const notify of subscribers) notify(next);
    },
    subscribe(notify: (small: boolean) => void) {
      subscribers.add(notify);
      notify(condensed);
      return () => { subscribers.delete(notify); };
    },
  };
}
