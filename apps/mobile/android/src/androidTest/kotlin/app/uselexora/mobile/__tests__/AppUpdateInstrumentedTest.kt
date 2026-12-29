package app.uselexora.mobile

import android.content.ComponentName
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.graphics.Bitmap
import android.widget.EditText
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.test.platform.app.InstrumentationRegistry
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.network.MobileFiles
import app.uselexora.mobile.ui.*
import app.uselexora.mobile.update.*
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import java.io.File
import java.util.UUID
import java.util.concurrent.TimeUnit

class AppUpdateInstrumentedTest {
    @get:Rule val compose = createComposeRule()
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val id = UUID.randomUUID().toString()
    private val fixture = object : ContextWrapper(context) {
        override fun getPackageName() = AndroidRelease.APPLICATION_ID
        override fun getSharedPreferences(name: String, mode: Int) = context.getSharedPreferences("$id-$name", mode)
        override fun getCacheDir() = File(context.cacheDir, id)
        override fun startForegroundService(service: Intent) = ComponentName(context, AppUpdateService::class.java)
    }
    private val originalSkin = MobileAppearance.skinId
    private val originalTheme = MobileAppearance.theme
    private val originalLanguage = MobileAppearance.language
    private val nextCode = BuildConfig.VERSION_CODE + 1
    private val manifest = """{"applicationId":"app.uselexora.mobile","versionName":"0.6.0","versionCode":$nextCode,"releaseTag":"v2.3.4","size":32000000,"sha256":"${"a".repeat(64)}"}"""

    @Before fun setup() {
        compose.runOnUiThread {
            MobileAppearance.selectSkin(context, MobileSkinCatalog.DEFAULT_ID)
            val narrow = context.resources.configuration.screenWidthDp <= 320
            MobileAppearance.selectTheme(context, if (narrow) "dark" else "light")
            MobileAppearance.selectLanguage(context, "zh")
        }
    }

    @After fun restore() {
        compose.runOnUiThread {
            MobileAppearance.selectSkin(context, originalSkin)
            MobileAppearance.selectTheme(context, originalTheme)
            MobileAppearance.selectLanguage(context, originalLanguage)
        }
        context.deleteSharedPreferences("$id-app-updates")
        context.deleteSharedPreferences("$id-service-upgrades")
        fixture.cacheDir.deleteRecursively()
        context.getSharedPreferences("service-upgrades", Context.MODE_PRIVATE).edit().remove("workbench:$id").apply()
    }

    private fun capture(name: String) {
        if (InstrumentationRegistry.getArguments().getString("captureScreenshots") != "true") return
        compose.waitForIdle()
        instrumentation.uiAutomation.waitForIdle(400, 5000)
        val bitmap = instrumentation.uiAutomation.takeScreenshot()
        try { File(context.filesDir, name).outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) } }
        finally { bitmap.recycle() }
    }

    @Test fun automaticCheckAndPerVersionDecisionsPersistButNeverHideAnotherVersion() {
        val now = TimeUnit.DAYS.toMillis(10)
        UpdatePreferences(fixture).apply {
            assertTrue(due(now))
            checked(now)
            defer(10, false, now)
        }
        UpdatePreferences(fixture).apply {
            assertFalse(due(now + 1))
            assertTrue(due(now + TimeUnit.DAYS.toMillis(1)))
            assertFalse(shouldPrompt(10, now + TimeUnit.DAYS.toMillis(2)))
            assertTrue(shouldPrompt(10, now + TimeUnit.DAYS.toMillis(3)))
            assertTrue(shouldPrompt(11, now))
            defer(10, true, now)
            assertFalse(shouldPrompt(10, now + TimeUnit.DAYS.toMillis(30)))
            enable(false)
        }
        assertFalse(UpdatePreferences(fixture).due(now + TimeUnit.DAYS.toMillis(2)))
    }

    @Test fun backgroundCheckIsQuietOnFailureAndManualCheckWorksWithAutomaticChecksOff() {
        val responses = java.util.concurrent.LinkedBlockingQueue<String>().apply {
            add("unavailable")
            add(manifest)
        }
        val updates = AppUpdates(fixture, UpdateSource(OkHttpClient.Builder().addInterceptor { chain ->
            val text = responses.remove()
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(if (text == manifest) 200 else 503)
                .message("test").body(text.toResponseBody()).build()
        }))
        compose.setContent { LexoraTheme { androidx.compose.foundation.layout.Column { UpdateSettings(updates) } } }
        compose.runOnIdle { updates.foreground() }
        compose.waitUntil(5000) { updates.status != UpdateStatus.Checking }
        compose.runOnIdle {
            assertFalse(updates.visible || updates.pending)
            updates.foreground()
            assertEquals(UpdateStatus.Idle, updates.status)
        }
        compose.onNodeWithTag("automatic-updates").performClick()
        compose.onNodeWithTag("check-update").performClick()
        compose.waitUntil(5000) { updates.visible }
        compose.runOnIdle {
            assertFalse(UpdatePreferences(fixture).automatic)
            assertEquals(nextCode, updates.release?.versionCode)
            updates.dismiss(skip = true)
        }
    }

    @Test fun openingDownloadNotificationAfterRestartRechecksCachedApkBeforeInstallation() {
        val release = requireNotNull(AndroidRelease.parse(manifest, BuildConfig.VERSION_CODE))
        val cached = UpdatePackages(fixture).file(release)
        cached.parentFile!!.mkdirs()
        cached.writeText("incomplete")
        UpdatePreferences(fixture).save(manifest)
        val updates = AppUpdates(fixture, UpdateSource(OkHttpClient.Builder().addInterceptor { throw java.io.IOException() }))
        compose.setContent { LexoraTheme { if (updates.visible) AppUpdateDialog(updates) } }
        compose.runOnIdle {
            updates.openTransfer()
            updates.foreground()
            assertTrue(updates.visible)
            assertEquals(UpdateStatus.Ready, updates.status)
            assertTrue(updates.preferences.due(System.currentTimeMillis()))
        }
        compose.onNodeWithTag("update-confirm").performClick()
        compose.waitUntil(5000) { updates.status == UpdateStatus.Invalid }
        compose.onNodeWithText(mobileText(R.string.update_invalid)).assertIsDisplayed()
        assertFalse(cached.exists())
    }

    @Test fun verifiesAndroidPackageIdentityEvenWhenBytesMatchTheManifest() {
        val packages = UpdatePackages(context)
        val installed = File(context.applicationInfo.sourceDir)
        val digest = java.security.MessageDigest.getInstance("SHA-256")
        installed.inputStream().use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buffer)
                if (n < 0) break
                digest.update(buffer, 0, n)
            }
        }
        val same = AndroidRelease(BuildConfig.VERSION_NAME, BuildConfig.VERSION_CODE, "v2.3.4", installed.length(), MobileFiles.hex(digest.digest()))
        same.verify(installed)
        for (release in listOf(same, same.copy(versionCode = nextCode))) {
            assertThrows(InvalidUpdate::class.java) { packages.verify(release, installed) }
        }
        val cached = packages.file(same)
        assertFalse(cached.exists())
        try {
            cached.parentFile!!.mkdirs()
            cached.writeText("incomplete")
            val uri = packages.uri(same)
            val install = ApkInstall.intent(uri, same.fileName)
            assertEquals("content", install.data?.scheme)
            assertEquals(ApkInstall.MIME, install.type)
            assertEquals(Intent.FLAG_GRANT_READ_URI_PERMISSION, install.flags)
            assertThrows(InvalidUpdate::class.java) { packages.verify(same, cached) }
        } finally { cached.delete() }
    }

    @Test fun manualCheckOpensExactChangelogAndDownloadCanBeCancelledOrRetried() {
        val source = UpdateSource(OkHttpClient.Builder().addInterceptor { chain ->
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(200).message("OK").body(manifest.toResponseBody()).build()
        })
        val updates = AppUpdates(fixture, source)
        val state = MobileUiState().apply {
            connected = true
            deviceLabel = mobileText(R.string.mobile_my_lexora_service)
            devices = listOf(MobileDeviceItem(id, deviceLabel, null, selected = true, connected = true))
            overview = WorkbenchCounts(3, 1, 1, 3, 2)
        }
        var opened = ""
        val links = object : UriHandler { override fun openUri(uri: String) { opened = uri } }
        compose.setContent {
            LexoraTheme {
                Box(Modifier.safeDrawingPadding()) { PaperWorkbench(state, { _, _ -> }, {}, {}) }
                CompositionLocalProvider(LocalUriHandler provides links) { if (updates.visible) AppUpdateDialog(updates) }
            }
        }
        compose.runOnIdle {
            updates.preferences.defer(nextCode, true, System.currentTimeMillis())
            updates.check(fromSettings = true)
        }
        compose.waitUntil(5000) { updates.visible }
        compose.onNodeWithTag("update-confirm").assertIsDisplayed()
        capture("android-update.png")
        compose.onNodeWithTag("update-changelog").performClick()
        assertEquals("https://github.com/useLexora/Lexora/releases/tag/v2.3.4", opened)
        compose.onNodeWithTag("update-confirm").performClick()
        compose.runOnIdle { updates.progress(19_200_000) }
        compose.onNodeWithText("60%").assertIsDisplayed()
        capture("android-update-progress.png")
        compose.onNodeWithTag("update-dismiss").performClick()
        compose.runOnIdle {
            assertFalse(updates.visible)
            assertNull(updates.transfer)
            updates.open()
        }
        compose.onNodeWithTag("update-confirm").performClick()
        compose.runOnIdle { updates.finish(UpdateStatus.Invalid) }
        compose.onNodeWithText(mobileText(R.string.update_invalid)).assertIsDisplayed()
        compose.onNodeWithTag("update-confirm").performClick()
        compose.onNodeWithTag("update-confirm").performClick()
        compose.runOnIdle {
            assertFalse(updates.visible)
            assertNotNull(updates.transfer)
            updates.cancel()
        }
    }

    @Test fun missingCapabilityAfterPairingShowsOneServiceSpecificPromptInsteadOfSuccess() {
        val state = MobileUiState().apply {
            connected = true
            deviceLabel = mobileText(R.string.mobile_my_lexora_service)
            devices = listOf(MobileDeviceItem(id, deviceLabel, null, selected = true, connected = true))
            overview = WorkbenchCounts(3, 1, 1, 3, 2)
            pairingPhase = "ready"
            serviceUpgrade = serviceUpgrade(context, id) { false }
        }
        compose.setContent {
            LexoraTheme {
                val composer = androidx.compose.runtime.remember { EditText(context) }
                MobileShell(state, composer, { action, _ -> if (action == MobileAction.ClosePairing) state.pairingPhase = null }) {}
            }
        }
        compose.onNodeWithTag("pairing-status").assertDoesNotExist()
        compose.onNodeWithText(mobileText(R.string.update_service_workbench)).assertIsDisplayed()
        capture("android-service-update.png")
        compose.onNodeWithTag("service-update-help").performClick()
        compose.onNodeWithText(mobileText(R.string.update_service_steps)).assertIsDisplayed()
        compose.onNodeWithTag("service-update-help").performClick()
        compose.runOnIdle {
            assertNull(state.pairingPhase)
            assertNull(serviceUpgrade(context, id) { false })
            assertNotNull(serviceUpgrade(context, "other-$id") { false })
            assertNull(serviceUpgrade(context, id) { true })
            assertEquals(R.string.update_service_defaults, serviceUpgrade(context, id) { it != "chat.getNewTaskDefaults" }?.message)
            state.pairingPhase = "incompatible"
        }
        compose.onNodeWithText(mobileText(R.string.update_incompatible)).assertIsDisplayed()
        compose.onNodeWithTag("service-update-continue").assertDoesNotExist()
    }
}
