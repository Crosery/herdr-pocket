import CommonCrypto
import CryptoKit
import Foundation
import Security

/**
 * Verified RFC 8439 ChaCha20-Poly1305 AEAD and native Base64 bridge for direct LAN/VPN links on iOS.
 *
 * Uses Apple CryptoKit `ChaChaPoly` with full Poly1305 tag verification.
 * Wire layout matches `@noble/ciphers` / `DirectCipher`: `ciphertext || 16-byte tag` (nonce is
 * carried out-of-band by the monotonic frame counter, NOT prepended as in `SealedBox.combined`).
 */
enum DirectCrypto {
  static let keyBytes = 32
  static let nonceBytes = 12
  static let tagBytes = 16
  static let maxRandomBytes = 65_536
  static let maxPbkdf2Iterations = 10_000_000
  static let maxPbkdf2DkLen = 1_024

  enum CryptoError: Error, LocalizedError {
    case invalidKeyLength
    case invalidNonceLength
    case invalidRandomByteLength
    case randomBytesFailed(OSStatus)
    case invalidPbkdf2Params
    case pbkdf2Failed(Int32)

    var errorDescription: String? {
      switch self {
      case .invalidKeyLength:
        return "ChaCha20-Poly1305 key must be \(DirectCrypto.keyBytes) bytes"
      case .invalidNonceLength:
        return "ChaCha20-Poly1305 nonce must be \(DirectCrypto.nonceBytes) bytes"
      case .invalidRandomByteLength:
        return "randomBytes length must be between 0 and \(DirectCrypto.maxRandomBytes)"
      case .randomBytesFailed(let status):
        return "SecRandomCopyBytes failed with OSStatus \(status)"
      case .invalidPbkdf2Params:
        return "invalid PBKDF2-HMAC-SHA256 iterations or derived key length"
      case .pbkdf2Failed(let status):
        return "CCKeyDerivationPBKDF failed with status \(status)"
      }
    }
  }

  /// Generates `length` cryptographically secure random bytes using Apple's OS CSPRNG (`SecRandomCopyBytes`).
  /// Fails closed by throwing on invalid length or any non-success `OSStatus`.
  static func randomBytes(_ length: Int) throws -> Data {
    guard length >= 0 && length <= maxRandomBytes else {
      throw CryptoError.invalidRandomByteLength
    }
    if length == 0 { return Data() }
    var bytes = Data(count: length)
    let status: OSStatus = bytes.withUnsafeMutableBytes { rawBuf in
      guard let base = rawBuf.baseAddress else { return errSecParam }
      return SecRandomCopyBytes(kSecRandomDefault, length, base)
    }
    guard status == errSecSuccess else {
      throw CryptoError.randomBytesFailed(status)
    }
    return bytes
  }

  /// Seals `plain` using RFC 8439 ChaCha20-Poly1305 (empty AAD) and returns `ciphertext || 16-byte tag`.
  static func seal(key: Data, nonce: Data, plain: Data) throws -> Data {
    guard key.count == keyBytes else { throw CryptoError.invalidKeyLength }
    guard nonce.count == nonceBytes else { throw CryptoError.invalidNonceLength }
    let symmetricKey = SymmetricKey(data: key)
    let chachaNonce = try ChaChaPoly.Nonce(data: nonce)
    let box = try ChaChaPoly.seal(plain, using: symmetricKey, nonce: chachaNonce)
    var out = Data(capacity: box.ciphertext.count + box.tag.count)
    out.append(box.ciphertext)
    out.append(box.tag)
    return out
  }

  /// Opens `sealed` (`ciphertext || 16-byte tag`) with strict Poly1305 tag verification.
  /// Returns `nil` on invalid key/nonce/length or ANY authentication tag failure (fails closed).
  static func open(key: Data, nonce: Data, sealed: Data) -> Data? {
    guard key.count == keyBytes, nonce.count == nonceBytes, sealed.count >= tagBytes else {
      return nil
    }
    do {
      let splitIndex = sealed.index(sealed.endIndex, offsetBy: -tagBytes)
      let ciphertext = sealed[..<splitIndex]
      let tag = sealed[splitIndex...]
      let chachaNonce = try ChaChaPoly.Nonce(data: nonce)
      let box = try ChaChaPoly.SealedBox(nonce: chachaNonce, ciphertext: ciphertext, tag: tag)
      return try ChaChaPoly.open(box, using: SymmetricKey(data: key))
    } catch {
      return nil
    }
  }

  /// Encodes raw bytes to single-line standard Base64 without line breaks.
  static func bytesToBase64(_ bytes: Data) -> String {
    if bytes.isEmpty { return "" }
    return bytes.base64EncodedString()
  }

  /// Derives an RFC 2898 PBKDF2-HMAC-SHA256 key via Apple CommonCrypto hardware SHA-256.
  static func pbkdf2Sha256(password: Data, salt: Data, iterations: Int, dkLen: Int) throws -> Data {
    guard iterations >= 1 && iterations <= maxPbkdf2Iterations && dkLen >= 1 && dkLen <= maxPbkdf2DkLen else {
      throw CryptoError.invalidPbkdf2Params
    }
    var derived = Data(count: dkLen)
    let emptyByte: UInt8 = 0
    let status: Int32 = derived.withUnsafeMutableBytes { dkRaw in
      guard let dkPtr = dkRaw.bindMemory(to: UInt8.self).baseAddress else { return Int32(kCCParamError) }
      return password.withUnsafeBytes { pwRaw in
        let pwPtr = pwRaw.bindMemory(to: Int8.self).baseAddress
        return salt.withUnsafeBytes { saltRaw in
          let saltPtr = saltRaw.bindMemory(to: UInt8.self).baseAddress
          return withUnsafePointer(to: emptyByte) { fallbackByte in
            let safePw = password.isEmpty
              ? UnsafeRawPointer(fallbackByte).assumingMemoryBound(to: Int8.self)
              : pwPtr!
            let safeSalt = salt.isEmpty ? fallbackByte : saltPtr!
            return CCKeyDerivationPBKDF(
              CCPBKDFAlgorithm(kCCPBKDF2),
              safePw,
              password.count,
              safeSalt,
              salt.count,
              CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA256),
              UInt32(iterations),
              dkPtr,
              dkLen
            )
          }
        }
      }
    }
    guard status == Int32(kCCSuccess) else {
      throw CryptoError.pbkdf2Failed(status)
    }
    return derived
  }
}
