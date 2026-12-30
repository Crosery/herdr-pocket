// Build settings kept in app.json rather than in the generated android/ folder:
// - animated WebP (the moving mascot) needs Fresco's animated-webp decoder;
// - phones are arm64: shipping only arm64-v8a cuts the APK by roughly 75 MB
//   (the 32-bit and x86 copies of every native library). The emulator image
//   used for checks (sdk_gphone64_arm64) is arm64 too.
// - expo.useLegacyPackaging=true + android.enableBundleCompression=true +
//   android.enableShrinkResourcesInReleaseBuilds=true compress arm64 .so libs
//   (including onnxruntime/webrtc, 74 MiB uncompressed -> ~27 MiB) and the
//   Hermes JS bundle (9.85 MiB -> ~3.2 MiB), cutting sideload APK size by ~50+ MiB
//   while remaining compatible with Android 15/16 16KB page-size devices.
// - versionCode follows expo.version (1.2.3 -> 1002003, the release workflow's
//   scheme) unless android.versionCode is set, so in-app updates always go up.
const { withGradleProperties } = require("expo/config-plugins");

const SET = {
  "expo.webp.animated": "true",
  reactNativeArchitectures: "arm64-v8a",
  "expo.useLegacyPackaging": "true",
  "android.enableBundleCompression": "true",
  "android.enableMinifyInReleaseBuilds": "true",
  "android.enableShrinkResourcesInReleaseBuilds": "true",
};

function versionCodeOf(version) {
  const raw = String(version ?? "0.0.0").replace(/^v/i, "").trim();
  const [core = "0.0.0", pre = ""] = raw.split("-", 2);
  const [major = 0, minor = 0, patch = 0] = core
    .split(".")
    .map((x) => Number.parseInt(x, 10) || 0);
  // Monotonic across beta.1..beta.98 -> stable (99), strictly > legacy 3026 scheme and << Int32 max.
  let slot = 99;
  if (pre) {
    const m = /(\d+)/.exec(pre);
    const n = m ? Number.parseInt(m[1], 10) : 1;
    if (!Number.isInteger(n) || n < 1 || n > 98) {
      throw new Error(`Unsupported Android prerelease number "${pre}" (expected 1..98 for unique versionCode)`);
    }
    slot = n;
  }
  return Math.max(1, major * 100_000_000 + minor * 100_000 + patch * 100 + slot);
}

module.exports = (config) => {
  config.android = config.android ?? {};
  if (config.android.versionCode == null) config.android.versionCode = versionCodeOf(config.version);
  return withGradleProperties(config, (c) => {
    for (const [key, value] of Object.entries(SET)) {
      const item = c.modResults.find((p) => p.type === "property" && p.key === key);
      if (item) item.value = value;
      else c.modResults.push({ type: "property", key, value });
    }
    return c;
  });
};
