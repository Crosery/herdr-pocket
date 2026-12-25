package dev.crosery.pocket

import okhttp3.OkHttpClient
import okhttp3.Request
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.Base64

class FilePickTest {
  @Test
  fun sanitizeDisplayNameAndStagedFileNamePreserveExtensionsAndStripTraversal() {
    assertEquals("report.pdf", FilePick.sanitizeDisplayName("../../etc/report.pdf"))
    assertEquals("会议纪要 (终版) #1.pdf", FilePick.sanitizeDisplayName("folder/会议纪要 (终版) #1.pdf"))
    assertEquals("file", FilePick.sanitizeDisplayName("..."))
    assertEquals("file", FilePick.sanitizeDisplayName("\u0000\u0007"))

    val stagedPdf = FilePick.sanitizeStagedFileName("会议纪要 (终版) #1.pdf")
    assertTrue(stagedPdf.endsWith(".pdf"))
    assertFalse(stagedPdf.contains("/"))
    assertFalse(stagedPdf.contains(".."))

    val stagedTarGz = FilePick.sanitizeStagedFileName("release-1.0.tar.gz")
    assertEquals("release-1.0.tar.gz", stagedTarGz)
  }

  @Test
  fun normalizePickedMimeResolvesKnownExtensionsAndFallbacks() {
    assertEquals("application/pdf", FilePick.normalizePickedMime("application/pdf; charset=utf-8", "doc.bin"))
    assertEquals("application/pdf", FilePick.normalizePickedMime(null, "notes.pdf"))
    assertEquals("text/markdown", FilePick.normalizePickedMime("application/octet-stream", "README.md"))
    assertEquals("application/json", FilePick.normalizePickedMime("*/*", "manifest.json"))
    assertEquals("text/typescript", FilePick.normalizePickedMime("", "App.tsx"))
    assertEquals("application/zip", FilePick.normalizePickedMime("bad mime", "archive.zip"))
    assertEquals("application/octet-stream", FilePick.normalizePickedMime(null, "blob.unknownext999"))
  }

  @Test
  fun resolveContainedStagedFileRejectsPathTraversal() {
    val root = Files.createTempDirectory("file-pick-test-").toFile()
    val outside = File(root.parentFile, "outside-secret.txt").apply { writeText("secret") }
    val inside = File(root, "abc123_demo.txt").apply { writeText("hello") }
    try {
      val okByPath = FilePick.resolveContainedStagedFile(root, inside.absolutePath)
      assertEquals(inside.canonicalPath, okByPath.canonicalPath)

      val okByUri = FilePick.resolveContainedStagedFile(root, inside.toURI().toString())
      assertEquals(inside.canonicalPath, okByUri.canonicalPath)

      val rfcFileUri = FilePick.toFileUri(inside)
      assertTrue(rfcFileUri.startsWith("file:///"))
      val okByRfcUri = FilePick.resolveContainedStagedFile(root, rfcFileUri)
      assertEquals(inside.canonicalPath, okByRfcUri.canonicalPath)

      for (bad in listOf("", outside.absolutePath, "${root.absolutePath}/../outside-secret.txt", outside.toURI().toString(), FilePick.toFileUri(outside), "file://bad uri with spaces")) {
        try {
          FilePick.resolveContainedStagedFile(root, bad)
          fail("Expected SecurityException for path: $bad")
        } catch (_: SecurityException) {
          // expected
        }
      }
    } finally {
      inside.delete()
      outside.delete()
      root.deleteRecursively()
    }
  }

  @Test
  fun readChunkBase64HandlesMultiChunkLargePayloadAndEmptyFiles() {
    val root = Files.createTempDirectory("file-pick-chunk-").toFile()
    val payload = ByteArray(150_000) { idx -> ((idx * 31 + 7) and 0xff).toByte() }
    val binFile = File(root, "payload.bin").apply { writeBytes(payload) }
    val emptyFile = File(root, "empty.txt").apply { writeBytes(ByteArray(0)) }
    try {
      assertEquals("", FilePick.readChunkBase64FromFile(emptyFile, 0L, 4096))

      val chunkSize = 32_768
      val reassembled = mutableListOf<Byte>()
      var offset = 0L
      while (offset < payload.size) {
        val b64 = FilePick.readChunkBase64FromFile(binFile, offset, chunkSize)
        assertFalse(b64.contains("\n"))
        val decoded = Base64.getDecoder().decode(b64)
        for (b in decoded) reassembled.add(b)
        offset += decoded.size.toLong()
      }
      assertArrayEquals(payload, reassembled.toByteArray())
      assertEquals("", FilePick.readChunkBase64FromFile(binFile, payload.size.toLong(), chunkSize))
    } finally {
      root.deleteRecursively()
    }
  }

  @Test
  fun pruneStagingDirRemovesExpiredAndPreservesActiveKeepFiles() {
    val root = Files.createTempDirectory("file-pick-prune-").toFile()
    val now = 2_000_000_000_000L
    val oldExpired = File(root, "old.bin").apply {
      writeBytes(ByteArray(128))
      setLastModified(now - 48L * 3600L * 1000L)
    }
    val oldKept = File(root, "kept.bin").apply {
      writeBytes(ByteArray(128))
      setLastModified(now - 48L * 3600L * 1000L)
    }
    val fresh = File(root, "fresh.bin").apply {
      writeBytes(ByteArray(128))
      setLastModified(now - 1000L)
    }
    try {
      FilePick.pruneStagingDir(root, keepPaths = setOf(oldKept.toURI().toString()), nowMs = now)
      assertFalse(oldExpired.exists())
      assertTrue(oldKept.exists())
      assertTrue(fresh.exists())
    } finally {
      root.deleteRecursively()
    }
  }

  @Test
  fun cancelUploadBeforeRegisterPreventsRaceAndBoundsTombstones() {
    FilePick.resetUploadStateForTest()
    val client = OkHttpClient()
    try {
      // 1. Cancel arriving BEFORE uploadDirect registers its Call must reject registration immediately.
      val earlyId = "up-race-early"
      FilePick.cancelUpload(earlyId)
      val earlyCall = client.newCall(Request.Builder().url("http://127.0.0.1:9/early").build())
      assertFalse(FilePick.registerActiveUpload(earlyId, earlyCall))

      // 2. Subsequent reuse of the same id after tombstone consumption registers normally, then active cancel cancels Call.
      val activeCall = client.newCall(Request.Builder().url("http://127.0.0.1:9/active").build())
      assertTrue(FilePick.registerActiveUpload(earlyId, activeCall))
      assertFalse(activeCall.isCanceled())
      FilePick.cancelUpload(earlyId)
      assertTrue(activeCall.isCanceled())

      // 3. Tombstone set stays bounded (<= 256) under 400 rapid pre-register cancellations.
      for (i in 0 until 400) {
        FilePick.cancelUpload("up-flood-$i")
      }
      assertTrue(FilePick.cancelledTombstoneCountForTest() <= 256)
      // Most recent cancellation is still honored.
      val newestCall = client.newCall(Request.Builder().url("http://127.0.0.1:9/newest").build())
      assertFalse(FilePick.registerActiveUpload("up-flood-399", newestCall))
    } finally {
      FilePick.resetUploadStateForTest()
    }
  }
}
