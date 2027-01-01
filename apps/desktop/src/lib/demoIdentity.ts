/** Shared identity check without initializing demo fixtures or their persistence bridge. */
export const DEMO_URL = "demo://local";
export const isMockServer = (s?: string | null): boolean => s === DEMO_URL;
