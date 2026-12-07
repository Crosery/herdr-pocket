package dev.crosery.pocket

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.util.Base64
import androidx.core.content.FileProvider
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.util.concurrent.Executors

/**
 * Safe cache storage and FileProvider-backed OS player launcher for relay-downloaded audio/video files.
 * Files live under `cacheDir/media-cache/` and are exposed exclusively as `content://` URIs through
 * `UpdateFileProvider` (`${packageName}.pocket.updates`) with `FLAG_GRANT_READ_URI_PERMISSION`,
 * never raw `file://` URIs.
 */
object MediaCache {
  private const val MAX_CACHE_BYTES = 256L * 1024L * 1024L
  private const val MAX_CACHE_AGE_MS = 24L * 60L * 60L * 1000L

  val ioExecutor = Executors.newSingleThreadExecutor()

  private val MIME_BY_EXT = mapOf(
    "mp3" to "audio/mpeg",
    "wav" to "audio/wav",
    "m4a" to "audio/mp4",
    "aac" to "audio/aac",
    "flac" to "audio/flac",
    "ogg" to "audio/ogg",
    "oga" to "audio/ogg",
    "opus" to "audio/opus",
    "wma" to "audio/x-ms-wma",
    "mp4" to "video/mp4",
    "mov" to "video/quicktime",
    "webm" to "video/webm",
    "m4v" to "video/x-m4v",
    "mkv" to "video/x-matroska",
    "avi" to "video/x-msvideo",
    "ogv" to "video/ogg",
    "mpg" to "video/mpeg",
    "mpeg" to "video/mpeg",
  )

  private fun dir(context: Context): File = File(context.cacheDir, "media-cache").apply { mkdirs() }

  private fun sha256Prefix(input: String): String {
    val digest = MessageDigest.getInstance("SHA-256").digest(input.toByteArray(Charsets.UTF_8))
    return digest.take(12).joinToString("") { "%02x".format(it) }
  }

  private fun sanitizeFileName(fileName: String): String {
    val rawBase = fileName.replace('\\', '/').substringAfterLast('/').trim()
    val dotIdx = rawBase.lastIndexOf('.')
    val rawExt = if (dotIdx > 0) rawBase.substring(dotIdx + 1) else ""
    val rawStem = if (dotIdx > 0) rawBase.substring(0, dotIdx) else rawBase
    val cleanStem = rawStem.replace(Regex("[^A-Za-z0-9._-]"), "_").trim('.').ifEmpty { "media" }.take(48)
    val cleanExt = rawExt.replace(Regex("[^A-Za-z0-9]"), "").lowercase().take(12)
    return if (cleanExt.isNotEmpty()) "$cleanStem.$cleanExt" else cleanStem
  }

  private fun safeNameFor(cacheKey: String, fileName: String): String =
    "${sha256Prefix(cacheKey)}_${sanitizeFileName(fileName)}"

  private fun resolveSafeFile(context: Context, name: String): File {
    val root = dir(context)
    val target = File(root, name)
    if (target.parentFile?.canonicalPath != root.canonicalPath) {
      throw SecurityException("unsafe media cache path")
    }
    return target
  }

  fun hasCached(context: Context, cacheKey: String, fileName: String, expectedSize: Long): Boolean {
    val target = resolveSafeFile(context, safeNameFor(cacheKey, fileName))
    if (!target.exists() || !target.isFile) return false
    return expectedSize < 0L || target.length() == expectedSize
  }

  fun writeChunk(
    context: Context,
    cacheKey: String,
    fileName: String,
    offset: Long,
    base64: String,
    truncate: Boolean,
  ) {
    val part = resolveSafeFile(context, "${safeNameFor(cacheKey, fileName)}.part")
    val bytes = if (base64.isEmpty()) ByteArray(0) else Base64.decode(base64, Base64.DEFAULT)
    RandomAccessFile(part, "rw").use { raf ->
      if (truncate) raf.setLength(0L)
      raf.seek(offset.coerceAtLeast(0L))
      if (bytes.isNotEmpty()) raf.write(bytes)
    }
  }

  fun commit(context: Context, cacheKey: String, fileName: String, expectedSize: Long): String {
    val safeName = safeNameFor(cacheKey, fileName)
    val part = resolveSafeFile(context, "$safeName.part")
    val target = resolveSafeFile(context, safeName)
    if (!part.exists()) throw IOException("missing media cache part file")
    if (expectedSize >= 0L && part.length() != expectedSize) {
      part.delete()
      throw IOException("cached media size mismatch (${part.length()} != $expectedSize)")
    }
    if (target.exists()) target.delete()
    if (!part.renameTo(target)) {
      part.inputStream().use { input ->
        target.outputStream().use { output -> input.copyTo(output) }
      }
      part.delete()
    }
    target.setLastModified(System.currentTimeMillis())
    pruneCache(dir(context), keep = target)
    return target.name
  }

  fun normalizeMime(mime: String?, fileName: String): String {
    val base = mime?.substringBefore(';')?.trim()?.lowercase().orEmpty()
    if (base.isNotEmpty() && base != "application/octet-stream" && (base.startsWith("audio/") || base.startsWith("video/"))) {
      return base
    }
    val ext = fileName.replace('\\', '/').substringAfterLast('.').lowercase()
    return MIME_BY_EXT[ext] ?: "application/octet-stream"
  }

  fun openCached(context: Context, activity: Activity?, cacheKey: String, fileName: String, mime: String?): Boolean {
    val target = resolveSafeFile(context, safeNameFor(cacheKey, fileName))
    if (!target.exists() || !target.isFile) return false
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.pocket.updates", target)
    val resolvedMime = normalizeMime(mime, fileName)

    val viewIntent = Intent(Intent.ACTION_VIEW)
      .setDataAndType(uri, resolvedMime)
      .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)

    val pm = context.packageManager
    val primaryReady = viewIntent.resolveActivity(pm) != null
    val launchIntent = if (primaryReady) {
      viewIntent
    } else {
      val fallbackType = when {
        resolvedMime.startsWith("audio/") -> "audio/*"
        resolvedMime.startsWith("video/") -> "video/*"
        else -> "*/*"
      }
      val wildcardIntent = Intent(Intent.ACTION_VIEW)
        .setDataAndType(uri, fallbackType)
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      if (wildcardIntent.resolveActivity(pm) != null) {
        wildcardIntent
      } else {
        Intent.createChooser(viewIntent, fileName).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
    }

    return try {
      if (activity != null) {
        activity.startActivity(launchIntent)
      } else {
        context.startActivity(launchIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
      }
      true
    } catch (_: ActivityNotFoundException) {
      false
    }
  }

  private fun pruneCache(root: File, keep: File) {
    val files = root.listFiles()?.filter { it.isFile && it != keep && !it.name.endsWith(".part") } ?: return
    val cutoff = System.currentTimeMillis() - MAX_CACHE_AGE_MS
    val remaining = mutableListOf<File>()
    for (f in files) {
      if (f.lastModified() < cutoff) f.delete()
      else remaining.add(f)
    }
    var total = keep.length() + remaining.sumOf { it.length() }
    if (total <= MAX_CACHE_BYTES) return
    for (f in remaining.sortedBy { it.lastModified() }) {
      if (total <= MAX_CACHE_BYTES) break
      val len = f.length()
      if (f.delete()) total -= len
    }
  }
}
