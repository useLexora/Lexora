package app.uselexora.mobile.update

import app.uselexora.mobile.network.DownloadBytes
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.concurrent.TimeUnit

private const val RELEASES = "https://github.com/useLexora/Lexora/releases"
private const val MANIFEST = "android-update.json"
private const val VERSION = "(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)"
private val stableTag = Regex("v$VERSION")
private val androidVersion = Regex("$VERSION(?:-beta\\.[1-9][0-9]*)?")
private val digestPattern = Regex("[a-f0-9]{64}")

internal data class AndroidRelease(val versionName: String, val versionCode: Int, val releaseTag: String, val size: Long, val sha256: String) {
    val changelog get() = "$RELEASES/tag/$releaseTag"
    val apkUrl get() = "$RELEASES/download/$releaseTag/Lexora-Android-$versionName.apk"
    val fileName get() = "Lexora-Android-$versionCode.apk"

    companion object {
        const val APPLICATION_ID = "app.uselexora.mobile"

        fun parse(text: String, installedCode: Int): AndroidRelease? {
            val json = JSONObject(text)
            require(json.get("applicationId") == APPLICATION_ID)
            val name = json.getString("versionName")
            val tag = json.getString("releaseTag")
            val code = json.get("versionCode")
            val size = json.get("size")
            val digest = json.getString("sha256")
            require(code is Int && code in 1..2_100_000_000 && size is Int && size in 1..1_000_000_000)
            require(tag.length <= 80 && stableTag.matches(tag) && digestPattern.matches(digest))
            require(name.length <= 80 && androidVersion.matches(name))
            if (code <= installedCode || "-beta." in name) return null
            return AndroidRelease(name, code, tag, size.toLong(), digest)
        }
    }
}

internal class InvalidUpdate : IOException()

internal class UpdateSource(builder: OkHttpClient.Builder = OkHttpClient.Builder()) {
    private val client = lazy {
        builder.followRedirects(false).followSslRedirects(false)
            .readTimeout(30, TimeUnit.SECONDS).callTimeout(10, TimeUnit.MINUTES).build()
    }
    @Volatile private var cancelled = false

    fun cancel() {
        cancelled = true
        if (client.isInitialized()) client.value.dispatcher.cancelAll()
    }

    fun manifest(): String = get("$RELEASES/latest/download/$MANIFEST").use { response ->
        val source = requireNotNull(response.body).source()
        require(!source.request(4097))
        source.readUtf8()
    }

    private fun get(endpoint: String): Response {
        var request = Request.Builder().url(endpoint).header("Accept-Encoding", "identity").build()
        repeat(4) {
            if (cancelled) throw IOException()
            val call = client.value.newCall(request)
            if (endpoint.endsWith("/$MANIFEST")) call.timeout().timeout(15, TimeUnit.SECONDS)
            val response = call.execute()
            if (response.code == 200) return response
            response.use {
                if (!it.isRedirect) throw IOException("HTTP ${it.code}")
                val next = it.header("Location")?.let(request.url::resolve) ?: throw IOException()
                if (!allowedRedirect(next, endpoint)) throw InvalidUpdate()
                request = request.newBuilder().url(next).build()
            }
        }
        throw IOException()
    }

    private fun allowedRedirect(url: HttpUrl, endpoint: String): Boolean {
        if (!url.isHttps || url.port != 443 || url.username.isNotEmpty() || url.password.isNotEmpty()) return false
        if (url.host == "release-assets.githubusercontent.com" || url.host == "objects.githubusercontent.com") return true
        val tag = url.pathSegments.getOrNull(4) ?: return false
        return endpoint.endsWith("/$MANIFEST") && stableTag.matches(tag) && url.toString() == "$RELEASES/download/$tag/$MANIFEST"
    }

    fun download(release: AndroidRelease, target: File, progress: (Long) -> Unit) {
        get(release.apkUrl).use { response ->
            val body = requireNotNull(response.body)
            if (body.contentLength() != -1L && body.contentLength() != release.size) throw InvalidUpdate()
            val input = body.byteStream()
            val buffer = ByteArray(64 * 1024)
            target.outputStream().use { out ->
                var bytes = 0L
                while (bytes < release.size) {
                    if (cancelled) throw IOException()
                    val n = input.read(buffer)
                    if (n <= 0 || bytes + n > release.size) throw InvalidUpdate()
                    out.write(buffer, 0, n)
                    bytes += n
                    progress(bytes)
                }
                if (input.read() != -1) throw InvalidUpdate()
            }
        }
    }
}

internal fun AndroidRelease.verify(file: File) {
    if (!file.isFile || file.length() != size || !file.inputStream().use { DownloadBytes.verify(it, size, sha256) {} }) throw InvalidUpdate()
}
