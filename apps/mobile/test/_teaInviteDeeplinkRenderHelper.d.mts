export function registerMobileTeaDeeplinkRenderHooks(): void;
export function resetMobileDeeplinkMocks(): void;
export function setMobileLinkingMock(opts?: {
  initialUrl?: string | null;
  liveUrl?: string | null;
}): void;
export function setMobileRouteParamsMock(params?: Record<string, string | string[]>): void;
export function getMobileRouterReplaces(): Array<unknown>;
export function getLastCapturedDialogProps(): {
  visible: boolean;
  title: string;
  body?: string;
  onDismiss: () => void;
  actions: Array<{ label: string; tone?: string; loading?: boolean; onPress: () => void | Promise<void> }>;
} | null;
export function renderMobileElementToStaticMarkup(
  component: unknown,
  props?: Record<string, unknown> | null,
): string;
