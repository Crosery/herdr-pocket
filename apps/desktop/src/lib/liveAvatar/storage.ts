// Budget for each encoded image in the existing avatar storage slots.
export const MAX_STORED_AVATAR_CHARS = 350_000;

type Change = readonly [key: string, value: string | null];

/**
 * Keep the existing per-key format so older clients can read the portrait.
 * Only publish the new avatar after every local write succeeds. Shrink values
 * first; undo successful operations in reverse when quota blocks a later one.
 */
export function persistAvatarChanges(changes: Change[], requireStorage: boolean): boolean {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return !requireStorage;
    const pending = changes.map(([key, value]) => {
      const previous = storage.getItem(key);
      const delta = (value?.length ?? 0) - (previous?.length ?? 0);
      return { key, previous, value, delta };
    }).filter(item => item.value !== item.previous).sort((a, b) => a.delta - b.delta);
    const undo: Change[] = [];
    function write(key: string, value: string | null) {
      if (value === null) storage.removeItem(key);
      else storage.setItem(key, value);
    }
    try {
      for (const { key, value, previous } of pending) {
        write(key, value);
        undo.push([key, previous]);
        if (storage.getItem(key) !== value) throw new Error("未能保存头像");
      }
    } catch {
      for (const [key, value] of undo.reverse()) {
        try { write(key, value); } catch { /* Keep restoring the other keys. */ }
      }
      return false;
    }
    return true;
  } catch {
    // A blocked storage getter or getItem must fail before state is published.
    return false;
  }
}
