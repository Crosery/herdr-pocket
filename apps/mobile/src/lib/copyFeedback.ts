/** Match the command card's brief inline acknowledgement, without a persistent banner. */
export const COPY_FEEDBACK_RESET_MS = 1_500;

/** A late native clipboard reply must not acknowledge a different message or room. */
export function createCopyFeedback(setCopied: (id: string | null) => void) {
  let sequence = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function cancel() {
    sequence++;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }

  async function copy(id: string, write: () => Promise<boolean>, current: () => boolean, onFailure: () => void) {
    if (!current()) return;
    cancel();
    const request = sequence;
    setCopied(null);
    let accepted = false;
    try {
      accepted = await write();
    } catch {
      // Native rejection and a negative clipboard result are both failures.
    }
    if (request !== sequence || !current()) return;
    if (!accepted) return onFailure();
    setCopied(id);
    timer = setTimeout(() => {
      timer = undefined;
      if (request === sequence) setCopied(null);
    }, COPY_FEEDBACK_RESET_MS);
  }

  return { copy, cancel };
}
