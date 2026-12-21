package dev.crosery.pocket

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import java.io.File
import java.io.IOException
import java.security.MessageDigest

/** Lets the installer read the downloaded APK through a content:// URI. */
class UpdateFileProvider : FileProvider()

/**
 * In-app update: downloads a release APK into the app's cache, pre-checks package id,
 * signing certificate parity, and version monotonicity to avoid cryptic OEM install conflicts,
 * and safely hands the APK to the system installer without throwing across JSI.
 */
object Updater {
  @Volatile private var activeToken: FastDownloader.CancelToken? = null

  private fun dir(context: Context) = File(context.cacheDir, "updates").apply { mkdirs() }

  private fun hex(bytes: ByteArray) = bytes.joinToString("") { "%02x".format(it) }

  private fun sha256Hex(bytes: ByteArray): String =
    hex(MessageDigest.getInstance("SHA-256").digest(bytes))

  private fun sha256Of(file: File): String {
    val md = MessageDigest.getInstance("SHA-256")
    file.inputStream().use { input ->
      val buf = ByteArray(64 * 1024)
      while (true) {
        val n = input.read(buf)
        if (n < 0) break
        md.update(buf, 0, n)
      }
    }
    return hex(md.digest())
  }

  /**
   * Pure pre-install conflict classifier shared by production install gating and JVM unit tests.
   * Returns `"ok"`, `"invalid_apk"`, `"signature_mismatch"`, or `"downgrade"`.
   */
  internal fun classifyInstallConflict(
    installedPackage: String,
    apkPackage: String?,
    installedVersionCode: Long,
    apkVersionCode: Long,
    installedCerts: Set<String>,
    apkCerts: Set<String>,
  ): String {
    if (apkPackage.isNullOrBlank() || apkPackage != installedPackage) return "invalid_apk"
    if (installedCerts.isNotEmpty() && apkCerts.isNotEmpty() && installedCerts.intersect(apkCerts).isEmpty()) {
      return "signature_mismatch"
    }
    if (installedVersionCode > 0L && apkVersionCode > 0L && apkVersionCode < installedVersionCode) {
      return "downgrade"
    }
    return "ok"
  }

  @Suppress("DEPRECATION")
  private fun certDigests(info: PackageInfo?): Set<String> {
    if (info == null) return emptySet()
    val sigs = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      val si = info.signingInfo
      when {
        si == null -> null
        si.hasMultipleSigners() -> si.apkContentsSigners
        else -> si.signingCertificateHistory
      }
    } else {
      info.signatures
    }
    if (sigs == null || sigs.isEmpty()) return emptySet()
    val out = LinkedHashSet<String>(sigs.size)
    for (s in sigs) {
      try {
        out.add(sha256Hex(s.toByteArray()))
      } catch (_: Throwable) {}
    }
    return out
  }

  @Suppress("DEPRECATION")
  private fun signingFlags(): Int =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      PackageManager.GET_SIGNING_CERTIFICATES
    } else {
      PackageManager.GET_SIGNATURES
    }

  @Suppress("DEPRECATION")
  private fun getArchiveInfoWithSigs(pm: PackageManager, path: String): PackageInfo? =
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        pm.getPackageArchiveInfo(path, PackageManager.PackageInfoFlags.of(signingFlags().toLong()))
      } else {
        pm.getPackageArchiveInfo(path, signingFlags())
      }
    } catch (_: Throwable) {
      try {
        pm.getPackageArchiveInfo(path, 0)
      } catch (_: Throwable) {
        null
      }
    }

  @Suppress("DEPRECATION")
  private fun getInstalledInfoWithSigs(context: Context): PackageInfo? =
    try {
      val pm = context.packageManager
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        pm.getPackageInfo(context.packageName, PackageManager.PackageInfoFlags.of(signingFlags().toLong()))
      } else {
        pm.getPackageInfo(context.packageName, signingFlags())
      }
    } catch (_: Throwable) {
      try {
        context.packageManager.getPackageInfo(context.packageName, 0)
      } catch (_: Throwable) {
        null
      }
    }

  /** Blocking; call off the main thread. Returns the APK's path. `sha256`: "" when unknown. */
  fun download(context: Context, url: String, name: String, size: Long, sha256: String, progress: (Long, Long) -> Unit): String =
    downloadUrls(context, listOf(url), name, size, sha256, progress)

  /**
   * Region-aware, probe-raced multi-mirror parallel download into cache.
   * Returns the verified APK's path. `sha256`: "" when unknown.
   */
  fun downloadUrls(
    context: Context,
    urls: List<String>,
    name: String,
    size: Long,
    sha256: String,
    progress: (Long, Long) -> Unit,
  ): String {
    val want = sha256.lowercase()
    require(name.matches(Regex("^[A-Za-z0-9._-]+\\.apk$"))) { "bad file name" }
    val dir = dir(context)
    // Only the newest download is kept.
    dir.listFiles()?.forEach { if (it.name != name && it.name != "$name.part") it.delete() }
    val target = File(dir, name)
    if (target.exists() && (size <= 0 || target.length() == size) && (want.isEmpty() || sha256Of(target) == want) && isThisApp(context, target)) {
      return target.absolutePath
    }
    val part = File(dir, "$name.part")
    part.delete()

    val token = FastDownloader.CancelToken()
    activeToken = token
    try {
      FastDownloader.download(
        urls = urls,
        partFile = part,
        expectedSize = size,
        expectedSha256 = want,
        token = token,
        onProgress = progress,
      )
    } finally {
      if (activeToken === token) activeToken = null
    }
    if (!isThisApp(context, part)) {
      part.delete()
      throw IOException("not an update of this app")
    }
    target.delete()
    if (!part.renameTo(target)) throw IOException("cannot save the download")
    return target.absolutePath
  }

  fun cancel() {
    activeToken?.cancel()
  }

  private fun isThisApp(context: Context, apk: File): Boolean {
    val info = try {
      context.packageManager.getPackageArchiveInfo(apk.path, 0)
    } catch (_: Throwable) {
      null
    }
    return info?.packageName == context.packageName
  }

  fun installedVersion(context: Context): String? =
    try {
      context.packageManager.getPackageInfo(context.packageName, 0).versionName
    } catch (_: Throwable) {
      null
    }

  fun installedBuild(context: Context): String? =
    try {
      val info = context.packageManager.getPackageInfo(context.packageName, 0)
      val code = PackageInfoCompat.getLongVersionCode(info)
      if (code > 0L) code.toString() else null
    } catch (_: Throwable) {
      null
    }

  /**
   * Pre-verifies the staged APK and opens the system installer safely without throwing across JSI.
   * Returns:
   * - `"started"`: the system installer is open.
   * - `"permission"`: the person first has to allow this app to install apps; settings is open.
   * - `"missing"`: no such file inside the app's updates cache.
   * - `"signature_mismatch"`: APK signing certificate differs from currently installed app.
   * - `"downgrade"`: APK versionCode is lower than the currently installed app.
   * - `"invalid_apk"`: APK could not be parsed or belongs to a different package.
   * - `"error:<reason>"`: system refused to open the installer activity.
   */
  fun install(context: Context, activity: Activity?, path: String): String {
    return try {
      val apk = File(path)
      if (!apk.exists() || apk.parentFile?.canonicalPath != dir(context).canonicalPath) return "missing"

      val archiveInfo = getArchiveInfoWithSigs(context.packageManager, apk.path)
      val installedInfo = getInstalledInfoWithSigs(context)
      val conflict = classifyInstallConflict(
        installedPackage = context.packageName,
        apkPackage = archiveInfo?.packageName,
        installedVersionCode = installedInfo?.let { PackageInfoCompat.getLongVersionCode(it) } ?: -1L,
        apkVersionCode = archiveInfo?.let { PackageInfoCompat.getLongVersionCode(it) } ?: -1L,
        installedCerts = certDigests(installedInfo),
        apkCerts = certDigests(archiveInfo),
      )
      if (conflict != "ok") {
        if (conflict == "invalid_apk") apk.delete()
        return conflict
      }

      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !context.packageManager.canRequestPackageInstalls()) {
        val permIntent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}"))
        val opened = launchSafe(context, activity, permIntent) ||
          launchSafe(context, activity, Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}")))
        return if (opened) "permission" else "error:cannot_open_install_permission"
      }

      val uri = FileProvider.getUriForFile(context, "${context.packageName}.pocket.updates", apk)
      val intent = Intent(Intent.ACTION_VIEW)
        .setDataAndType(uri, "application/vnd.android.package-archive")
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      if (launchSafe(context, activity, intent)) "started" else "error:cannot_open_installer"
    } catch (e: Throwable) {
      "error:${e.javaClass.simpleName}:${e.message ?: "install_failed"}"
    }
  }

  /**
   * Launches from the visible activity when active, otherwise via application context with
   * FLAG_ACTIVITY_NEW_TASK (never FLAG_ACTIVITY_CLEAR_TASK, which would tear down our own task).
   */
  private fun launchSafe(context: Context, activity: Activity?, intent: Intent): Boolean {
    return try {
      if (activity != null && !activity.isFinishing && !activity.isDestroyed) {
        activity.startActivity(intent)
      } else {
        context.startActivity(Intent(intent).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
      }
      true
    } catch (_: Throwable) {
      try {
        context.startActivity(Intent(intent).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        true
      } catch (_: Throwable) {
        false
      }
    }
  }

  fun canInstall(context: Context): Boolean =
    try {
      Build.VERSION.SDK_INT < Build.VERSION_CODES.O || context.packageManager.canRequestPackageInstalls()
    } catch (_: Throwable) {
      false
    }
}
