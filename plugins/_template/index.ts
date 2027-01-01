import {
  defineAssistantPlugin,
  type AssistantPluginDefinition,
  type AssistantPluginManifestV1,
} from "../../packages/protocol/src/public/plugin-sdk.ts";
import manifestJson from "./manifest.json" with { type: "json" };

export const manifest: AssistantPluginManifestV1 = manifestJson as AssistantPluginManifestV1;

export const plugin: AssistantPluginDefinition = defineAssistantPlugin({
  manifest,
  tools: [
    {
      name: "example_tool",
      description: "示例 SDK v1 工具：读取插件参数并返回结构化结果。",
      readOnly: true,
      input_schema: {
        type: "object",
        properties: {
          message: { type: "string", description: "输入文本" },
        },
        required: ["message"],
      },
      async execute(input, ctx) {
        const message = typeof input.message === "string" ? input.message.trim() : "";
        if (!message) throw new Error("需要提供 message");
        const prefix =
          typeof ctx.getConfig("greetingPrefix") === "string" && String(ctx.getConfig("greetingPrefix")).trim()
            ? String(ctx.getConfig("greetingPrefix")).trim()
            : "Hello";
        const output = `${prefix}: ${message}`;
        return {
          out: JSON.stringify({ ok: true, output }),
          step: "运行了示例工具",
          data: { output },
        };
      },
    },
  ],
  promptHint() {
    return "example_tool（示例插件工具，复制模板后替换为你的业务能力）";
  },
  healthCheck() {
    return { ok: true, state: "ready", message: "模板插件就绪" };
  },
});

export default manifest;
