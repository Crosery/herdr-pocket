# AI 生图（image-gen）

为个人助理提供文生图、图生图编辑与提示词润色能力，支持 OpenAI 兼容、Gemini 原生与自定义 HTTP 端点，并自动将作品写入 Relay 有界媒体资产仓供表情包工坊与 AI 生视频复用。

## 工具清单

- `image_generate`：按文本描述或参考图 `referenceAssetId` 生成图片并落库。
- `image_edit`：基于已有 `assetId` 或公开图片 URL 重绘/修改画面。
- `image_prompt_refine`：离线将简短创意扩写为结构化高质感提示词。
