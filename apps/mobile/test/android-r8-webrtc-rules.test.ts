import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

describe("Android R8 consumer rules for Jitsi WebRTC", () => {
  it("keeps org.webrtc JNI classes and suppresses missing optional Dav1dDecoder$Natives during minifyReleaseWithR8", () => {
    const gradle = readFileSync(
      new URL("../modules/pocket-native/android/build.gradle", import.meta.url),
      "utf8",
    );
    const rules = readFileSync(
      new URL("../modules/pocket-native/android/consumer-rules.pro", import.meta.url),
      "utf8",
    );

    assert.match(gradle, /org\.jitsi:webrtc:/, "pocket-native Android module declares org.jitsi:webrtc");
    assert.match(rules, /^-keep class org\.webrtc\.\*\* \{ \*; \}$/m, "JNI WebRTC classes must be kept");
    assert.match(
      rules,
      /^-dontwarn org\.webrtc\.Dav1dDecoder\$Natives$/m,
      "R8 must not fail on optional Dav1dDecoder$Natives referenced by org.webrtc.Dav1dDecoderJni",
    );
  });
});
