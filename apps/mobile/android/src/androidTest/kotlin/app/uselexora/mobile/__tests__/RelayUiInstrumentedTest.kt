package app.uselexora.mobile

import android.view.WindowManager
import android.view.inspector.WindowInspector
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.network.RelaySession
import app.uselexora.mobile.network.ServiceRelayState
import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.session.MobileOperationFailure
import app.uselexora.mobile.storage.DeviceSelection
import app.uselexora.mobile.ui.*
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import java.io.File
import java.time.Instant

class RelayUiInstrumentedTest {
    @get:Rule val compose = createComposeRule()
    private val device = MobileDeviceItem("studio", "办公室", "https://studio.invalid", selected = true, connected = true)
    private fun session(login: String = "studio", blocked: String? = null, client: OkHttpClient = OkHttpClient()) =
        RelaySession(JSONObject().put("origin", BuildConfig.CLOUD_ORIGIN).put("login", login).put("token", "x".repeat(43))
            .put("expiresAt", Instant.now().plusSeconds(3600).toString()).put("blocked", blocked), client)
    private fun settings(current: RelaySession? = null, account: RelaySession? = current) =
        ServiceRelayState(device.id, current, account, current?.record(), DeviceSelection(device.id, 1), 1)

    private fun capture(tag: String, name: String) {
        if (InstrumentationRegistry.getArguments().getString("captureScreenshots") != "true") return
        val bitmap = compose.onNodeWithTag(tag).captureToImage().asAndroidBitmap()
        try {
            File(InstrumentationRegistry.getInstrumentation().targetContext.filesDir, name).outputStream().use {
                bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it)
            }
        } finally { bitmap.recycle() }
    }

    @Test fun currentServiceOpensItsOwnRelaySettingsAndSeparatesActualRouteFromPreference() {
        val state = MobileUiState().apply {
            connected = true
            devices = listOf(device.copy(relayEnabled = true), MobileDeviceItem("home", "家里", "https://home.invalid"))
        }
        var target: Pair<MobileAction, String>? = null
        compose.setContent {
            LexoraTheme { ServiceSwitcher(state, { action, payload -> target = action to payload!!.getString("id") }) {} }
        }
        compose.onNodeWithText(mobileText(R.string.relay_direct)).assertIsDisplayed()
        compose.onNodeWithTag("relay-settings").assertTextContains(mobileText(R.string.relay_enabled)).assertHeightIsAtLeast(48.dp)
        capture("service-switcher", "relay-switcher.png")
        compose.onNodeWithTag("relay-settings").performClick()
        compose.runOnIdle {
            assertEquals(MobileAction.ShowRelay to "studio", target)
            state.devices = listOf(device.copy(usingRelay = true, relayEnabled = true))
        }
        compose.onNodeWithText(mobileText(R.string.relay_active)).assertIsDisplayed()
        compose.runOnIdle {
            state.connected = false
            state.devices = listOf(device.copy(connected = false, usingRelay = true, relayEnabled = true))
            state.connectionFailure = MobileOperationFailure.from(ProtocolFailure("RELAY_LOGIN_REQUIRED"))
            target = null
        }
        compose.onNodeWithText(mobileText(R.string.relay_active)).assertDoesNotExist()
        compose.onNodeWithTag("connect-service-studio").assertDoesNotExist()
        compose.onNodeWithTag("relay-settings").assertTextContains(mobileText(R.string.relay_manage)).performClick()
        compose.runOnIdle { assertEquals(MobileAction.ShowRelay to "studio", target) }
    }

    @Test fun aRelayOnlyServiceWithoutRelayGoesToSetupInsteadOfRetryingAnImpossibleRoute() {
        val state = MobileUiState().apply { devices = listOf(device.copy(address = null, connected = false)) }
        val actions = mutableListOf<MobileAction>()
        compose.setContent { LexoraTheme { ServiceSwitcher(state, { action, _ -> actions.add(action) }) {} } }
        compose.onNodeWithTag("connect-service-studio").assertDoesNotExist()
        compose.onNodeWithTag("relay-settings").assertTextContains(mobileText(R.string.relay_enable_required)).performClick()
        compose.onNodeWithTag("manage-services").performClick()
        compose.onNodeWithTag("connect-service-studio").assertTextContains(mobileText(R.string.relay_manage)).performClick()
        compose.runOnIdle { assertEquals(listOf(MobileAction.ShowRelay, MobileAction.ShowRelay), actions) }
    }

    @Test @SdkSuppress(minSdkVersion = 29)
    fun pairingAndRelaySettingsAlwaysUseASecureWindow() {
        val state = MobileUiState().apply {
            devices = listOf(device)
            pairingPrompt = PairingPrompt.Manual(null, {}, { _, _, _ -> error("Unexpected exchange") }) { _, _ -> }
        }
        compose.setContent { LexoraTheme { ServiceSwitcher(state, { _, _ -> }) {} } }
        fun secure() {
            compose.waitUntil(5_000) {
                WindowInspector.getGlobalWindowViews().any { view ->
                    val params = view.layoutParams as? WindowManager.LayoutParams
                    view.hasWindowFocus() && params != null && params.flags and WindowManager.LayoutParams.FLAG_SECURE != 0
                }
            }
        }
        compose.onNodeWithTag("pin-use-direct").performClick()
        compose.onNodeWithTag("pin-endpoint").assertIsDisplayed()
        secure()
        compose.runOnIdle { state.pairingPrompt = null; state.relayDeviceId = device.id }
        compose.onNodeWithText(mobileText(R.string.relay_title)).assertIsDisplayed()
        secure()
    }

    @Test fun enablingUsesTheCurrentAccountAndDisablingTheOnlyRouteRequiresConfirmation() {
        var snapshot by mutableStateOf(settings())
        var service by mutableStateOf(device)
        val account = session()
        compose.setContent {
            LexoraTheme {
                Surface(Modifier.width(320.dp).testTag("controls"), shape = MaterialTheme.shapes.extraLarge) {
                    Column(Modifier.verticalScroll(rememberScrollState()).padding(24.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
                        Text(mobileText(R.string.relay_title), style = MaterialTheme.typography.titleLarge)
                        RelayControls(service, snapshot, null, false, enable = { snapshot = settings(account) },
                            reconnect = {}, retry = {}, disable = { snapshot = settings(account = account) })
                    }
                }
            }
        }
        compose.onNodeWithTag("relay-enable").assertTextContains(mobileText(R.string.relay_login_enable))
        capture("controls", "relay-setup.png")
        compose.runOnIdle { snapshot = settings(account = account) }
        compose.onNodeWithText(mobileText(R.string.relay_check_account, account.login)).assertIsDisplayed()
        compose.onNodeWithTag("relay-enable").assertTextContains(mobileText(R.string.relay_enable)).performClick()
        compose.onNodeWithText(mobileText(R.string.relay_direct)).assertIsDisplayed()
        compose.onNodeWithTag("relay-direct").assertDoesNotExist()
        compose.runOnIdle { service = device.copy(usingRelay = true) }
        compose.onNodeWithTag("relay-direct").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(mobileText(R.string.relay_try_direct_hint)).assertIsDisplayed()
        compose.onNodeWithTag("relay-disable").performClick()
        compose.onNodeWithText(mobileText(R.string.relay_disable_active)).assertIsDisplayed()
        compose.onNodeWithTag("relay-keep").performClick()
        compose.runOnIdle { service = service.copy(address = null) }
        compose.onNodeWithTag("relay-direct").assertDoesNotExist()
        compose.onNodeWithTag("relay-disable").performClick()
        compose.onNodeWithText(mobileText(R.string.relay_disable_only)).assertIsDisplayed()
        compose.onNodeWithTag("relay-keep").performClick()
        compose.onNodeWithTag("relay-disable").performClick()
        compose.onNodeWithTag("relay-confirm-disable").performClick()
        compose.runOnIdle { service = service.copy(connected = false, usingRelay = false) }
        compose.onNodeWithText(mobileText(R.string.relay_only)).assertIsDisplayed()
        compose.onNodeWithTag("relay-enable").assertTextContains(mobileText(R.string.relay_enable))
    }

    @Test fun expiredPausedAndDifferentAccountsHaveDistinctRecoveryActionsAtLargeText() {
        val expired = session(blocked = "RELAY_LOGIN_REQUIRED")
        var snapshot by mutableStateOf(settings(expired, null))
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1.5f)) {
                LexoraTheme(darkTheme = true) {
                    Surface(Modifier.width(280.dp).heightIn(max = 400.dp)) {
                        Column(Modifier.verticalScroll(rememberScrollState()).padding(24.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
                            RelayControls(device, snapshot, null, false, {}, {}, {}, {})
                        }
                    }
                }
            }
        }
        compose.onNodeWithTag("relay-enable").performScrollTo().assertTextContains(mobileText(R.string.cloud_sign_in_again)).assertIsDisplayed()
        compose.runOnIdle { snapshot = settings(expired, session("another")) }
        compose.onNodeWithText(mobileText(R.string.relay_account_mismatch)).performScrollTo().assertIsDisplayed()
        compose.onNodeWithTag("relay-enable").assertDoesNotExist()
        compose.onNodeWithTag("relay-disable").performScrollTo().assertIsDisplayed()
        compose.runOnIdle { snapshot = settings(session(blocked = "RELAY_FORBIDDEN")) }
        compose.onNodeWithTag("relay-enable").assertDoesNotExist()
        compose.onNodeWithTag("relay-retry").performScrollTo().assertIsDisplayed().assertIsEnabled()
        compose.runOnIdle { snapshot = settings(account = session(blocked = "RELAY_FORBIDDEN")) }
        compose.onNodeWithTag("relay-enable").performScrollTo().assertTextContains(mobileText(R.string.relay_retry_enable))
    }

    @Test fun pinAddressIsOnlyAskedForDirectPairingAndBackKeepsTheInput() {
        val prompt = PairingPrompt.Manual(null, {}, { _, _, _ -> error("Unexpected exchange") }) { _, _ -> }
        compose.setContent { LexoraTheme { PairingDialog(prompt) {} } }
        compose.onNodeWithTag("pin-endpoint").assertDoesNotExist()
        compose.onNodeWithTag("pin-use-relay").assertIsDisplayed().assertHeightIsAtLeast(48.dp)
        compose.onNodeWithTag("pin-use-direct").assertIsDisplayed().assertHeightIsAtLeast(48.dp).performClick()
        compose.onNodeWithTag("pin-endpoint").performTextInput("invalid")
        compose.onNodeWithTag("pin-probe").performClick()
        val invalid = mobileText(R.string.pin_invalid_address)
        compose.waitUntil(5_000) { compose.onAllNodesWithText(invalid).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("service-back").performClick()
        compose.onNodeWithTag("pin-use-relay").performClick()
        compose.onNodeWithTag("pin-endpoint").assertDoesNotExist()
        compose.waitUntil(5_000) { compose.onAllNodesWithTag("relay-submit").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText(mobileText(R.string.relay_desktop_pair)).assertIsDisplayed()
        compose.onNodeWithTag("service-back").performClick()
        compose.onNodeWithTag("pin-use-direct").performClick()
        compose.onNodeWithTag("pin-endpoint").assertTextContains("invalid")
    }

    @Test fun relayPinRequiresMatchingFingerprintBeforeEnteringEightDigits() {
        val item = JSONObject().put("serviceId", "synthetic-service").put("profileId", "synthetic-profile")
            .put("spkiPin", "sha256/" + "a".repeat(43) + "=").put("expiresAt", Instant.now().plusSeconds(600).toString())
        val account = session(client = OkHttpClient.Builder().addInterceptor { chain ->
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).message("OK").code(200)
                .body(JSONObject().put("items", JSONArray().put(item)).toString().toResponseBody()).build()
        }.build())
        val prompt = PairingPrompt.Manual(account, {}, { _, _, _ -> error("Unexpected exchange") }) { _, _ -> }
        compose.setContent { LexoraTheme { PairingDialog(prompt) {} } }
        compose.waitUntil(5_000) { compose.onAllNodesWithTag("pin-fingerprint").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("pin-fingerprint").assertTextEquals("a".repeat(12))
        compose.onNodeWithTag("pin-input").assertDoesNotExist()
        compose.onNodeWithTag("pin-submit").assertIsNotEnabled()
        compose.onNodeWithTag("pin-confirm").performClick()
        compose.onNodeWithTag("pin-input").performTextInput("1234567")
        compose.onNodeWithTag("pin-submit").assertIsNotEnabled()
        compose.onNodeWithTag("pin-input").performTextInput("8")
        compose.onNodeWithTag("pin-submit").assertIsEnabled()
        compose.onNodeWithTag("pin-confirm").performClick()
        compose.onNodeWithTag("pin-confirm").performClick()
        compose.onNodeWithTag("pin-submit").assertIsNotEnabled()
    }
}
