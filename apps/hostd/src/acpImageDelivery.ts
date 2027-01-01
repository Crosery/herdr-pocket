/**
 * Single-source-of-truth multimodal image capability, temp-file CLI argument formatting,
 * and structured image-delivery telemetry for Hostd ACP sessions and built-in CLI bridges.
 */
import type { AcpPromptImageBlock } from "@herdr-pocket/protocol";

export type BuiltinImageBridgeKind = "claude-cli" | "codex-cli" | "pi-cli";

export type AcpImageDropReason = "unsupported_capability" | "invalid_image" | "temp_write_failed";

export interface AcpImageDeliveryTelemetry {
  readonly harness: string;
  readonly model?: string;
  readonly sessionKey: string;
  readonly supportsImages: boolean;
  readonly imagesSent: number;
  readonly imagesDelivered: number;
  readonly imagesDropped: number;
  readonly dropReason?: AcpImageDropReason;
}

export interface PreparedAcpPromptImages {
  readonly imageBlocks: ReadonlyArray<{ readonly type: "image"; readonly mimeType: string; readonly data: string }>;
  readonly imageNote: string;
  readonly telemetry?: AcpImageDeliveryTelemetry;
}

export const ACP_IMAGE_MIME_RE = /^image\/[a-z0-9.+-]+$/i;

/** Non-empty fallback prompt so `pi -p` executes `session.prompt(initialMessage, { images })` on image-only turns. */
export const ACP_IMAGE_ONLY_FALLBACK_PROMPT = "Please inspect the attached image(s).";

/** Built-in CLI ACP bridges that natively receive local image temp-file arguments. */
export const BUILTIN_IMAGE_CAPABLE_BRIDGES: ReadonlySet<BuiltinImageBridgeKind> = new Set([
  "codex-cli",
  "pi-cli",
]);

/** Single source of truth for whether a built-in CLI bridge advertises and delivers image attachments. */
export function builtinBridgeSupportsImages(kind: BuiltinImageBridgeKind): boolean {
  return BUILTIN_IMAGE_CAPABLE_BRIDGES.has(kind);
}

export function isValidAcpPromptImage(
  img: unknown,
): img is { readonly mimeType: string; readonly data: string } {
  if (!img || typeof img !== "object") return false;
  const rec = img as { mimeType?: unknown; data?: unknown };
  return (
    typeof rec.mimeType === "string" &&
    ACP_IMAGE_MIME_RE.test(rec.mimeType.trim()) &&
    typeof rec.data === "string" &&
    rec.data.trim().length > 0
  );
}

/**
 * Formats positional `@<file>` image args and the trailing prompt for `pi -p --mode json`.
 * Places every `@<tempFile>` cleanly before `fullPrompt`, guards dash-prefixed prompts with `--`,
 * and avoids `@`-prefixed prompt text being misparsed as a file path by `pi`.
 */
export function buildPiCliImagePromptArgs(
  tempImageFiles: readonly string[],
  fullPrompt: string,
): string[] {
  const out: string[] = [];
  for (const file of tempImageFiles) {
    out.push(`@${file}`);
  }
  const effectivePrompt = fullPrompt.trim()
    ? fullPrompt
    : tempImageFiles.length > 0
      ? ACP_IMAGE_ONLY_FALLBACK_PROMPT
      : fullPrompt;
  if (effectivePrompt.startsWith("-")) {
    out.push("--");
  }
  out.push(effectivePrompt.startsWith("@") ? ` ${effectivePrompt}` : effectivePrompt);
  return out;
}

/**
 * Prepares ACP `session/prompt` image blocks and computes exact delivery/drop telemetry.
 * Upholds the invariant `imagesSent === imagesDelivered + imagesDropped` whenever images are present.
 */
export function prepareAcpPromptImages(input: {
  readonly harness: string;
  readonly model?: string;
  readonly sessionKey: string;
  readonly supportsImages: boolean;
  readonly images?: readonly AcpPromptImageBlock[];
}): PreparedAcpPromptImages {
  const rawImages = input.images ?? [];
  if (rawImages.length === 0) {
    return { imageBlocks: [], imageNote: "" };
  }

  const validImages = rawImages.filter(isValidAcpPromptImage);
  const imageBlocks = input.supportsImages
    ? validImages.map((img) => ({
        type: "image" as const,
        mimeType: img.mimeType.trim().toLowerCase(),
        data: img.data.trim(),
      }))
    : [];
  const imagesSent = rawImages.length;
  const imagesDelivered = imageBlocks.length;
  const imagesDropped = imagesSent - imagesDelivered;
  const dropReason: AcpImageDropReason | undefined =
    imagesDropped > 0
      ? input.supportsImages
        ? "invalid_image"
        : "unsupported_capability"
      : undefined;
  const imageNote =
    validImages.length > 0 && !input.supportsImages
      ? `\n[当前本地智能体未声明原生图片输入能力，已忽略 ${validImages.length} 张附件截图]`
      : "";
  const telemetry: AcpImageDeliveryTelemetry = {
    harness: input.harness,
    ...(input.model ? { model: input.model } : {}),
    sessionKey: input.sessionKey,
    supportsImages: input.supportsImages,
    imagesSent,
    imagesDelivered,
    imagesDropped,
    ...(dropReason ? { dropReason } : {}),
  };

  return { imageBlocks, imageNote, telemetry };
}

export function formatAcpImageDeliveryLog(telemetry: AcpImageDeliveryTelemetry): string {
  return `[hostd] acp.image_delivery ${JSON.stringify(telemetry)}`;
}

/** Logs structured image delivery/drop counters and notifies any registered observer without throwing. */
export function reportAcpImageDelivery(
  telemetry: AcpImageDeliveryTelemetry,
  onImageDelivery?: (event: AcpImageDeliveryTelemetry) => void,
  logger: Pick<Console, "info" | "warn"> = console,
): void {
  const line = formatAcpImageDeliveryLog(telemetry);
  if (telemetry.imagesDropped > 0) {
    logger.warn(line);
  } else {
    logger.info(line);
  }
  try {
    onImageDelivery?.(telemetry);
  } catch {
    // Never let a telemetry observer abort a live prompt turn.
  }
}

/**
 * Embedded zero-dependency CJS image-handling helpers interpolated into `BUILTIN_CLI_ACP_BRIDGE_JS`.
 * Keeps `pi-cli` / `codex-cli` / `claude-cli` capability advertising, temp-file creation/cleanup,
 * `@<file>` argument formatting, and stderr structured telemetry in one single source of truth.
 */
export const BUILTIN_BRIDGE_IMAGE_HELPER_JS = String.raw`
function builtinBridgeSupportsImages(bridgeKind) {
  return bridgeKind === "codex-cli" || bridgeKind === "pi-cli";
}

function countRawPromptImages(promptBlocks) {
  if (!Array.isArray(promptBlocks)) return 0;
  let count = 0;
  for (const b of promptBlocks) {
    if (b && b.type === "image") count++;
  }
  return count;
}

function extractPromptImages(promptBlocks) {
  if (!Array.isArray(promptBlocks)) return [];
  const out = [];
  for (const b of promptBlocks) {
    if (out.length >= MAX_BRIDGE_IMAGES) break;
    if (!b || b.type !== "image" || typeof b.mimeType !== "string" || typeof b.data !== "string") continue;
    const mime = b.mimeType.trim().toLowerCase();
    if (!/^image\/[a-z0-9.+-]+$/.test(mime)) continue;
    const data = b.data.trim();
    if (!data || data.length > MAX_BRIDGE_IMAGE_BASE64_CHARS) continue;
    out.push({ mimeType: mime, data });
  }
  return out;
}

function imageExt(mimeType) {
  if (mimeType === "image/jpeg" || mimeType === "image/jpg") return ".jpg";
  if (mimeType === "image/webp") return ".webp";
  if (mimeType === "image/gif") return ".gif";
  return ".png";
}

function writeTempImages(images) {
  if (!images.length) return { dir: null, files: [] };
  const dir = mkdtempSync(join(tmpdir(), "hp-acp-img-"));
  const files = [];
  try {
    for (let i = 0; i < images.length; i++) {
      const img = images[i];
      const file = join(dir, "img-" + (i + 1) + imageExt(img.mimeType));
      writeFileSync(file, Buffer.from(img.data, "base64"), { mode: 0o600 });
      files.push(file);
    }
    return { dir, files };
  } catch (err) {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
    throw err;
  }
}

function cleanupTempDir(dir) {
  if (!dir) return;
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}

function buildPiImagePromptArgs(tempFiles, fullPrompt) {
  const out = [];
  for (const file of tempFiles) {
    out.push("@" + file);
  }
  const effectivePrompt = fullPrompt.trim()
    ? fullPrompt
    : tempFiles.length > 0
      ? "Please inspect the attached image(s)."
      : fullPrompt;
  if (effectivePrompt.startsWith("-")) out.push("--");
  out.push(effectivePrompt.startsWith("@") ? " " + effectivePrompt : effectivePrompt);
  return out;
}

function emitBridgeImageTelemetry(bridgeKind, sessionId, imagesSent, imagesDelivered, dropReason) {
  if (!imagesSent) return;
  const imagesDropped = Math.max(0, imagesSent - imagesDelivered);
  const payload = {
    harness: bridgeKind,
    sessionId,
    supportsImages: builtinBridgeSupportsImages(bridgeKind),
    imagesSent,
    imagesDelivered,
    imagesDropped,
    ...(imagesDropped > 0 && dropReason ? { dropReason } : {}),
  };
  try {
    process.stderr.write("[hostd-acp-bridge] acp.image_delivery " + JSON.stringify(payload) + "\n");
  } catch {}
}
`;
