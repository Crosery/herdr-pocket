import { createStore } from "./store";

/**
 * The terminal focus guard and UI overlays must observe one depth. Keeping
 * this owner outside the component barrel also permits non-visual consumers
 * to read the depth without importing the dialog or tooltip renderers.
 */
export const overlayStore = createStore<{ open: number }>({ open: 0 });
