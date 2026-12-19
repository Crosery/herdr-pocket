import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { formatUserFacingAssistantError } from "../src/assistant/assistant.ts";

describe("formatUserFacingAssistantError user-facing copy purity", () => {
  test("missing engine/model guidance avoids retired jargon word '配置'", () => {
    const msgAcp = formatUserFacingAssistantError(new Error("未选择可用的电脑智能体"), {
      executionMode: "acp",
    });
    const msgModel = formatUserFacingAssistantError(new Error("未配置可用的文字模型"), {
      executionMode: "model",
    });
    const expected = "尚未选择电脑智能体或文字模型，可在左下角切换，或前往「助理设置」添加模型。";
    assert.equal(msgAcp, expected);
    assert.equal(msgModel, expected);
    assert.equal(msgAcp.includes("配置"), false);
  });
});
