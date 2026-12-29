package dev.crosery.pocket

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings
import androidx.core.app.NotificationManagerCompat
import dev.crosery.pocket.voice.VoiceLab
import dev.crosery.pocket.voice.VoiceModelManager
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class PocketNativeModule : Module() {
  private val rtc = PocketRtc()
  private val context: Context
    get() = requireNotNull(appContext.reactContext) { "React context is not ready" }

  override fun definition() = ModuleDefinition {
    Name("PocketNative")

    Constant("supportsHtmlPreview") { true }
    Constant("supportsNativeChaCha20Poly1305") { DirectCrypto.isSupported() }
    Constant("supportsNativeCsprng") { true }
    Constant("supportsNativePbkdf2Sha256") { true }
    Constant("supportsRtcChannels") { true }
    View(PocketHtmlPreview::class) {
      Events("onPreviewError")
      Prop("html") { view: PocketHtmlPreview, html: String -> view.render(html) }
      OnViewDestroys { view: PocketHtmlPreview -> view.dispose() }
    }

    Events(
      "onRtc",
      "onCall",
      "onCallEvent",
      "onLevel",
      "onNotice",
      "onNotifier",
      "onUpdateProgress",
      "onUploadProgress",
      "onVoiceModelProgress",
      "onEnrollProgress",
      "onVoiceTest",
    )

    OnCreate {
      PocketBus.listener = { name, body -> sendEvent(name, body) }
    }

    OnDestroy {
      PocketBus.listener = null
      rtc.destroy()
    }

    Function("rtcOpen") { id: String, urls: List<String>, rpc: String, portal: String ->
      rtc.open(context, id, urls, rpc, portal)
    }
    Function("rtcAnswer") { id: String, sdp: String -> rtc.answer(id, sdp) }
    Function("rtcSend") { id: String, text: String -> rtc.send(id, text) }
    Function("rtcConsumed") { id: String, count: Int -> rtc.consumed(id, count) }
    Function("rtcOpenChannel") { id: String, chId: String, label: String, ordered: Boolean ->
      rtc.openChannel(id, chId, label, ordered)
    }
    Function("rtcSendChannel") { id: String, chId: String, data: String, binary: Boolean ->
      rtc.sendChannel(id, chId, data, binary)
    }
    Function("rtcCloseChannel") { id: String, chId: String ->
      rtc.closeChannel(id, chId)
    }
    Function("rtcChannelConsumed") { id: String, chId: String, count: Int ->
      rtc.channelConsumed(id, chId, count)
    }
    AsyncFunction("rtcStats") { id: String, promise: Promise ->
      rtc.stats(id) { stats -> promise.resolve(stats) }
    }
    Function("rtcClose") { id: String -> rtc.close(id) }

    /** Verified ChaCha20-Poly1305 AEAD & fast Base64 for direct LAN/VPN portal frames. */
    Function("chacha20Poly1305Seal") { key: ByteArray, nonce: ByteArray, plain: ByteArray ->
      DirectCrypto.seal(key, nonce, plain)
    }
    Function("chacha20Poly1305Open") { key: ByteArray, nonce: ByteArray, sealed: ByteArray ->
      DirectCrypto.open(key, nonce, sealed)
    }
    Function("bytesToBase64") { bytes: ByteArray ->
      DirectCrypto.bytesToBase64(bytes)
    }
    /** OS CSPRNG (`java.security.SecureRandom`) for WebCrypto `crypto.getRandomValues` on Hermes. */
    Function("randomBytes") { length: Int ->
      DirectCrypto.randomBytes(length)
    }
    /** Background-thread hardware-accelerated PBKDF2-HMAC-SHA256 (0ms JS thread block on Hermes). */
    AsyncFunction("pbkdf2Sha256") { password: ByteArray, salt: ByteArray, iterations: Int, dkLen: Int, promise: Promise ->
      Thread {
        try {
          promise.resolve(DirectCrypto.pbkdf2Sha256(password, salt, iterations, dkLen))
        } catch (e: Throwable) {
          promise.reject("E_PBKDF2", e.message ?: "PBKDF2 failed", e)
        }
      }.start()
    }

    /** Starts a voice call (needs RECORD_AUDIO granted first). */
    Function("startCall") { server: String, token: String ->
      PocketService.startCall(context, server, token)
    }

    Function("hangup") {
      PocketService.hangup(context)
    }

    Function("setMuted") { muted: Boolean ->
      VoiceCall.current?.setMuted(muted)
    }

    Function("callState") {
      val c = VoiceCall.current
      mapOf("active" to (c != null), "muted" to (c?.muted ?: false))
    }

    /** Background alerts: stores what the service needs and starts or stops it. */
    Function("configureNotifier") { server: String?, token: String?, enabled: Boolean, kinds: List<String>, name: String? ->
      val p = Prefs(context)
      val changed = p.server != server || p.token != token
      p.server = server
      p.token = token
      if (changed) {
        p.lastTs = 0L
        p.recentIds = emptyList()
      }
      p.notify = enabled && !server.isNullOrEmpty() && !token.isNullOrEmpty()
      p.kinds = kinds.toSet()
      if (!name.isNullOrEmpty()) p.assistantName = name
      PocketService.sync(context)
    }

    Function("notifierState") {
      val p = Prefs(context)
      mapOf(
        "enabled" to p.notify,
        "connected" to (PocketService.notifier?.connected ?: false),
        "notificationsAllowed" to NotificationManagerCompat.from(context).areNotificationsEnabled(),
        "batteryUnrestricted" to (context.getSystemService(Context.POWER_SERVICE) as PowerManager).isIgnoringBatteryOptimizations(context.packageName),
      )
    }

    /** Asks the system to let the service run in the background without being killed. */
    Function("requestBatteryExemption") {
      val i = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${context.packageName}"))
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      try {
        context.startActivity(i)
      } catch (_: Throwable) {
        context.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
      }
    }

    Function("openNotificationSettings") {
      val i = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
        .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      context.startActivity(i)
    }

    /** The installed versionName, e.g. "0.1.0". */
    Function("appVersion") {
      Updater.installedVersion(context)
    }

    /** The installed versionCode, e.g. "304601". */
    Function("appBuild") {
      Updater.installedBuild(context)
    }

    /**
     * Downloads a release APK into the cache; progress arrives as onUpdateProgress.
     * Runs on its own thread so a long download never holds up other native calls.
     */
    AsyncFunction("downloadUpdate") { url: String, name: String, size: Double, sha256: String, promise: Promise ->
      val ctx = context
      Thread {
        try {
          val path = Updater.download(ctx, url, name, size.toLong(), sha256) { got, total ->
            PocketBus.emit("onUpdateProgress", mapOf("received" to got.toDouble(), "total" to total.toDouble()))
          }
          promise.resolve(path)
        } catch (e: Throwable) {
          promise.reject("E_UPDATE_DOWNLOAD", e.message ?: "download failed", e)
        }
      }.start()
    }

    AsyncFunction("downloadUpdateUrls") { urls: List<String>, name: String, size: Double, sha256: String, promise: Promise ->
      val ctx = context
      Thread {
        try {
          val path = Updater.downloadUrls(ctx, urls, name, size.toLong(), sha256) { got, total ->
            PocketBus.emit("onUpdateProgress", mapOf("received" to got.toDouble(), "total" to total.toDouble()))
          }
          promise.resolve(path)
        } catch (e: Throwable) {
          promise.reject("E_UPDATE_DOWNLOAD", e.message ?: "download failed", e)
        }
      }.start()
    }

    Function("cancelUpdate") {
      Updater.cancel()
    }

    /** "started" | "permission" | "missing" | "signature_mismatch" | "downgrade" | "invalid_apk" | "error:..." */
    Function("installUpdate") { path: String ->
      try {
        Updater.install(context, appContext.currentActivity, path)
      } catch (e: Throwable) {
        "error:${e.javaClass.simpleName}:${e.message ?: "install_failed"}"
      }
    }

    Function("canInstallUpdates") {
      Updater.canInstall(context)
    }

    Function("mediaCacheHas") { cacheKey: String, fileName: String, expectedSize: Double ->
      MediaCache.hasCached(context, cacheKey, fileName, expectedSize.toLong())
    }

    AsyncFunction("writeMediaCacheChunk") { cacheKey: String, fileName: String, offset: Double, base64: String, truncate: Boolean, promise: Promise ->
      val ctx = context
      MediaCache.ioExecutor.execute {
        try {
          MediaCache.writeChunk(ctx, cacheKey, fileName, offset.toLong(), base64, truncate)
          promise.resolve(null)
        } catch (e: Throwable) {
          promise.reject("E_MEDIA_CACHE_WRITE", e.message ?: "failed to write media cache chunk", e)
        }
      }
    }

    AsyncFunction("commitMediaCacheFile") { cacheKey: String, fileName: String, expectedSize: Double, promise: Promise ->
      val ctx = context
      MediaCache.ioExecutor.execute {
        try {
          val name = MediaCache.commit(ctx, cacheKey, fileName, expectedSize.toLong())
          promise.resolve(name)
        } catch (e: Throwable) {
          promise.reject("E_MEDIA_CACHE_COMMIT", e.message ?: "failed to commit media cache file", e)
        }
      }
    }

    AsyncFunction("openCachedMediaFile") { cacheKey: String, fileName: String, mime: String, promise: Promise ->
      try {
        val opened = MediaCache.openCached(context, appContext.currentActivity, cacheKey, fileName, mime)
        promise.resolve(opened)
      } catch (e: Throwable) {
        promise.reject("E_MEDIA_CACHE_OPEN", e.message ?: "failed to open cached media file", e)
      }
    }.runOnQueue(Queues.MAIN)

    /**
     * Lets the person pick up to `max` pictures; each comes back as
     * {name, mime, data (base64 JPEG), width, height, bytes}, its longest side at
     * most `maxSide`. Cancelled: an empty list.
     */
    AsyncFunction("pickImages") { max: Int, maxSide: Int, quality: Int, promise: Promise ->
      val activity = appContext.currentActivity
      if (activity == null) promise.reject("E_NO_ACTIVITY", "the app is not in front", null)
      else ImagePick.start(activity, promise, max, maxSide, quality)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("pickFiles") { max: Int, maxInlineBytes: Int, promise: Promise ->
      val activity = appContext.currentActivity
      if (activity == null) promise.reject("E_NO_ACTIVITY", "the app is not in front", null)
      else FilePick.start(activity, promise, max, maxInlineBytes)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("readFileChunk") { uri: String, offset: Double, length: Int, promise: Promise ->
      val ctx = context
      FilePick.ioExecutor.execute {
        try {
          promise.resolve(FilePick.readChunk(ctx, uri, offset.toLong(), length))
        } catch (e: Throwable) {
          promise.reject("E_FILE_CHUNK", e.message ?: "could not read file chunk", e)
        }
      }
    }

    AsyncFunction("uploadFileDirect") { url: String, uri: String, uploadId: String, promise: Promise ->
      val ctx = context
      FilePick.ioExecutor.execute {
        try {
          promise.resolve(FilePick.uploadDirect(ctx, url, uri, uploadId))
        } catch (e: Throwable) {
          promise.reject("E_FILE_UPLOAD", e.message ?: "direct file upload failed", e)
        }
      }
    }

    Function("cancelFileUpload") { uploadId: String ->
      FilePick.cancelUpload(uploadId)
    }

    Function("releasePickedFile") { uri: String ->
      FilePick.releaseFile(context, uri)
    }

    OnActivityResult { _, payload ->
      if (payload.requestCode == ImagePick.REQUEST) ImagePick.onResult(context, payload.resultCode, payload.data)
      else if (payload.requestCode == FilePick.REQUEST) FilePick.onResult(context, payload.resultCode, payload.data)
    }

    /** A local test notification, to check that alerts really show up. */
    Function("testNotice") { title: String, body: String ->
      post(context, "test-${System.currentTimeMillis()}", title, body)
    }

    Function("voiceState") {
      val p = Prefs(context)
      val hasEmb = p.voiceEmbedding != null
      val ver = p.voiceModelVersion
      val enrolled = hasEmb && ver == VoiceModelManager.VOICEPRINT_MODEL_VERSION
      val legacyEnrolled = hasEmb && ver != VoiceModelManager.VOICEPRINT_MODEL_VERSION
      val svReady = VoiceModelManager.isSvModelReady(context)
      val tseModelsReady = VoiceModelManager.isTseModelsReady(context)
      val modelReady = svReady && tseModelsReady
      val tseReady = enrolled && modelReady && VoiceModelManager.hasOwnerSample(context)
      val realRtf = if (p.lastCallTseRtf > 0f) p.lastCallTseRtf.toDouble() else p.benchTseRtf.toDouble()
      mapOf(
        "denoise" to p.voiceDenoise,
        "filter" to p.voiceFilter,
        "threshold" to p.voiceThreshold.toDouble(),
        "voiceTier" to p.voiceTier,
        "firstSpeaker" to p.voiceFirstSpeaker,
        "enrolled" to enrolled,
        "legacyEnrolled" to legacyEnrolled,
        "svReady" to svReady,
        "tseModelsReady" to tseModelsReady,
        "tseReady" to tseReady,
        "modelVersion" to VoiceModelManager.VOICEPRINT_MODEL_VERSION,
        "modelReady" to modelReady,
        "modelDownloading" to VoiceModelManager.downloading,
        "svSize" to VoiceModelManager.SV_PACK_SIZE.toDouble(),
        "modelSize" to VoiceModelManager.MODEL_PACK_SIZE.toDouble(),
        "recommendedTier" to p.benchRecommendedTier,
        "recommendReason" to p.benchReason,
        "benchDpdfUs" to if (p.benchDpdfUs > 0f) p.benchDpdfUs.toDouble() else null,
        "benchTseRtf" to if (realRtf > 0.0) realRtf else null,
        "benchAt" to p.benchAt.toDouble(),
      )
    }

    Function("setVoiceSettings") { denoise: Boolean, filter: Boolean, threshold: Double ->
      val p = Prefs(context)
      p.voiceDenoise = denoise
      p.voiceFilter = filter
      p.voiceThreshold = threshold.toFloat().coerceIn(0.15f, 0.80f)
    }

    Function("setVoiceMode") { tier: String, firstSpeaker: Boolean ->
      val p = Prefs(context)
      p.voiceTier = if (tier in setOf("auto", "denoise", "sv", "tse")) tier else "auto"
      p.voiceFirstSpeaker = firstSpeaker
    }

    Function("setVoiceprint") { embedding: List<Double>? ->
      val p = Prefs(context)
      val arr = embedding?.takeIf { it.isNotEmpty() }?.map { it.toFloat() }?.toFloatArray()
      if (arr == null) {
        p.voiceEmbedding = null
        p.voicePrototypes = null
        p.voiceModelVersion = null
        VoiceModelManager.deleteOwnerSample(context)
      } else {
        p.voiceEmbedding = arr
      }
    }

    Function("setVoiceprintMeta") { prototypes: List<List<Double>>?, modelVersion: String? ->
      val p = Prefs(context)
      p.voicePrototypes = prototypes
        ?.mapNotNull { row -> row.takeIf { it.isNotEmpty() }?.map { it.toFloat() }?.toFloatArray() }
        ?.takeIf { it.isNotEmpty() }
      p.voiceModelVersion = modelVersion?.takeIf { it.isNotEmpty() }
    }

    AsyncFunction("prepareVoiceModel") { promise: Promise ->
      val ctx = context
      Thread {
        try {
          VoiceModelManager.downloadModels(ctx, "tse") { got, total ->
            PocketBus.emit("onVoiceModelProgress", mapOf("received" to got.toDouble(), "total" to total.toDouble()))
          }
          promise.resolve(true)
        } catch (e: Throwable) {
          promise.reject("E_VOICE_MODEL", e.message ?: "模型下载失败", e)
        }
      }.apply { isDaemon = true; start() }
    }

    AsyncFunction("prepareVoiceTier") { tier: String, promise: Promise ->
      val ctx = context
      val cleanTier = if (tier == "sv") "sv" else "tse"
      Thread {
        try {
          VoiceModelManager.downloadModels(ctx, cleanTier) { got, total ->
            PocketBus.emit("onVoiceModelProgress", mapOf("received" to got.toDouble(), "total" to total.toDouble()))
          }
          promise.resolve(true)
        } catch (e: Throwable) {
          promise.reject("E_VOICE_MODEL", e.message ?: "模型下载失败", e)
        }
      }.apply { isDaemon = true; start() }
    }

    AsyncFunction("benchmarkVoiceDevice") { promise: Promise ->
      val ctx = context
      Thread {
        try {
          promise.resolve(VoiceModelManager.benchmarkDevice(ctx))
        } catch (e: Throwable) {
          promise.reject("E_VOICE_BENCH", e.message ?: "性能检测失败", e)
        }
      }.apply { isDaemon = true; start() }
    }

    Function("cancelVoiceModel") {
      VoiceModelManager.cancelDownload()
    }

    AsyncFunction("startVoiceEnroll") { promise: Promise ->
      val ctx = context
      Thread {
        try {
          VoiceLab.startEnroll(ctx)
          promise.resolve(true)
        } catch (e: Throwable) {
          promise.reject("E_VOICE_ENROLL", e.message ?: "打不开麦克风", e)
        }
      }.apply { isDaemon = true; start() }
    }

    AsyncFunction("finishVoiceEnroll") { promise: Promise ->
      val ctx = context
      Thread {
        try {
          promise.resolve(VoiceLab.finishEnroll(ctx))
        } catch (e: Throwable) {
          promise.reject("E_VOICE_ENROLL", e.message ?: "声纹录入失败", e)
        }
      }.apply { isDaemon = true; start() }
    }

    Function("cancelVoiceEnroll") {
      VoiceLab.stop()
    }

    AsyncFunction("startVoiceTest") { threshold: Double, promise: Promise ->
      val ctx = context
      Thread {
        try {
          VoiceLab.startTest(ctx, threshold.toFloat().coerceIn(0.15f, 0.80f))
          promise.resolve(true)
        } catch (e: Throwable) {
          promise.reject("E_VOICE_TEST", e.message ?: "打不开麦克风", e)
        }
      }.apply { isDaemon = true; start() }
    }

    Function("stopVoiceTest") {
      VoiceLab.stop()
    }
  }
}
