package dev.crosery.pocket

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.charset.StandardCharsets

class DirectCryptoTest {
  @Test
  fun roundtripsEmptySmallAndLargePayloads() {
    assertTrue("JVM test runtime must support JCA ChaCha20-Poly1305", DirectCrypto.isSupported())
    val key = ByteArray(DirectCrypto.KEY_BYTES) { i -> ((i * 7 + 13) and 0xff).toByte() }
    val nonce = ByteArray(DirectCrypto.NONCE_BYTES) { i -> ((i + 1) and 0xff).toByte() }

    val payloads = listOf(
      ByteArray(0),
      "hello herdr-pocket direct link".toByteArray(StandardCharsets.UTF_8),
      ByteArray(64 * 1024) { i -> ((i * 31 + 17) and 0xff).toByte() },
    )

    for ((idx, plain) in payloads.withIndex()) {
      val n = nonce.copyOf()
      n[11] = idx.toByte()
      val sealed = DirectCrypto.seal(key, n, plain)
      assertEquals(plain.size + DirectCrypto.TAG_BYTES, sealed.size)
      val opened = DirectCrypto.open(key, n, sealed)
      assertNotNull("valid ciphertext must open", opened)
      assertArrayEquals(plain, opened)
    }
  }

  @Test
  fun rejectsTamperedCiphertextTamperedTagWrongKeyWrongNonceAndShortInput() {
    val key = ByteArray(DirectCrypto.KEY_BYTES) { i -> (i + 3).toByte() }
    val wrongKey = key.copyOf().also { it[0] = (it[0].toInt() xor 0x01).toByte() }
    val nonce = ByteArray(DirectCrypto.NONCE_BYTES) { i -> (i + 9).toByte() }
    val wrongNonce = nonce.copyOf().also { it[11] = (it[11].toInt() xor 0x01).toByte() }
    val plain = "PKF1-frame-payload-verification".toByteArray(StandardCharsets.UTF_8)

    val sealed = DirectCrypto.seal(key, nonce, plain)

    // Flip 1 bit in ciphertext body
    val badCiphertext = sealed.copyOf().also { it[0] = (it[0].toInt() xor 0x80).toByte() }
    assertNull("tampered ciphertext must fail closed", DirectCrypto.open(key, nonce, badCiphertext))

    // Flip 1 bit in trailing 16-byte Poly1305 tag
    val badTag = sealed.copyOf().also { it[it.lastIndex] = (it[it.lastIndex].toInt() xor 0x01).toByte() }
    assertNull("tampered auth tag must fail closed", DirectCrypto.open(key, nonce, badTag))

    // Wrong key / wrong nonce / truncated input
    assertNull("wrong key must fail closed", DirectCrypto.open(wrongKey, nonce, sealed))
    assertNull("wrong nonce must fail closed", DirectCrypto.open(key, wrongNonce, sealed))
    assertNull("truncated <16B input must fail closed", DirectCrypto.open(key, nonce, ByteArray(15)))
    assertNull("invalid key length must fail closed", DirectCrypto.open(ByteArray(16), nonce, sealed))
    assertNull("invalid nonce length must fail closed", DirectCrypto.open(key, ByteArray(8), sealed))

    // Subsequent valid frame must still open cleanly after authentication failures,
    // and repeated same-thread open/seal with identical (key, nonce) must not trip SunJCE IV reuse guard.
    val recovered = DirectCrypto.open(key, nonce, sealed)
    assertArrayEquals(plain, recovered)
    val reopened = DirectCrypto.open(key, nonce, sealed)
    assertArrayEquals(plain, reopened)
    val resealed = DirectCrypto.seal(key, nonce, plain)
    assertArrayEquals(sealed, resealed)
    assertNull("tampered tag still fails closed after fresh cipher re-init", DirectCrypto.open(key, nonce, badTag))
  }

  @Test
  fun encodesBase64WithoutLineBreaks() {
    assertEquals("", DirectCrypto.bytesToBase64(ByteArray(0)))
    assertEquals("SGVsbG8=", DirectCrypto.bytesToBase64("Hello".toByteArray(StandardCharsets.UTF_8)))
    val big = ByteArray(4096) { i -> (i and 0xff).toByte() }
    val b64 = DirectCrypto.bytesToBase64(big)
    assertTrue("base64 output must contain no newlines", !b64.contains('\n') && !b64.contains('\r'))
    assertArrayEquals(big, java.util.Base64.getDecoder().decode(b64))
  }
}
