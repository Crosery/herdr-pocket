import type { CefRuntimeInstallStatus } from "./bridge";

/**
 * The AI browser plugin is on, but the engine this build needs is not downloaded: the plugin was turned on
 * before the CEF engine existed, or the downloaded engine is older than this build needs. Such installs are
 * taken down once so the user reinstalls from 扩展市场, which downloads the engine.
 */
export function aiBrowserPluginNeedsReinstall(
  pluginEnabled: boolean,
  status: Pick<CefRuntimeInstallStatus, "installed" | "downloading" | "needsUpdate"> | null,
): boolean {
  if (!pluginEnabled || !status || status.downloading) return false;
  return !status.installed || Boolean(status.needsUpdate);
}
