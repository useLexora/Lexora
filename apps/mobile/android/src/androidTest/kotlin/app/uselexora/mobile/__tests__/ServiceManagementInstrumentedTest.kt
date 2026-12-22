package app.uselexora.mobile

import android.accessibilityservice.AccessibilityService
import androidx.compose.runtime.*
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.dp
import androidx.test.platform.app.InstrumentationRegistry
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.ui.*
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import java.io.File

class ServiceManagementInstrumentedTest {
    @get:Rule val compose = createComposeRule()
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context get() = instrumentation.targetContext
    private val office = MobileDeviceItem("office", "办公室", "192.168.1.10:8443", selected = true, connected = true, relayEnabled = true)
    private val home = MobileDeviceItem("home", "家里", "192.168.1.25:8443")
    private val state = MobileUiState().apply { connected = true; devices = listOf(office, home) }
    private lateinit var originalSkin: String
    private lateinit var originalLanguage: String
    private val actions = mutableListOf<Pair<MobileAction, JSONObject?>>()
    private var closed = false

    @Before fun prepare() {
        compose.runOnUiThread {
            originalSkin = MobileAppearance.skinId
            originalLanguage = MobileAppearance.language
            MobileAppearance.selectLanguage(context, "zh")
            MobileAppearance.selectSkin(context, "paper")
        }
    }
    @After fun restore() {
        compose.runOnUiThread {
            MobileAppearance.selectLanguage(context, originalLanguage)
            MobileAppearance.selectSkin(context, originalSkin)
        }
    }

    private fun show(dark: () -> Boolean = { false }) {
        compose.setContent {
            LexoraTheme(dark()) {
                ServiceSwitcher(state, { action, payload ->
                    actions.add(action to payload)
                    when (action) {
                        MobileAction.RenameDevice -> state.devices = state.devices.map {
                            if (it.id == payload!!.getString("id")) it.copy(label = payload.getString("name")) else it
                        }
                        MobileAction.RemoveDevice -> state.devices = state.devices.filterNot { it.id == payload!!.getString("id") }
                        MobileAction.Disconnect -> {
                            state.connected = false
                            state.devices = state.devices.map { it.copy(connected = false) }
                        }
                        MobileAction.PairWithPin -> state.pairingPrompt = PairingPrompt.Manual(null, {}, { _, _, _ -> error("Unexpected exchange") }) { _, _ -> }
                        MobileAction.ClosePairing -> state.pairingPrompt = null
                        else -> Unit
                    }
                }) { closed = true }
            }
        }
    }
    private fun tag(value: String) = compose.onNodeWithTag(value)
    private fun tap(value: String) = tag(value).performScrollTo().assertIsDisplayed().performClick()
    private fun back() = tag("service-back").performClick()
    private fun systemBack(expected: String) {
        assertTrue(instrumentation.uiAutomation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK))
        compose.waitUntil(4_000) { compose.onAllNodesWithTag(expected).fetchSemanticsNodes().isNotEmpty() }
        assertFalse(closed)
    }
    private fun capture(name: String) {
        if (InstrumentationRegistry.getArguments().getString("captureScreenshots") != "true") return
        compose.waitUntil(5_000) {
            compose.onAllNodes(SemanticsMatcher.keyIsDefined(SkinImageReady), useUnmergedTree = true).fetchSemanticsNodes().all { it.config[SkinImageReady] }
        }
        compose.waitForIdle()
        val bitmap = tag("service-switcher").captureToImage().asAndroidBitmap()
        try {
            File(context.filesDir, "$name.png").outputStream().use { assertTrue(bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it)) }
        } finally { bitmap.recycle() }
    }

    @Test fun eachSkinKeepsManagementAndSwitchingSeparateInBothModes() {
        var dark by mutableStateOf(false)
        show { dark }
        for (skin in listOf("paper", "color-play", "mecha-armor")) for (night in listOf(false, true)) {
            val offline = skin == "mecha-armor" && night
            val relayed = skin == "color-play" && night
            compose.runOnIdle {
                dark = night
                MobileAppearance.selectSkin(context, skin)
                state.connected = !offline
                state.devices = listOf(office.copy(connected = !offline, usingRelay = relayed), home)
            }
            val prefix = "$skin-${if (night) "dark" else "light"}"
            val status = if (offline) R.string.service_disconnected else if (relayed) R.string.relay_active else R.string.relay_direct
            compose.onNodeWithText("当前设备").assertIsDisplayed()
            compose.onNodeWithText(mobileText(status)).assertIsDisplayed()
            tag("connect-service-home").assertHeightIsAtLeast(48.dp).assertTextContains("切换")
            tag("service-home").assertHasNoClickAction()
            tag("add-service").performScrollTo().assertIsDisplayed()
            tag("service-office").performScrollTo()
            capture("$prefix-connect")
            tag("manage-services").performClick()
            tag("service-details-office").assertTextContains(if (offline) "当前服务 · 已断开" else mobileText(status))
            tag("service-details-home").assertTextContains("已配对").assertTextContains("详情").assertHasClickAction()
            tag("connect-service-home").assertDoesNotExist()
            capture("$prefix-manage")
            val other = skin == "color-play"
            tap(if (other) "service-details-home" else "service-details-office")
            tag("rename-service").assertHasClickAction()
            tag("remove-service").assertTextContains(if (other) "从当前设备移除" else "移除配对")
            if (other) tag("disconnect-service").assertDoesNotExist()
            else tag(if (offline) "connect-service-office" else "disconnect-service").assertHasClickAction()
            capture("$prefix-details")
            back(); back()
            assertTrue(actions.isEmpty())
        }
        tap("connect-service-home")
        compose.runOnIdle {
            assertTrue(closed)
            assertEquals(MobileAction.SelectDevice, actions.single().first)
            assertEquals(home.id, actions.single().second!!.getString("id"))
        }
    }

    @Test fun renameAndRemoveAnInactiveServiceWithoutTouchingTheActiveConnection() {
        show()
        tag("manage-services").performClick(); tap("service-details-home"); tap("rename-service")
        tag("service-name-input").performTextClearance()
        tag("service-save").assertIsNotEnabled()
        tag("service-name-input").performTextInput("书房")
        tap("service-save")
        compose.onNodeWithText("书房").assertIsDisplayed()
        tap("remove-service")
        tag("remove-revoke").assertDoesNotExist()
        compose.onNodeWithText(mobileText(R.string.service_other_revoke_hint, "书房")).performScrollTo().assertIsDisplayed()
        capture("service-remove-other")
        tap("confirm-remove")
        compose.onNodeWithText(mobileText(R.string.service_removed, "书房")).performScrollTo().assertIsDisplayed()
        compose.runOnIdle {
            assertEquals(listOf(MobileAction.RenameDevice, MobileAction.RemoveDevice), actions.map { it.first })
            assertFalse(actions.last().second!!.getBoolean("revoke"))
            assertFalse(actions.last().second!!.getBoolean("selected"))
            assertEquals(office, state.devices.single())
            assertFalse(closed)
        }
    }

    @Test fun singleServiceGoesStraightToDetailsAndDisconnectDoesNotRemovePairing() {
        state.devices = listOf(office)
        show()
        tag("manage-services").performClick(); tap("disconnect-service")
        tag("connect-service-office").assertTextContains("重新连接")
        tag("remove-service").assertIsDisplayed()
        systemBack("manage-services")
        tap("connect-service-office")
        compose.runOnIdle {
            assertEquals(listOf(MobileAction.Disconnect, MobileAction.SelectDevice), actions.map { it.first })
            assertEquals(office.id, state.devices.single().id)
            assertTrue(state.devices.single().selected)
        }
    }

    @Test fun currentRemovalRequiresFreshExplicitChoiceAndSystemBackOnlyPopsOnePage() {
        show()
        tag("manage-services").performClick(); tap("service-details-office"); tap("remove-service")
        tag("confirm-remove").assertIsNotEnabled()
        capture("service-remove-current")
        tap("remove-local")
        tag("confirm-remove").assertIsEnabled().assertTextContains("仅从当前设备移除")
        tap("cancel-remove"); tap("remove-service")
        tag("confirm-remove").assertIsNotEnabled()
        systemBack("rename-service"); systemBack("service-details-office"); systemBack("manage-services")
        assertTrue(actions.isEmpty())
        tag("manage-services").performClick(); tap("service-details-office"); tap("remove-service"); tap("remove-revoke")
        tag("confirm-remove").assertIsEnabled().assertTextContains("移除并撤销授权")
        capture("service-remove-revoke")
        tap("confirm-remove")
        compose.runOnIdle {
            assertTrue(closed)
            assertEquals(MobileAction.RemoveDevice, actions.single().first)
            val payload = actions.single().second!!
            assertTrue(payload.getBoolean("selected")); assertTrue(payload.getBoolean("revoke"))
            assertEquals(office.id, payload.getString("id"))
        }
    }

    @Test fun pinReturnsToAddAndSwipeFromDetailsClosesThePanel() {
        show()
        tap("add-service"); tap("pair-with-pin"); tap("pin-use-direct")
        systemBack("pin-use-relay"); systemBack("scan-service"); back()
        tag("manage-services").performClick(); tap("service-details-home")
        tag("service-switcher").performTouchInput { swipeDown(startY = top + 2f, endY = bottom, durationMillis = 140) }
        compose.waitUntil(4_000) { closed }
        assertEquals(listOf(MobileAction.PairWithPin, MobileAction.ClosePairing), actions.map { it.first })
    }
}
