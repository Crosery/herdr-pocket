/**
 * Pure attachment-identity helpers shared by `outbox.ts` and `mobileChatDedup.ts`
 * (zero React Native / Zustand runtime imports so hermetic Node tests link cleanly).
 */
import type { PendingAttachmentMeta, PendingSend } from "./store";

type PendingAttachmentSource = Pick<PendingSend, "pictures" | "attachments" | "uploadedPaths">;

/** Total attached images + generic files recorded on a pending send. */
export function pendingAttachmentCount(x: Pick<PendingSend, "pictures" | "attachments">): number {
  return Math.max(x.attachments?.length ?? 0, x.pictures?.length ?? 0);
}

/** True when a pending send carries any image, generic file, or uploaded remote path. */
export function pendingHasAttachments(x: PendingAttachmentSource): boolean {
  return Boolean(x.attachments?.length || x.pictures?.length || x.uploadedPaths?.length);
}

function sameAttachmentMeta(a: PendingAttachmentMeta, b: PendingAttachmentMeta): boolean {
  if (a.id !== b.id) return false;
  if (a.kind !== b.kind) return false;
  if (a.name !== b.name) return false;
  if (a.mime !== b.mime) return false;
  if (a.bytes !== b.bytes) return false;
  if ((a.uri || b.uri) && a.uri !== b.uri) return false;
  if ((a.previewUri || b.previewUri) && a.previewUri !== b.previewUri) return false;
  return true;
}

/**
 * Compares the attachment sets of two pending sends without conflating distinct
 * file-only messages (`spec.pdf` vs `data.zip`) that share empty text and equal count.
 */
export function samePendingAttachmentSet(
  a: Pick<PendingSend, "pictures" | "attachments">,
  b: Pick<PendingSend, "pictures" | "attachments">,
): boolean {
  const countA = pendingAttachmentCount(a);
  const countB = pendingAttachmentCount(b);
  if (countA !== countB) return false;
  if (countA === 0) return true;

  const metaA = a.attachments;
  const metaB = b.attachments;
  if (metaA?.length && metaB?.length) {
    if (metaA.length !== metaB.length) return false;
    return metaA.every((item, idx) => sameAttachmentMeta(item, metaB[idx]!));
  }
  if (metaA?.some((m) => m.kind === "file") || metaB?.some((m) => m.kind === "file")) {
    return false;
  }

  const picsA = a.pictures ?? [];
  const picsB = b.pictures ?? [];
  if (picsA.length !== picsB.length) return false;
  return picsA.every((uri, idx) => uri === picsB[idx]);
}
