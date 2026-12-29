import { createStore } from "./store";

export const tutorialReplayStore = createStore({ open: false, phoneOnly: false });

export function openInteractiveTutorialReplay(): void {
  tutorialReplayStore.set({ open: true, phoneOnly: false });
}

export function openPhoneTutorialReplay(): void {
  tutorialReplayStore.set({ open: true, phoneOnly: true });
}

export function closeInteractiveTutorialReplay(): void {
  tutorialReplayStore.set({ open: false, phoneOnly: false });
}
