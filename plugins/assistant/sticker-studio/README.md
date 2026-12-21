# 智能表情包工坊（sticker-studio）

声明依赖 `image-gen`，支持跨插件联动调用 `image_generate` 制作高一致性单枚或 4–6 枚成套聊天表情包；未接入外部生图接口时自动提供清爽本地矢量表情兜底并诚实标注来源，同时支持零成本秒查复用个人表情库。

## 工具清单

- `sticker_create`：制作单枚表情包并入库。
- `sticker_pack_create`：批量生成 4–6 枚统一画风套图。
- `sticker_search_library`：按情绪、配文或标签零成本检索个人表情库。
