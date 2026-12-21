# 助理插件 SDK v1 模板（`_template`）

复制本目录到 `plugins/assistant/<your-plugin-id>/`，替换 `manifest.json`、`index.ts` 与 `README.md`，并在 `plugins/registry.ts` 与 `packages/protocol/src/index.ts` 注册插件 ID。

详细规范请参考 [`docs/plugins/SDK-v1.md`](../../docs/plugins/SDK-v1.md)。

## 能力清单

- `example_tool`：演示 `defineAssistantPlugin`、只读参数读取（`ctx.getConfig`）、提示词注入与 `healthCheck`。
