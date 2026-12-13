-keep class ai.onnxruntime.** { *; }
# WebRTC callbacks are invoked by name from JNI.
-keep class org.webrtc.** { *; }
# org.jitsi:webrtc:155.0.1 references optional Dav1dDecoder$Natives from Dav1dDecoderJni without shipping that class.
-dontwarn org.webrtc.Dav1dDecoder$Natives
