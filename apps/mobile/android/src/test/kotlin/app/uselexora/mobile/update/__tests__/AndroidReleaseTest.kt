package app.uselexora.mobile.update

import app.uselexora.mobile.network.MobileFiles
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.IOException

class AndroidReleaseTest {
    @get:Rule val folder = TemporaryFolder()
    private val hash = MobileFiles.hash("package".toByteArray())
    private val manifest = """{"applicationId":"app.uselexora.mobile","versionName":"0.8.0","versionCode":15,"releaseTag":"v2.0.1","size":7,"sha256":"$hash"}"""
    private val release = requireNotNull(AndroidRelease.parse(manifest, 14))
    private val base = "https://github.com/useLexora/Lexora/releases"

    @Test fun onlyHigherAndroidCodesAreOfferedAndBothLinksUseTheSameRelease() {
        assertNull(AndroidRelease.parse(manifest, 15))
        assertNull(AndroidRelease.parse(manifest, 16))
        assertNull(AndroidRelease.parse(manifest.replace("0.8.0", "0.9.0-beta.1"), 14))
        assertEquals("$base/tag/v2.0.1", release.changelog)
        assertEquals("$base/download/v2.0.1/Lexora-Android-0.8.0.apk", release.apkUrl)
    }

    @Test fun malformedIdentityVersionSizeAndChecksumCannotSupplyAnInstaller() {
        for ((field, value) in listOf("applicationId" to "app.uselexora.mobile.dev", "releaseTag" to "v1.2.3/../bad",
            "versionName" to "1.02.3", "versionCode" to 3.5, "versionCode" to "99", "size" to -1, "size" to 1_000_000_001,
            "sha256" to "bad")) {
            assertThrows(IllegalArgumentException::class.java) { AndroidRelease.parse(JSONObject(manifest).put(field, value).toString(), 1) }
        }
    }

    private fun source(vararg responses: String): UpdateSource {
        val queue = responses.iterator()
        return UpdateSource(OkHttpClient.Builder().addInterceptor { chain ->
            val value = queue.next()
            val reply = Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).message("test")
            if (value.startsWith("http")) reply.code(302).header("Location", value).body("".toResponseBody()).build()
            else reply.code(200).body(value.toResponseBody()).build()
        })
    }

    @Test fun followsOnlyReleaseRedirectsAndBoundsMetadata() {
        val cdn = "https://release-assets.githubusercontent.com/asset?temporary=1"
        assertEquals(manifest, source("$base/download/v2.0.1/android-update.json", cdn, manifest).manifest())
        for (redirect in listOf("https://example.org/install", "https://github.com/other/project/releases/download/v2.0.1/android-update.json",
            "http://release-assets.githubusercontent.com/asset", "https://release-assets.githubusercontent.com:1234/asset")) {
            assertThrows(InvalidUpdate::class.java) { source(redirect).manifest() }
        }
        assertThrows(IllegalArgumentException::class.java) { source("a".repeat(4097)).manifest() }
    }

    @Test fun transferChecksTheCompleteFileAndRejectsAlteredOrCancelledDownloads() {
        val target = folder.newFile()
        var bytes = 0L
        source("package").download(release, target) { bytes = it }
        assertEquals(release.size, bytes)
        release.verify(target)
        target.writeText("Package")
        assertThrows(InvalidUpdate::class.java) { release.verify(target) }
        for (raw in listOf("pack", "package!")) assertThrows(InvalidUpdate::class.java) { source(raw).download(release, target) {} }
        val cancelled = source("package")
        cancelled.cancel()
        assertThrows(IOException::class.java) { cancelled.download(release, target) {} }
    }
}
