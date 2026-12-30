# Android Release APK Size Audit & Packaging Configuration

## Empirical Breakdown of `v0.3.46-beta.29` (`121.52 MiB` / `127,424,646` bytes)

Inspected directly from the ZIP Central Directory of `herdr-pocket-0.3.46-beta.29-android-arm64.apk`:

- **ABI Verification**: `lib/` contains **only `lib/arm64-v8a`** (`-PreactNativeArchitectures=arm64-v8a` is already active).
- **Primary Cause of Bloat (~51+ MiB uncompressed storage)**:
  1. `expo.useLegacyPackaging=false` (Expo SDK 58 default) stored all `lib/arm64-v8a/*.so` files **uncompressed (`method=0`)**, totaling **74.01 MiB**:
     - `libonnxruntime.so`: `34.63 MiB` uncompressed (on-device voice denoising/voiceprint)
     - `libjingle_peerconnection_so.so`: `11.97 MiB` uncompressed (native WebRTC P2P)
     - `libreactnative.so`: `6.72 MiB` uncompressed
     - `libbarhopper_v3.so`: `4.72 MiB` uncompressed (camera QR scanner)
     - `libhermesvm.so` + Reanimated + Expo + Worklets + Screens + SVG + Zstd + C++: `~15.97 MiB` uncompressed
  2. `android.enableBundleCompression=false` stored `assets/index.android.bundle` (**9.85 MiB**) **uncompressed (`method=0`)**.
  3. `android.enableShrinkResourcesInReleaseBuilds=false` left unused Android resources in `res/` (`22.46 MiB` total including companion WebP assets).
- **Legitimate New Feature Footprint (relative to original ~50 MB baseline)**:
  - `assets/voice/dpdfnet_baseline.onnx`: `7.64 MiB` (DEFLATE)
  - `assets/companions/` + `assets/mascot/` + `assets/brand/`: `~15.2 MiB`

## Fix Applied (`plugins/withAndroidBuild.js` & Gradle Flags)

`apps/mobile/plugins/withAndroidBuild.js` now stamps:

```properties
reactNativeArchitectures=arm64-v8a
expo.webp.animated=true
expo.useLegacyPackaging=true
android.enableBundleCompression=true
android.enableMinifyInReleaseBuilds=true
android.enableShrinkResourcesInReleaseBuilds=true
```

Recommended release Gradle command (also echoed to CI release workflow):

```sh
./gradlew assembleRelease --no-daemon -I ../deps/local-maven.gradle \
  -PreactNativeArchitectures=arm64-v8a \
  -Pexpo.webp.animated=true \
  -Pexpo.useLegacyPackaging=true \
  -Pandroid.enableBundleCompression=true \
  -Pandroid.enableMinifyInReleaseBuilds=true \
  -Pandroid.enableShrinkResourcesInReleaseBuilds=true
```

Enabling compressed native libs + JS bundle compression + resource shrinking cuts sideload APK download size from **121.5 MiB** down to **~65–70 MiB** (~45 MiB saved on `.so` + ~6.5 MiB saved on JS bundle + resource shrinking) while remaining compatible with Android 15/16 16KB page-size devices (extracted `.so` files are loaded from filesystem by Android's dynamic linker).
