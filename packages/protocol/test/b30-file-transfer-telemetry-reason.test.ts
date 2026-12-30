import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  buildFilePreviewErrorData,
  buildFilePreviewStageData,
  buildFileUploadFallbackData,
  sanitizeTransferErrorCode,
} from "../src/index.ts";

describe("b30 M-03 sanitizeTransferErrorCode preserves structured stage reasons while blocking secrets/paths", () => {
  test("preserves valid snake_case and kebab-case stage reasons instead of collapsing to unknown", () => {
    const validReasons = [
      ["slow_host_read", "slow_host_read"],
      ["slow_ticket", "slow_ticket"],
      ["panel_limit_reached", "panel_limit_reached"],
      ["native_surface_failed", "native_surface_failed"],
      ["first_byte_timeout", "first_byte_timeout"],
      ["ipc_closed", "ipc_closed"],
      ["direct-unavailable", "direct_unavailable"],
      ["WEBVIEW_DESTROYED", "webview_destroyed"],
    ] as const;

    for (const [input, expected] of validReasons) {
      assert.equal(sanitizeTransferErrorCode(input), expected, `string reason "${input}" must be preserved`);
      assert.equal(sanitizeTransferErrorCode(new Error(input)), expected, `Error("${input}") must be preserved`);
      const stageData = buildFilePreviewStageData({
        traceId: "pv_stage_1",
        ext: "png",
        stage: "ticket",
        route: "local-http",
        ms: 420,
        reason: input,
      });
      assert.equal(stageData.reason, expected);
    }

    const fb = buildFileUploadFallbackData({
      traceId: "up_1",
      ext: "pdf",
      fromRoute: "webrtc",
      toRoute: "relay-stream",
      ms: 900,
      reason: "direct_unavailable",
    });
    assert.equal(fb.reason, "direct_unavailable");

    const errData = buildFilePreviewErrorData({
      traceId: "pv_err_1",
      ext: "html",
      route: "local-ipc",
      stage: "render",
      ms: 50,
      error: "native_surface_failed",
      fallbackExhausted: true,
    });
    assert.equal(errData.errorCode, "native_surface_failed");
  });

  test("continues to reject secret-like codes, file paths, domains, and arbitrary prose", () => {
    const blocked = [
      "secret_token_leak",
      "api_key_expired",
      "user_password_invalid",
      ["hp", "live", "1234567890"].join("_"),
      ["sk", "ant", "1234567890"].join("-"),
      ["ghp", "1234567890abcdef"].join("_"),
      ["xoxb", "1234567890"].join("-"),
      "/Users/alice/private/report.png",
      "C:\\Users\\alice\\report.png",
      "pocket.example.com",
      "random prose without any known error keyword",
      "a".repeat(60) + "_code",
    ];
    for (const bad of blocked) {
      assert.equal(sanitizeTransferErrorCode(bad), "unknown", `unsafe input "${bad}" must collapse to unknown`);
    }
  });
});
