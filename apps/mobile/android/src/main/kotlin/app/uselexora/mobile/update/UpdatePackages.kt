package app.uselexora.mobile.update

import android.content.Context
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.pm.PackageInfoCompat
import androidx.core.content.FileProvider
import java.io.File

internal class UpdatePackages(private val context: Context) {
    private val directory = File(context.cacheDir, "app-updates")

    fun file(release: AndroidRelease) = File(directory, release.fileName)
    fun uri(release: AndroidRelease) = FileProvider.getUriForFile(context, "${context.packageName}.files", file(release))

    fun clean(keep: AndroidRelease?) {
        directory.listFiles()?.forEach {
            if (it.name != keep?.fileName && it.name.endsWith(".apk") &&
                (it.name.startsWith("download-") || it.name.startsWith("Lexora-Android-"))) it.delete()
        }
    }

    fun temporary(): File {
        directory.mkdirs()
        return File.createTempFile("download-", ".apk", directory)
    }

    @Suppress("DEPRECATION")
    fun verify(release: AndroidRelease, file: File) {
        release.verify(file)
        val packages = context.packageManager
        val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
        val candidate = packages.getPackageArchiveInfo(file.path, flags) ?: throw InvalidUpdate()
        val installed = packages.getPackageInfo(context.packageName, flags)
        fun PackageInfo.signers() = if (Build.VERSION.SDK_INT >= 28) signingInfo?.apkContentsSigners else signatures
        val trusted = installed.signers()?.toSet().orEmpty()
        if (candidate.packageName != context.packageName || candidate.versionName != release.versionName ||
            PackageInfoCompat.getLongVersionCode(candidate) != release.versionCode.toLong() ||
            release.versionCode <= PackageInfoCompat.getLongVersionCode(installed) ||
            trusted.isEmpty() || candidate.signers()?.toSet() != trusted) throw InvalidUpdate()
    }
}
