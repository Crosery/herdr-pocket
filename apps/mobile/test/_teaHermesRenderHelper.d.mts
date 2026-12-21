export interface HermesCsprngStats {
  calls: number;
  totalBytes: number;
}

export interface HermesCsprngProvider {
  randomBytes?: (length: number) => Uint8Array;
  getRandomValues?: <T extends ArrayBufferView>(typedArray: T) => T;
  randomUUID?: () => string;
}

export function createOsCsprngProvider(options?: {
  includeRandomUUID?: boolean;
  mode?: "pocket-native" | "expo-crypto";
}): { provider: HermesCsprngProvider; stats: HermesCsprngStats };

export function setHermesNativeCryptoProviders(providers: {
  PocketNative?: HermesCsprngProvider | null;
  ExpoCrypto?: HermesCsprngProvider | null;
} | null): void;
export function getDefaultHermesCsprngStats(): HermesCsprngStats;
export function getLoadedModuleTrace(): string[];
export function getSharedPayloads(): Array<{ message?: string; url?: string; title?: string }>;
export function clearSharedPayloads(): void;
export function getRouterPushes(): unknown[];
export function clearRouterPushes(): void;
export function getRouterReplaces(): unknown[];
export function clearRouterReplaces(): void;
export function getCapturedPressedStyle(testID: string): Record<string, unknown> | null;
export function triggerScannedBarcode(data: string): void;
export function withShadowedGlobalCrypto<T>(fn: () => Promise<T> | T): Promise<T>;
export function getTopLevelImportSpecifiers(relPath: string): string[];
export function registerMobileTeaHermesHooks(): void;
export function renderThemedMobileTeaHouse(
  ThemeRoot: unknown,
  MobileTeaHouseView: unknown,
  props: Record<string, unknown>,
): string;
export function clickRenderedTestId(testID: string): Promise<void>;
export function clickRenderedLabel(label: string): Promise<void>;
export function hasCapturedHandler(testID: string): boolean;
