-keep class ai.onnxruntime.** { *; }
# WebRTC JNI_OnLoad and runtime callbacks look up org.webrtc, org.jni_zero (JniZero/GEN_JNI),
# and J.N by reflection/FindClass; stripping them crashes Release APKs with SIGABRT on connect.
-keep class org.webrtc.** { *; }
-keep class org.jni_zero.** { *; }
-keep class J.N { *; }
-keep class org.jitsi.** { *; }
# Keep Android manifest components & WebRTC JNI observer bridge in pocket-native.
-keep class dev.crosery.pocket.UpdateFileProvider { *; }
-keep class dev.crosery.pocket.BootReceiver { *; }
-keep class dev.crosery.pocket.PocketService { *; }
-keep class dev.crosery.pocket.PocketRtc** { *; }
-keep class dev.crosery.pocket.PocketNativeModule { *; }
-keep class dev.crosery.pocket.DirectCrypto** { *; }
# org.jitsi:webrtc:155.0.1 references optional Dav1dDecoder$Natives from Dav1dDecoderJni without shipping that class.
-dontwarn org.webrtc.Dav1dDecoder$Natives
-dontwarn org.jni_zero.**
