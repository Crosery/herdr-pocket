import type { Agent } from "@herdr-pocket/protocol";
import {
  useMobileRemoteLinks as useLinkController,
  type MobileRemoteLinkSurfaces, type MobileRemoteLinksDeps, type PocketDialogComponent,
} from "../lib/useMobileRemoteLinks.ts";

let cachedPocketDialog: PocketDialogComponent | null = null;
let pocketDialogLoader: Promise<PocketDialogComponent> | null = null;

function ensurePocketDialog(): Promise<PocketDialogComponent> {
  if (cachedPocketDialog) return Promise.resolve(cachedPocketDialog);
  if (!pocketDialogLoader) {
    pocketDialogLoader = import("./pocket").then((mod) => {
      cachedPocketDialog = mod.PocketDialog as unknown as PocketDialogComponent;
      return cachedPocketDialog;
    });
  }
  return pocketDialogLoader;
}

const mobileRemoteLinkSurfaces: MobileRemoteLinkSurfaces = {
  cachedDialog: () => cachedPocketDialog,
  loadDialog: ensurePocketDialog,
  loadPortal: async () => (await import("./MobilePortalModal")).MobilePortalModal,
};

/** Both file previews and live chat share these lazy surfaces and the same lifetime checks. */
export function useMobileRemoteLinks(agent: Agent, active: boolean, context: string, deps: MobileRemoteLinksDeps) {
  return useLinkController(agent, active, context, deps, mobileRemoteLinkSurfaces);
}
