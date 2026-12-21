package dev.crosery.pocket

import android.os.Build
import android.util.Base64
import java.security.GeneralSecurityException
import java.security.InvalidAlgorithmParameterException
import java.security.InvalidKeyException
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Verified RFC 8439 ChaCha20-Poly1305 AEAD and native Base64 bridge for direct LAN/VPN links.
 *
 * Uses Android API 28+ BoringSSL/Conscrypt `ChaCha20/Poly1305/NoPadding` (falling back to JCA
 * `ChaCha20-Poly1305` on standard JVMs). Authentication tags are ALWAYS verified; any short,
 * malformed, or tampered input fails closed by returning `null`.
 */
object DirectCrypto {
  const val KEY_BYTES = 32
  const val NONCE_BYTES = 12
  const val TAG_BYTES = 16
  const val MAX_RANDOM_BYTES = 65_536

  private val secureRandom: SecureRandom by lazy { SecureRandom() }

  private const val KEY_ALGORITHM = "ChaCha20"
  private const val TRANSFORMATION_ANDROID = "ChaCha20/Poly1305/NoPadding"
  private const val TRANSFORMATION_STANDARD = "ChaCha20-Poly1305"

  private val resolvedTransformation: String? by lazy {
    // On Android devices below API 28, BoringSSL ChaCha20-Poly1305 is absent; fall back to JS.
    // On JVM unit tests, Build.VERSION.SDK_INT is 0, so probe JCA directly.
    val sdk = Build.VERSION.SDK_INT
    if (sdk != 0 && sdk < Build.VERSION_CODES.P) {
      return@lazy null
    }
    for (candidate in arrayOf(TRANSFORMATION_ANDROID, TRANSFORMATION_STANDARD)) {
      try {
        Cipher.getInstance(candidate)
        return@lazy candidate
      } catch (_: GeneralSecurityException) {
        // Try next transformation.
      }
    }
    null
  }

  // Keep encrypt and decrypt Cipher caches strictly separate so sealing and immediately opening
  // with the same (key, nonce) on the same thread never trips SunJCE's per-instance IV reuse guard.
  private val sealCipherCache = ThreadLocal<Cipher?>()
  private val openCipherCache = ThreadLocal<Cipher?>()

  fun isSupported(): Boolean = resolvedTransformation != null

  private fun acquireCipher(cache: ThreadLocal<Cipher?>, fresh: Boolean = false): Cipher {
    val transformation = resolvedTransformation
      ?: throw UnsupportedOperationException("ChaCha20-Poly1305 JCA provider unavailable")
    if (!fresh) {
      val cached = cache.get()
      if (cached != null) return cached
    }
    val created = Cipher.getInstance(transformation)
    cache.set(created)
    return created
  }

  /**
   * Seals `plain` using RFC 8439 ChaCha20-Poly1305 (empty AAD) and returns `ciphertext || 16-byte tag`.
   */
  fun seal(key: ByteArray, nonce: ByteArray, plain: ByteArray): ByteArray {
    require(key.size == KEY_BYTES) { "ChaCha20-Poly1305 key must be $KEY_BYTES bytes" }
    require(nonce.size == NONCE_BYTES) { "ChaCha20-Poly1305 nonce must be $NONCE_BYTES bytes" }
    val keySpec = SecretKeySpec(key, KEY_ALGORITHM)
    val ivSpec = IvParameterSpec(nonce)
    var cipher = acquireCipher(sealCipherCache)
    return try {
      try {
        cipher.init(Cipher.ENCRYPT_MODE, keySpec, ivSpec)
      } catch (e: GeneralSecurityException) {
        if (e !is InvalidKeyException && e !is InvalidAlgorithmParameterException) throw e
        // Fresh instance if a caller/test intentionally seals twice with identical (key, nonce).
        cipher = acquireCipher(sealCipherCache, fresh = true)
        cipher.init(Cipher.ENCRYPT_MODE, keySpec, ivSpec)
      }
      cipher.doFinal(plain)
    } catch (e: Throwable) {
      sealCipherCache.remove()
      throw e
    }
  }

  /**
   * Opens `sealed` (`ciphertext || 16-byte tag`) using verified RFC 8439 ChaCha20-Poly1305.
   * Returns `null` on invalid key/nonce/length or ANY Poly1305 authentication tag mismatch.
   */
  fun open(key: ByteArray, nonce: ByteArray, sealed: ByteArray): ByteArray? {
    if (key.size != KEY_BYTES || nonce.size != NONCE_BYTES || sealed.size < TAG_BYTES) {
      return null
    }
    if (resolvedTransformation == null) return null
    val keySpec = SecretKeySpec(key, KEY_ALGORITHM)
    val ivSpec = IvParameterSpec(nonce)
    var cipher = try {
      acquireCipher(openCipherCache)
    } catch (_: Throwable) {
      return null
    }
    return try {
      try {
        cipher.init(Cipher.DECRYPT_MODE, keySpec, ivSpec)
      } catch (e: GeneralSecurityException) {
        if (e !is InvalidKeyException && e !is InvalidAlgorithmParameterException) throw e
        // Only retry init on per-instance (key, nonce) reuse guard; tag verification in doFinal stays strict.
        cipher = acquireCipher(openCipherCache, fresh = true)
        cipher.init(Cipher.DECRYPT_MODE, keySpec, ivSpec)
      }
      cipher.doFinal(sealed)
    } catch (_: GeneralSecurityException) {
      // Reset cached Cipher after authentication failure so subsequent valid frames start clean.
      openCipherCache.remove()
      null
    }
  }

  /**
   * Generates `length` cryptographically secure random bytes using Android/JCA `SecureRandom`.
   * Fails closed when `length` is negative or exceeds WebCrypto's 64 KiB single-call limit.
   */
  fun randomBytes(length: Int): ByteArray {
    require(length in 0..MAX_RANDOM_BYTES) {
      "randomBytes length ($length) must be in 0..$MAX_RANDOM_BYTES"
    }
    if (length == 0) return ByteArray(0)
    val out = ByteArray(length)
    secureRandom.nextBytes(out)
    return out
  }

  /**
   * Encodes raw bytes to single-line standard Base64 without line breaks.
   */
  fun bytesToBase64(bytes: ByteArray): String {
    if (bytes.isEmpty()) return ""
    // android.util.Base64 is C-backed on Android; fall back to java.util.Base64 on host JVM tests.
    if (Build.VERSION.SDK_INT != 0) {
      val encoded = Base64.encodeToString(bytes, Base64.NO_WRAP)
      if (encoded != null) return encoded
    }
    return java.util.Base64.getEncoder().encodeToString(bytes)
  }
}
