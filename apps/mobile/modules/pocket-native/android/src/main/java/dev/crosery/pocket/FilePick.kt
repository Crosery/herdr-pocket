package dev.crosery.pocket

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import expo.modules.kotlin.Promise
import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okio.BufferedSink
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.net.URI
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Native document/file picker, chunked reader, and direct HTTP file streamer for Android.
 *
 * Uses `Intent.ACTION_OPEN_DOCUMENT` (`CATEGORY_OPENABLE`, `EXTRA_ALLOW_MULTIPLE`) and streams
 * picked documents into a private staging cache (`cacheDir/picked-files/`) using a fixed 64 KiB
 * buffer so large files (up to 1 GiB) never blow JS or JVM memory.
 */
object FilePick {
  /** Activity request code distinct from `ImagePick.REQUEST` (`0x7e51`). */
  const val REQUEST = 0x7e52

  /** Maximum number of files accepted in a single pick call. */
  const val MAX_PICK_COUNT = 20

  /** Maximum single picked file size (1 GiB, matching protocol `LARGE_PUT_LIMITS.maxFileBytes`). */
  const val MAX_FILE_BYTES = 1024L * 1024L * 1024L

  /** Default inline Base64 cutoff (5 MiB, matching protocol `PUT_LIMITS.fileBytes`). */
  const val DEFAULT_MAX_INLINE_BYTES = 5 * 1024 * 1024

  /** Streaming I/O buffer size (64 KiB). */
  const val STREAM_BUFFER_BYTES = 64 * 1024

  /** Upper bound for one `readFileChunk` call (8 MiB) to guard native heap. */
  const val MAX_READ_CHUNK_BYTES = 8 * 1024 * 1024

  /** Private staging directory under `context.cacheDir`. */
  const val STAGING_DIR_NAME = "picked-files"

  /** Total staging cache retention ceiling (1.5 GiB). */
  private const val MAX_STAGING_CACHE_BYTES = 1536L * 1024L * 1024L

  /** Staging cache TTL (24 hours). */
  private const val MAX_STAGING_AGE_MS = 24L * 60L * 60L * 1000L

  private const val SANITIZED_STEM_MAX_CHARS = 48
  private const val SANITIZED_EXT_MAX_CHARS = 12
  private const val DIRECT_CONNECT_TIMEOUT_SEC = 15L
  private const val DIRECT_WRITE_TIMEOUT_SEC = 120L
  private const val DIRECT_READ_TIMEOUT_SEC = 120L
  private const val PROGRESS_EMIT_MIN_INTERVAL_MS = 80L
  private const val PROGRESS_EMIT_MIN_BYTES = 64L * 1024L
  private const val MAX_CANCELLED_UPLOAD_TOMBSTONES = 256
  private const val DEFAULT_MIME = "application/octet-stream"
  private const val DEFAULT_FILE_NAME = "file"

  private val MIME_RE = Regex("^[a-z0-9][a-z0-9!#$&^_.+-]*/[a-z0-9][a-z0-9!#$&^_.+-]*$", RegexOption.IGNORE_CASE)

  private val MIME_BY_EXT: Map<String, String> = mapOf(
    "pdf" to "application/pdf",
    "txt" to "text/plain",
    "log" to "text/plain",
    "md" to "text/markdown",
    "markdown" to "text/markdown",
    "csv" to "text/csv",
    "json" to "application/json",
    "xml" to "application/xml",
    "yaml" to "application/yaml",
    "yml" to "application/yaml",
    "toml" to "application/toml",
    "html" to "text/html",
    "htm" to "text/html",
    "css" to "text/css",
    "js" to "text/javascript",
    "mjs" to "text/javascript",
    "cjs" to "text/javascript",
    "ts" to "text/typescript",
    "tsx" to "text/typescript",
    "jsx" to "text/javascript",
    "py" to "text/x-python",
    "rs" to "text/x-rust",
    "go" to "text/x-go",
    "java" to "text/x-java-source",
    "kt" to "text/x-kotlin",
    "swift" to "text/x-swift",
    "sh" to "text/x-shellscript",
    "sql" to "application/sql",
    "zip" to "application/zip",
    "tar" to "application/x-tar",
    "gz" to "application/gzip",
    "7z" to "application/x-7z-compressed",
    "rar" to "application/vnd.rar",
    "doc" to "application/msword",
    "docx" to "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xls" to "application/vnd.ms-excel",
    "xlsx" to "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "ppt" to "application/vnd.ms-powerpoint",
    "pptx" to "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "jpg" to "image/jpeg",
    "jpeg" to "image/jpeg",
    "png" to "image/png",
    "webp" to "image/webp",
    "gif" to "image/gif",
    "svg" to "image/svg+xml",
    "mp4" to "video/mp4",
    "mov" to "video/quicktime",
    "webm" to "video/webm",
    "mp3" to "audio/mpeg",
    "wav" to "audio/wav",
    "m4a" to "audio/mp4",
    "ogg" to "audio/ogg",
  )

  private class Pending(val promise: Promise, val max: Int, val maxInlineBytes: Int)

  private var pending: Pending? = null
  private val uploadLock = Any()
  private val activeUploads = HashMap<String, Call>()
  private val cancelledUploads = LinkedHashSet<String>()
  val ioExecutor = Executors.newCachedThreadPool()

  private val uploadClient: OkHttpClient by lazy {
    OkHttpClient.Builder()
      .connectTimeout(DIRECT_CONNECT_TIMEOUT_SEC, TimeUnit.SECONDS)
      .writeTimeout(DIRECT_WRITE_TIMEOUT_SEC, TimeUnit.SECONDS)
      .readTimeout(DIRECT_READ_TIMEOUT_SEC, TimeUnit.SECONDS)
      .build()
  }

  fun start(activity: Activity, promise: Promise, max: Int, maxInlineBytes: Int) {
    // A pick that never came back (e.g., Activity replaced) resolves cleanly as cancelled.
    pending?.promise?.resolve(emptyList<Any>())
    val safeMax = max.coerceIn(1, MAX_PICK_COUNT)
    val safeInline = maxInlineBytes.coerceIn(0, DEFAULT_MAX_INLINE_BYTES)
    pending = Pending(promise, safeMax, safeInline)
    try {
      activity.startActivityForResult(buildIntent(safeMax), REQUEST)
    } catch (e: Throwable) {
      pending = null
      promise.reject("E_FILE_PICK", e.message ?: "no file picker available on this phone", e)
    }
  }

  fun onResult(context: Context, resultCode: Int, data: Intent?) {
    val p = pending ?: return
    pending = null
    val uris = if (resultCode == Activity.RESULT_OK) extractUris(data).take(p.max) else emptyList()
    if (uris.isEmpty()) {
      p.promise.resolve(emptyList<Any>())
      return
    }
    ioExecutor.execute {
      try {
        val stagedDir = stagingDir(context)
        val out = uris.map { uri -> stageDocument(context, stagedDir, uri, p.maxInlineBytes) }
        pruneStagingDir(stagedDir, keepPaths = out.mapNotNull { it["uri"] as? String }.toSet())
        p.promise.resolve(out)
      } catch (e: Throwable) {
        p.promise.reject("E_FILE_READ", e.message ?: "could not read the selected file", e)
      }
    }
  }

  private fun buildIntent(max: Int): Intent =
    Intent(Intent.ACTION_OPEN_DOCUMENT)
      .addCategory(Intent.CATEGORY_OPENABLE)
      .setType("*/*")
      .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, max > 1)

  private fun extractUris(data: Intent?): List<Uri> {
    if (data == null) return emptyList()
    val clip = data.clipData
    if (clip != null && clip.itemCount > 0) {
      return (0 until clip.itemCount).mapNotNull { clip.getItemAt(it)?.uri }
    }
    return listOfNotNull(data.data)
  }

  private fun stagingDir(context: Context): File =
    File(context.cacheDir, STAGING_DIR_NAME).apply { mkdirs() }

  private fun stageDocument(
    context: Context,
    stagedDir: File,
    uri: Uri,
    maxInlineBytes: Int,
  ): Map<String, Any> {
    val displayName = resolveDisplayName(context, uri)
    val rawMime = try {
      context.contentResolver.getType(uri)
    } catch (_: Throwable) {
      null
    }
    val mime = normalizePickedMime(rawMime, displayName)
    val diskName = "${UUID.randomUUID().toString().replace("-", "").take(16)}_${sanitizeStagedFileName(displayName)}"
    val target = File(stagedDir, diskName)
    if (target.parentFile?.canonicalPath != stagedDir.canonicalPath) {
      throw SecurityException("unsafe staged file path")
    }

    var totalBytes = 0L
    val buf = ByteArray(STREAM_BUFFER_BYTES)
    val input = context.contentResolver.openInputStream(uri)
      ?: throw IOException("could not open selected document")
    try {
      input.use { stream ->
        FileOutputStream(target).use { out ->
          while (true) {
            val read = stream.read(buf)
            if (read < 0) break
            if (read == 0) continue
            totalBytes += read.toLong()
            if (totalBytes > MAX_FILE_BYTES) {
              throw IOException("selected file exceeds 1 GiB limit")
            }
            out.write(buf, 0, read)
          }
        }
      }
    } catch (e: Throwable) {
      target.delete()
      throw e
    }

    val inlineData = if (totalBytes > 0L && totalBytes <= maxInlineBytes.toLong()) {
      DirectCrypto.bytesToBase64(target.readBytes())
    } else {
      ""
    }

    return mapOf(
      "name" to displayName,
      "mime" to mime,
      "uri" to toFileUri(target),
      "bytes" to totalBytes.toDouble(),
      "data" to inlineData,
    )
  }

  fun readChunk(context: Context, uriOrPath: String, offset: Long, length: Int): String {
    val file = resolveContainedStagedFile(stagingDir(context), uriOrPath)
    return readChunkBase64FromFile(file, offset, length)
  }

  fun releaseFile(context: Context, uriOrPath: String): Boolean {
    return try {
      val file = resolveContainedStagedFile(stagingDir(context), uriOrPath)
      if (file.exists() && file.isFile) file.delete() else false
    } catch (_: Throwable) {
      false
    }
  }

  fun uploadDirect(context: Context, url: String, uriOrPath: String, uploadId: String): Map<String, Any> {
    val parsedUrl = try {
      URI(url)
    } catch (e: Throwable) {
      return mapOf("ok" to false, "status" to 0, "receivedBytes" to 0.0, "error" to "invalid upload url")
    }
    val scheme = parsedUrl.scheme?.lowercase().orEmpty()
    if (scheme != "http" && scheme != "https") {
      return mapOf("ok" to false, "status" to 0, "receivedBytes" to 0.0, "error" to "unsupported upload url scheme")
    }

    val file = resolveContainedStagedFile(stagingDir(context), uriOrPath)
    if (!file.exists() || !file.isFile) {
      return mapOf("ok" to false, "status" to 0, "receivedBytes" to 0.0, "error" to "staged file missing")
    }
    val totalBytes = file.length()
    val body = object : RequestBody() {
      override fun contentType() = DEFAULT_MIME.toMediaType()
      override fun contentLength(): Long = totalBytes
      override fun writeTo(sink: BufferedSink) {
        val buf = ByteArray(STREAM_BUFFER_BYTES)
        var sent = 0L
        var lastEmitAt = 0L
        var lastEmitBytes = 0L
        FileInputStream(file).use { input ->
          while (true) {
            val read = input.read(buf)
            if (read < 0) break
            if (read == 0) continue
            sink.write(buf, 0, read)
            sent += read.toLong()
            val now = System.currentTimeMillis()
            if (
              sent == totalBytes ||
              (now - lastEmitAt >= PROGRESS_EMIT_MIN_INTERVAL_MS && sent - lastEmitBytes >= PROGRESS_EMIT_MIN_BYTES)
            ) {
              lastEmitAt = now
              lastEmitBytes = sent
              PocketBus.emit(
                "onUploadProgress",
                mapOf("uploadId" to uploadId, "sent" to sent.toDouble(), "total" to totalBytes.toDouble()),
              )
            }
          }
        }
      }
    }

    val request = Request.Builder()
      .url(url)
      .post(body)
      .build()
    val call = uploadClient.newCall(request)
    if (!registerActiveUpload(uploadId, call)) {
      return mapOf(
        "ok" to false,
        "status" to 0,
        "receivedBytes" to 0.0,
        "error" to "upload cancelled",
      )
    }
    return try {
      call.execute().use { resp ->
        val rawBody = resp.body?.string().orEmpty()
        var receivedBytes = if (resp.isSuccessful) totalBytes else 0L
        if (rawBody.isNotEmpty()) {
          try {
            val obj = JSONObject(rawBody)
            if (obj.has("receivedBytes")) {
              receivedBytes = obj.optLong("receivedBytes", receivedBytes)
            }
          } catch (_: Throwable) {
            // Non-JSON response body is fine; rely on HTTP status.
          }
        }
        val ok = resp.isSuccessful
        buildMap {
          put("ok", ok)
          put("status", resp.code)
          put("receivedBytes", receivedBytes.toDouble())
          if (!ok) put("error", "HTTP ${resp.code}")
        }
      }
    } catch (e: Throwable) {
      mapOf(
        "ok" to false,
        "status" to 0,
        "receivedBytes" to 0.0,
        "error" to (e.message ?: "direct upload failed"),
      )
    } finally {
      unregisterActiveUpload(uploadId, call)
    }
  }

  internal fun registerActiveUpload(uploadId: String, call: Call): Boolean = synchronized(uploadLock) {
    if (cancelledUploads.remove(uploadId)) {
      return false
    }
    activeUploads[uploadId] = call
    true
  }

  internal fun unregisterActiveUpload(uploadId: String, call: Call) = synchronized(uploadLock) {
    if (activeUploads[uploadId] === call) {
      activeUploads.remove(uploadId)
    }
  }

  internal fun cancelledTombstoneCountForTest(): Int = synchronized(uploadLock) { cancelledUploads.size }

  internal fun resetUploadStateForTest() = synchronized(uploadLock) {
    activeUploads.clear()
    cancelledUploads.clear()
  }

  fun cancelUpload(uploadId: String) {
    val toCancel = synchronized(uploadLock) {
      val active = activeUploads.remove(uploadId)
      if (active == null) {
        cancelledUploads.remove(uploadId)
        cancelledUploads.add(uploadId)
        while (cancelledUploads.size > MAX_CANCELLED_UPLOAD_TOMBSTONES) {
          val oldest = cancelledUploads.iterator().next()
          cancelledUploads.remove(oldest)
        }
      }
      active
    }
    toCancel?.cancel()
  }

  private fun resolveDisplayName(context: Context, uri: Uri): String {
    val queried = try {
      context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
        if (c.moveToFirst()) c.getString(0) else null
      }
    } catch (_: Throwable) {
      null
    }
    val raw = queried?.takeIf { it.isNotBlank() }
      ?: uri.lastPathSegment?.substringAfterLast('/')?.takeIf { it.isNotBlank() }
      ?: DEFAULT_FILE_NAME
    return sanitizeDisplayName(raw)
  }

  internal fun sanitizeDisplayName(rawName: String): String {
    val base = rawName.replace('\\', '/').substringAfterLast('/').trim()
    val cleaned = base
      .replace(Regex("[\\x00-\\x1f\\x7f]"), "")
      .trim()
      .trimStart('.')
    return cleaned.ifEmpty { DEFAULT_FILE_NAME }
  }

  internal fun sanitizeStagedFileName(rawName: String): String {
    val base = sanitizeDisplayName(rawName)
    val dotIdx = base.lastIndexOf('.')
    val rawExt = if (dotIdx > 0) base.substring(dotIdx + 1) else ""
    val rawStem = if (dotIdx > 0) base.substring(0, dotIdx) else base
    val cleanStem = rawStem
      .replace(Regex("[^A-Za-z0-9._-]"), "_")
      .trim('.')
      .ifEmpty { DEFAULT_FILE_NAME }
      .take(SANITIZED_STEM_MAX_CHARS)
    val cleanExt = rawExt
      .replace(Regex("[^A-Za-z0-9]"), "")
      .lowercase()
      .take(SANITIZED_EXT_MAX_CHARS)
    return if (cleanExt.isNotEmpty()) "$cleanStem.$cleanExt" else cleanStem
  }

  internal fun normalizePickedMime(rawMime: String?, fileName: String): String {
    val cleaned = rawMime?.substringBefore(';')?.trim()?.lowercase().orEmpty()
    if (cleaned.isNotEmpty() && cleaned != DEFAULT_MIME && cleaned != "*/*" && MIME_RE.matches(cleaned)) {
      return cleaned
    }
    val ext = fileName.replace('\\', '/').substringAfterLast('/').substringAfterLast('.', "").lowercase()
    if (ext.isNotEmpty()) {
      MIME_BY_EXT[ext]?.let { return it }
      val fromMap = try {
        MimeTypeMap.getSingleton()?.getMimeTypeFromExtension(ext)?.substringBefore(';')?.trim()?.lowercase()
      } catch (_: Throwable) {
        null
      }
      if (!fromMap.isNullOrEmpty() && MIME_RE.matches(fromMap)) {
        return fromMap
      }
    }
    return DEFAULT_MIME
  }

  internal fun toFileUri(file: File): String =
    URI("file", "", file.canonicalPath, null).toASCIIString()

  internal fun resolveContainedStagedFile(stagingRoot: File, uriOrPath: String): File {
    val trimmed = uriOrPath.trim()
    if (trimmed.isEmpty()) throw SecurityException("empty staged file uri")
    val candidate = if (trimmed.startsWith("file:", ignoreCase = true)) {
      try {
        File(URI(trimmed))
      } catch (e: Throwable) {
        throw SecurityException("invalid staged file uri", e)
      }
    } else {
      File(trimmed)
    }
    val rootCanonical = stagingRoot.canonicalFile
    val targetCanonical = candidate.canonicalFile
    if (targetCanonical.parentFile != rootCanonical) {
      throw SecurityException("staged file path escapes staging directory")
    }
    return targetCanonical
  }

  internal fun readChunkBase64FromFile(file: File, offset: Long, length: Int): String {
    if (!file.exists() || !file.isFile) throw IOException("staged file not found")
    if (offset < 0L) throw IllegalArgumentException("offset must be >= 0")
    if (length <= 0 || length > MAX_READ_CHUNK_BYTES) {
      throw IllegalArgumentException("chunk length must be in 1..$MAX_READ_CHUNK_BYTES")
    }
    val fileLen = file.length()
    if (offset >= fileLen) return ""
    val toRead = minOf(length.toLong(), fileLen - offset).toInt()
    val buf = ByteArray(toRead)
    var totalRead = 0
    RandomAccessFile(file, "r").use { raf ->
      raf.seek(offset)
      while (totalRead < toRead) {
        val n = raf.read(buf, totalRead, toRead - totalRead)
        if (n < 0) break
        totalRead += n
      }
    }
    if (totalRead <= 0) return ""
    val slice = if (totalRead == buf.size) buf else buf.copyOf(totalRead)
    return DirectCrypto.bytesToBase64(slice)
  }

  internal fun pruneStagingDir(root: File, keepPaths: Set<String> = emptySet(), nowMs: Long = System.currentTimeMillis()) {
    val files = root.listFiles()?.filter { it.isFile } ?: return
    val cutoff = nowMs - MAX_STAGING_AGE_MS
    val keepFiles = keepPaths.mapNotNull {
      try {
        resolveContainedStagedFile(root, it).canonicalPath
      } catch (_: Throwable) {
        null
      }
    }.toSet()
    val remaining = mutableListOf<File>()
    for (f in files) {
      val cp = f.canonicalPath
      if (cp in keepFiles) {
        remaining.add(f)
      } else if (f.lastModified() < cutoff) {
        f.delete()
      } else {
        remaining.add(f)
      }
    }
    var total = remaining.sumOf { it.length() }
    if (total <= MAX_STAGING_CACHE_BYTES) return
    for (f in remaining.sortedBy { it.lastModified() }) {
      if (total <= MAX_STAGING_CACHE_BYTES) break
      if (f.canonicalPath in keepFiles) continue
      val len = f.length()
      if (f.delete()) total -= len
    }
  }
}
