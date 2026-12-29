import type { ComponentType } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import { requireNativeView, requireOptionalNativeModule, type EventSubscription } from "expo";

/** A picture from `pickImages`. */
export interface PickedImage {
  name: string;
  mime: "image/jpeg";
  /** Base64, no line breaks. */
  data: string;
  width: number;
  height: number;
  bytes: number;
}

/** A generic file from `pickFiles`. */
export interface PickedFile {
  name: string;
  mime: string;
  /** Local staged URI (`file://...`) for chunked reading or direct streaming without JS OOM. */
  uri: string;
  /** Exact byte size on disk (0 for empty files). */
  bytes: number;
  /** Standard Base64 without line breaks when `0 < bytes <= maxInlineBytes`; empty otherwise. */
  data?: string;
}

export interface DirectFileUploadResult {
  ok: boolean;
  status: number;
  receivedBytes: number;
  error?: string;
}

export interface NativeUploadProgressEvent {
  uploadId: string;
  sent: number;
  total: number;
}

export type VoiceTier = "auto" | "denoise" | "sv" | "tse";

export interface VoiceBenchmarkResult {
  recommendedTier: "denoise" | "sv" | "tse";
  reason: string;
  dpdfUs: number;
  tseRtf: number;
  cores: number;
  ramMb: number;
  soc: string;
  at: number;
}

export interface NativeVoiceState {
  denoise: boolean;
  filter: boolean;
  threshold: number;
  voiceTier?: VoiceTier;
  firstSpeaker?: boolean;
  enrolled: boolean;
  svReady?: boolean;
  tseModelsReady?: boolean;
  tseReady?: boolean;
  modelVersion?: string;
  legacyEnrolled?: boolean;
  modelReady: boolean;
  modelDownloading: boolean;
  svSize?: number;
  modelSize: number;
  recommendedTier?: "denoise" | "sv" | "tse" | null;
  recommendReason?: string | null;
  benchDpdfUs?: number | null;
  benchTseRtf?: number | null;
  benchAt?: number;
}

export interface EnrolledVoiceprint {
  embedding: number[];
  prototypes?: number[][];
  modelVersion?: string;
  hasSample?: boolean;
  route?: string;
  snrDb?: number;
  seconds: number;
  consistency: number;
  lowest: number;
}

export interface PocketRtcEvent {
  id: string;
  kind:
    | "local"
    | "candidate"
    | "complete"
    | "text"
    | "binary"
    | "sent"
    | "buffered"
    | "closed"
    | "ch_open"
    | "ch_text"
    | "ch_binary"
    | "ch_sent"
    | "ch_buffered"
    | "ch_closed";
  data: string;
  /** Dynamic channel identifier for `ch_*` events (`hp-get` / `hp-put`). */
  ch?: string;
  /** Current native SCTP `bufferedAmount` reported alongside `ch_sent` / `ch_buffered`. */
  buffered?: number;
}

/**
 * Native side: voice call audio, alerts as notifications, in-app updates, picking pictures and WebRTC.
 * Android (Kotlin) has all of it. iOS (Swift) has WebRTC, voice, pictures and notifications while
 * the app is open; it has no background alert service (`notifierState().background` false),
 * no battery exemption and no in-app install (`canInstallUpdates()` false, no download/install).
 */
interface PocketNativeModule {
  /** Data-only RTC. All operations are queued on the native networking worker. */
  rtcOpen?(id: string, urls: string[], rpc: string, portal: string): void;
  rtcAnswer?(id: string, sdp: string): void;
  rtcSend?(id: string, text: string): void;
  rtcClose?(id: string): void;
  rtcConsumed?(id: string, count: number): void;
  /** Dynamic ordered binary DataChannels (`hp-get` / `hp-put`); absent on older native binaries. */
  readonly supportsRtcChannels?: boolean;
  rtcOpenChannel?(id: string, chId: string, label: string, ordered: boolean): void;
  rtcSendChannel?(id: string, chId: string, data: string, binary: boolean): void;
  rtcCloseChannel?(id: string, chId: string): void;
  rtcChannelConsumed?(id: string, chId: string, count: number): void;
  rtcStats?(id: string): Promise<{
    localCandidateType?: string;
    remoteCandidateType?: string;
    localIp?: string;
    remoteIp?: string;
    iceRttMs?: number;
    udpLossRate?: number;
  } | null>;
  addListener(event: "onRtc", fn: (event: PocketRtcEvent) => void): EventSubscription;
  readonly supportsHtmlPreview?: boolean;
  /** Native ImageIO + CAKeyframeAnimation animated WebP/GIF/APNG view on iOS. */
  readonly supportsNativeAnimatedImage?: boolean;
  /** Verified native RFC 8439 ChaCha20-Poly1305 AEAD (Android API 28+ BoringSSL / iOS CryptoKit) and fast Base64. */
  readonly supportsNativeChaCha20Poly1305?: boolean;
  /** Native OS CSPRNG (`SecRandomCopyBytes` on iOS / `java.security.SecureRandom` on Android). */
  readonly supportsNativeCsprng?: boolean;
  /** Native background-thread RFC 2898 PBKDF2-HMAC-SHA256 (iOS CommonCrypto / Android BoringSSL). */
  readonly supportsNativePbkdf2Sha256?: boolean;
  chacha20Poly1305Seal?(key: Uint8Array, nonce: Uint8Array, plain: Uint8Array): Uint8Array;
  chacha20Poly1305Open?(key: Uint8Array, nonce: Uint8Array, sealed: Uint8Array): Uint8Array | null;
  bytesToBase64?(bytes: Uint8Array): string;
  randomBytes?(length: number): Uint8Array;
  pbkdf2Sha256?(password: Uint8Array, salt: Uint8Array, iterations: number, dkLen: number): Promise<Uint8Array>;
  startCall(server: string, token: string): void;
  hangup(): void;
  setMuted(muted: boolean): void;
  callState(): { active: boolean; muted: boolean };
  configureNotifier(server: string | null, token: string | null, enabled: boolean, kinds: string[], name: string | null): void;
  /** `background`: alerts also arrive with the app closed. Absent on Android, where they always do; false on iOS. */
  notifierState(): { enabled: boolean; connected: boolean; notificationsAllowed: boolean; batteryUnrestricted: boolean; background?: boolean };
  requestBatteryExemption(): void;
  openNotificationSettings(): void;
  testNotice(title: string, body: string): void;
  /** iOS: asks for the microphone (Android uses PermissionsAndroid). */
  requestMicrophone?(): Promise<boolean>;
  /** iOS: asks to show notifications (Android uses PermissionsAndroid). */
  requestNotificationPermission?(): Promise<boolean>;
  /** In-app update (absent in builds before it existed). */
  appVersion?(): string | null;
  /** Native build number (iOS CFBundleVersion / Android versionCode), absent in older builds. */
  appBuild?(): string | null;
  /** `sha256`: the APK's expected hash, or "" when unknown. */
  downloadUpdate?(url: string, fileName: string, size: number, sha256: string): Promise<string>;
  downloadUpdateUrls?(urls: string[], fileName: string, size: number, sha256: string): Promise<string>;
  cancelUpdate?(): void;
  installUpdate?(path: string): "started" | "permission" | "missing" | "signature_mismatch" | "downgrade" | "invalid_apk" | (string & {});
  canInstallUpdates?(): boolean;
  /** Relay-fallback media cache & native OS player launcher (Android FileProvider / iOS QuickLook). */
  mediaCacheHas?(cacheKey: string, fileName: string, expectedSize: number): boolean;
  writeMediaCacheChunk?(cacheKey: string, fileName: string, offset: number, base64: string, truncate: boolean): Promise<void>;
  commitMediaCacheFile?(cacheKey: string, fileName: string, expectedSize: number): Promise<string>;
  openCachedMediaFile?(cacheKey: string, fileName: string, mime: string): Promise<boolean>;
  /**
   * Picture picker (absent in builds before it existed): up to `max` pictures,
   * each a base64 JPEG whose longest side is at most `maxSide`. Cancelled: [].
   */
  pickImages?(max: number, maxSide: number, quality: number): Promise<PickedImage[]>;
  /**
   * Generic document/file picker (absent in older builds): up to `max` files of any MIME type.
   * Files with `0 < bytes <= maxInlineBytes` also include inline base64 `data`; larger files
   * return only metadata + staged local `uri` for `readFileChunk` / `uploadFileDirect`. Cancelled: [].
   */
  pickFiles?(max: number, maxInlineBytes: number): Promise<PickedFile[]>;
  /** Reads a byte range `[offset, offset + length)` from a staged picked file as single-line Base64. */
  readFileChunk?(uri: string, offset: number, length: number): Promise<string>;
  /** Streams a staged picked file over HTTP POST directly from disk without JS heap inflation. */
  uploadFileDirect?(url: string, uri: string, uploadId: string): Promise<DirectFileUploadResult>;
  /** Cancels an in-flight `uploadFileDirect` transfer by `uploadId`. */
  cancelFileUpload?(uploadId: string): void;
  /** Releases a staged picked file from the native staging cache directory. */
  releasePickedFile?(uri: string): void;
  /** On-device voice denoising and owner voiceprint filtering (absent in older builds). */
  voiceState?(): NativeVoiceState;
  setVoiceSettings?(denoise: boolean, filter: boolean, threshold: number): void;
  setVoiceMode?(tier: VoiceTier, firstSpeaker: boolean): void;
  setVoiceprint?(embedding: number[] | null): void;
  setVoiceprintMeta?(prototypes: number[][] | null, modelVersion: string | null): void;
  prepareVoiceModel?(): Promise<boolean>;
  prepareVoiceTier?(tier: "sv" | "tse"): Promise<boolean>;
  benchmarkVoiceDevice?(): Promise<VoiceBenchmarkResult>;
  cancelVoiceModel?(): void;
  startVoiceEnroll?(): Promise<boolean>;
  finishVoiceEnroll?(): Promise<EnrolledVoiceprint>;
  cancelVoiceEnroll?(): void;
  startVoiceTest?(threshold: number): Promise<boolean>;
  stopVoiceTest?(): void;
  addListener(event: "onCall", fn: (e: { state: "connecting" | "ready" | "ended"; message?: string; muted?: boolean }) => void): EventSubscription;
  addListener(event: "onCallEvent", fn: (e: { json: string }) => void): EventSubscription;
  addListener(event: "onLevel", fn: (e: { mic: number; out: number }) => void): EventSubscription;
  addListener(event: "onNotice", fn: (e: { json: string }) => void): EventSubscription;
  /** iOS also reports `notificationsAllowed` when the person changes it in system settings. */
  addListener(event: "onNotifier", fn: (e: { connected: boolean; notificationsAllowed?: boolean }) => void): EventSubscription;
  addListener(event: "onUpdateProgress", fn: (e: { received: number; total: number }) => void): EventSubscription;
  addListener(event: "onUploadProgress", fn: (e: NativeUploadProgressEvent) => void): EventSubscription;
  addListener(event: "onVoiceModelProgress", fn: (e: { received: number; total: number }) => void): EventSubscription;
  addListener(event: "onEnrollProgress", fn: (e: { level: number; seconds: number; full: boolean }) => void): EventSubscription;
  addListener(
    event: "onVoiceTest",
    fn: (e: {
      level: number;
      speaking: boolean;
      score?: number;
      rawScore?: number;
      protoScore?: number;
      pass?: boolean;
      inferMs?: number;
      route?: string;
    }) => void,
  ): EventSubscription;
}

export interface PocketAnimatedImageProps {
  uri: string | null;
  paused?: boolean;
  contentMode?: "cover" | "contain" | "stretch";
  style?: StyleProp<ViewStyle>;
}

/** Null in builds without the module (e.g. a JS-only reload of an older APK). */
export const PocketNative = requireOptionalNativeModule<PocketNativeModule>("PocketNative");

function resolveNativeAnimatedImageView(): ComponentType<PocketAnimatedImageProps> | null {
  if (!PocketNative?.supportsNativeAnimatedImage) return null;
  try {
    return requireNativeView<PocketAnimatedImageProps>("PocketNative", "PocketAnimatedImageView");
  } catch {
    return null;
  }
}

/** Native iOS animated WebP/GIF/APNG view (null on Android/Web or older native binaries). */
export const PocketAnimatedImageView: ComponentType<PocketAnimatedImageProps> | null =
  resolveNativeAnimatedImageView();
