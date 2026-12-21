# Herdr Pocket Assistant Plugin SDK v1

Herdr Pocket Assistant Plugin SDK v1 provides a typed, composable, security-hardened contract for extending the Relay personal assistant with domain tools, creative media generators, and cross-plugin workflows.

## Quick Start

1. Copy `plugins/_template/` to `plugins/assistant/<your-plugin-id>/`.
2. Define `manifest.json` with `sdkVersion: 1`, `scope: "assistant"`, `category`, `tools`, and optional `requires` / `configFields`.
3. Implement `index.ts` exporting both `manifest` (default & named) and `plugin = defineAssistantPlugin(...)`.
4. Register the plugin in `plugins/registry.ts` and add its ID to `AssistantPluginId` in `packages/protocol/src/index.ts`.

## Manifest Contract (`AssistantPluginManifestV1`)

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `sdkVersion` | `1` | Yes | Protocol contract version. |
| `id` | `string` | Yes | Lowercase kebab-case identifier matching the folder name (`^[a-z][a-z0-9-]{1,47}$`). |
| `scope` | `"assistant"` | Yes | Marks this module as a Relay assistant plugin. |
| `category` | `SdkPluginCategory` | Yes | One of `media`, `creative`, `productivity`, `research`, `dev`, `social`, `automation`. |
| `name` / `nameZh` | `string` | Yes | English and Chinese display titles. |
| `version` | `string` | Yes | Semver string (`x.y.z`). |
| `summary` / `summaryZh` | `string` | Yes | Concise capability descriptions. |
| `icon` | `string` | Yes | Semantic icon identifier (no emoji). |
| `defaultEnabled` | `boolean` | Yes | Default activation state (`false` for optional plugins). |
| `requires` | `string[]` | No | Optional inter-plugin dependency IDs (e.g. `["image-gen"]`). |
| `configFields` | `PluginConfigField[]` | No | Schema-driven form fields (`url`, `secret`, `string`, `select`, `number`, `boolean`). |
| `tools` | `string[]` | Yes | Globally unique snake_case tool names implemented by this plugin. |

## Execution Context (`AssistantPluginContext`)

Every tool `execute(input, ctx)` receives a sandboxed runtime context:

- `ctx.getConfig(key)` — reads non-secret parameters saved for this plugin.
- `ctx.getSecret(key)` — reads AES-256-GCM sealed credentials stored in Relay `ConfigStore`. Plaintext secrets never leave Relay and are scrubbed automatically from tool outputs and logs.
- `ctx.isPluginEnabled(pluginId)` — checks whether another assistant plugin is currently enabled.
- `ctx.invokePluginTool(toolName, input)` — invokes another enabled plugin's tool directly with built-in recursion/cycle protection (`MAX_PLUGIN_CALL_DEPTH = 4`).
- `ctx.saveMediaAsset({ bytes, mimeType, kind, label, caption?, tags?, metadata? })` — stores `image`, `sticker`, `video`, `audio`, or `svg` artifacts in Relay's bounded media asset store and returns `{ assetId, url, mimeType, bytes }`.
- `ctx.listMediaAssets({ kind?, tag?, query?, limit? })` — searches persisted assets for zero-cost reuse (such as the personal sticker library).
- `ctx.getMediaAsset(assetId)` — loads raw asset bytes and metadata by `assetId` for downstream editing or video keyframe composition.
- `ctx.fetchSafe(url, init)` — executes outbound HTTP/HTTPS requests with built-in SSRF protection blocking loopback, RFC1918 private networks, link-local metadata endpoints (`169.254.169.254`), non-HTTP schemes, and private redirect targets.

## Cross-Plugin Composition Examples

- **Sticker Studio -> AI Image Studio**: `sticker_create` checks `image-gen` and invokes `ctx.invokePluginTool("image_generate", ...)` to render raster stickers directly into the personal sticker library, falling back cleanly to crisp local vector stickers when no external API key is present.
- **AI Video Studio -> AI Image Studio**: `video_generate` accepts `firstFrameAssetId` / `lastFrameAssetId` from the media store or sets `autoGenerateFirstFrame: true` to call `image_generate` automatically before submitting the video job.
- **Schedule Brief -> RSS Radar**: `brief_compose_digest` invokes `rss_fetch_feed` when feed URLs are provided and `rss-radar` is enabled.

## Security Invariants

1. **Sealed Secrets**: Fields with `type: "secret"` are sealed at rest with AES-256-GCM; REST responses expose only `{ set: boolean, hint: string | null }`.
2. **SSRF Defense**: All outbound network calls must go through `ctx.fetchSafe(...)`.
3. **Recursion Guard**: Nested `ctx.invokePluginTool` calls abort deterministically once depth reaches `MAX_PLUGIN_CALL_DEPTH` (`4`).
4. **Media Isolation**: Assets are stored under opaque `med_<24hex>` IDs and served via viewer-authenticated HTTP endpoints with `Content-Security-Policy: default-src 'none'; sandbox` and `X-Content-Type-Options: nosniff`.
