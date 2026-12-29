package dev.crosery.pocket

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test
import java.nio.charset.StandardCharsets

class DirectCryptoPbkdf2Test {
  private fun toHex(bytes: ByteArray): String =
    bytes.joinToString("") { "%02x".format(it.toInt() and 0xff) }

  @Test
  fun matchesRfc6070AndWebCryptoVectors() {
    val pw = "password".toByteArray(StandardCharsets.UTF_8)
    val salt = "salt".toByteArray(StandardCharsets.UTF_8)

    assertEquals(
      "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b",
      toHex(DirectCrypto.pbkdf2Sha256(pw, salt, 1, 32)),
    )
    assertEquals(
      "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43",
      toHex(DirectCrypto.pbkdf2Sha256(pw, salt, 2, 32)),
    )
    assertEquals(
      "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a",
      toHex(DirectCrypto.pbkdf2Sha256(pw, salt, 4096, 32)),
    )
    assertEquals(
      "0394a2ede332c9a13eb82e9b24631604c31df978b4e2f0fbd2c549944f9d79a5",
      toHex(DirectCrypto.pbkdf2Sha256(pw, salt, 100_000, 32)),
    )

    // Empty password & multi-block output (64 bytes) match RFC 2898 cleanly
    val multi = DirectCrypto.pbkdf2Sha256(ByteArray(0), "empty-pw-salt".toByteArray(StandardCharsets.UTF_8), 2, 64)
    assertEquals(64, multi.size)
    assertArrayEquals(multi.copyOf(32), DirectCrypto.pbkdf2Sha256(ByteArray(0), "empty-pw-salt".toByteArray(StandardCharsets.UTF_8), 2, 32))
  }
}
