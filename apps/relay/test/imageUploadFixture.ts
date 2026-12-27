import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";

// A complete RGBA pixel, not arbitrary base64 with an image label.
export const IMAGE_FIXTURE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** Parse the actual incoming HTTP file, not a JSON representation of its intent. */
export async function readImageEditUpload(req: IncomingMessage, expectedModel: string, originalPng: Buffer) {
  const type = req.headers["content-type"] ?? "";
  assert.match(type, /^multipart\/form-data;\s*boundary=/i);
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const form = await new Response(new Uint8Array(Buffer.concat(chunks)), { headers: { "content-type": type } }).formData();
  assert.deepEqual([...form.keys()].sort(), ["image", "model", "prompt", "size"]);
  const file = form.get("image");
  assert.ok(file instanceof File);
  assert.equal(file.type, "image/png");
  assert.equal(file.size, originalPng.length);
  assert.equal(file.name, "input.png");
  const image = Buffer.from(await file.arrayBuffer());
  assert.deepEqual(image, originalPng);
  const prompt = form.get("prompt");
  assert.ok(typeof prompt === "string" && prompt.trim());
  assert.equal(form.get("model"), expectedModel);
  assert.match(String(form.get("size")), /^\d+x\d+$/);
  return { image, prompt, model: form.get("model"), mimeType: file.type };
}
