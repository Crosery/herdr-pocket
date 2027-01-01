/** The logger is used by the bridge itself. Keep its IPC transport below both
 * the bridge and the high-level native capabilities facade. */
export function isTauri(): boolean {
  return typeof window !== "undefined" && Boolean(window.__TAURI_INTERNALS__);
}

export async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const mod = await import("@tauri-apps/api/core");
  try {
    return await mod.invoke<T>(cmd, args);
  } catch (err) {
    throw new Error(typeof err === "string" ? err : (err as Error)?.message || String(err));
  }
}

export const nativeLog = {
  available: isTauri,
  writeLog: (level: string, kind: string, msg: string, data?: Record<string, unknown>): Promise<void> =>
    isTauri() ? invoke<void>("log_write", { level, kind, msg, data: data ?? null }) : Promise.resolve(),
};
