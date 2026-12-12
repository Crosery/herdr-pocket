import type { CdpSession } from "./cdpBrowser.ts";

// Navigation is best effort here. Scripts requiring a particular load state use waitForLoadState.
export const INPUT_TRANSITION_BUDGET_MS = 1000;

/** Listen before dispatch so even a synchronous popup or a completed navigation is observed. */
export async function settleBrowserInput(
  session: Pick<CdpSession, "onCdpEvent" | "refreshNavState" | "waitForLoadSignal">,
  dispatch: () => Promise<void>,
  observePopup: () => Promise<unknown>,
) {
  let popup = false;
  let navigating = false;
  let frame: string | undefined;
  const unsubscribe = session.onCdpEvent?.((method, params) => {
    if (method === "Page.windowOpen") popup = true;
    if (method === "Page.frameRequestedNavigation" || method === "Page.frameStartedLoading") {
      navigating = true;
      frame = params?.frameId;
    } else if (
      method === "Page.loadEventFired" ||
      (method === "Page.frameStoppedLoading" && params?.frameId === frame)
    ) {
      navigating = false;
    }
  });
  try {
    await dispatch();
    // The history response fences events already sent on this page's CDP connection.
    await session.refreshNavState();
    if (popup) await observePopup();
    if (navigating) {
      await session.waitForLoadSignal(INPUT_TRANSITION_BUDGET_MS);
      await session.refreshNavState();
    }
  } finally {
    unsubscribe?.();
  }
}
