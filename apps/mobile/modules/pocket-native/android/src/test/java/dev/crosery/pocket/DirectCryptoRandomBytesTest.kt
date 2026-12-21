package dev.crosery.pocket

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DirectCryptoRandomBytesTest {
  @Test
  fun generatesNonZeroCsprngBytesAndEnforcesBounds() {
    assertEquals(0, DirectCrypto.randomBytes(0).size)

    val sampleA = DirectCrypto.randomBytes(32)
    val sampleB = DirectCrypto.randomBytes(32)
    assertEquals(32, sampleA.size)
    assertEquals(32, sampleB.size)
    assertTrue("32 random bytes must not be all zeros", sampleA.any { it.toInt() != 0 })
    assertFalse("Two independent 32-byte CSPRNG outputs must differ", sampleA.contentEquals(sampleB))

    val maxChunk = DirectCrypto.randomBytes(DirectCrypto.MAX_RANDOM_BYTES)
    assertEquals(DirectCrypto.MAX_RANDOM_BYTES, maxChunk.size)

    var rejectedNegative = false
    try {
      DirectCrypto.randomBytes(-1)
    } catch (_: IllegalArgumentException) {
      rejectedNegative = true
    }
    assertTrue("Negative randomBytes length must fail closed", rejectedNegative)

    var rejectedOversized = false
    try {
      DirectCrypto.randomBytes(DirectCrypto.MAX_RANDOM_BYTES + 1)
    } catch (_: IllegalArgumentException) {
      rejectedOversized = true
    }
    assertTrue("Oversized randomBytes length must fail closed", rejectedOversized)
  }
}
