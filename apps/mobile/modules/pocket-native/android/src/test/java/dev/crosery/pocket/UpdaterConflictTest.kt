package dev.crosery.pocket

import org.junit.Assert.assertEquals
import org.junit.Test

class UpdaterConflictTest {
  @Test
  fun classifiesMatchingCertAndUpgradeAsOk() {
    val cert = setOf("32a0f8670a1091433ded486c48ecdd6b8c1d44684e5c01a0ae3f03dd3ce0e075")
    assertEquals(
      "ok",
      Updater.classifyInstallConflict(
        installedPackage = "dev.crosery.herdrpocket",
        apkPackage = "dev.crosery.herdrpocket",
        installedVersionCode = 3026L,
        apkVersionCode = 302799L,
        installedCerts = cert,
        apkCerts = cert,
      ),
    )
  }

  @Test
  fun classifiesDifferentSigningCertAsSignatureMismatch() {
    assertEquals(
      "signature_mismatch",
      Updater.classifyInstallConflict(
        installedPackage = "dev.crosery.herdrpocket",
        apkPackage = "dev.crosery.herdrpocket",
        installedVersionCode = 3026L,
        apkVersionCode = 302799L,
        installedCerts = setOf("aaaa"),
        apkCerts = setOf("bbbb"),
      ),
    )
  }

  @Test
  fun classifiesLowerVersionCodeAsDowngrade() {
    val cert = setOf("32a0f867")
    assertEquals(
      "downgrade",
      Updater.classifyInstallConflict(
        installedPackage = "dev.crosery.herdrpocket",
        apkPackage = "dev.crosery.herdrpocket",
        installedVersionCode = 302799L,
        apkVersionCode = 3026L,
        installedCerts = cert,
        apkCerts = cert,
      ),
    )
  }

  @Test
  fun classifiesMissingOrForeignPackageAsInvalidApk() {
    assertEquals(
      "invalid_apk",
      Updater.classifyInstallConflict(
        installedPackage = "dev.crosery.herdrpocket",
        apkPackage = "com.example.other",
        installedVersionCode = 3026L,
        apkVersionCode = 302799L,
        installedCerts = setOf("a"),
        apkCerts = setOf("a"),
      ),
    )
    assertEquals(
      "invalid_apk",
      Updater.classifyInstallConflict(
        installedPackage = "dev.crosery.herdrpocket",
        apkPackage = null,
        installedVersionCode = 3026L,
        apkVersionCode = 302799L,
        installedCerts = setOf("a"),
        apkCerts = setOf("a"),
      ),
    )
  }
}
