package app.uselexora.mobile

import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.protocol.ProtocolFailure
import app.uselexora.mobile.session.MobileOperationFailure
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import androidx.compose.material3.MaterialTheme
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.dp
import androidx.test.platform.app.InstrumentationRegistry
import app.uselexora.mobile.ui.*
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import java.io.File

class PaperWorkbenchInstrumentedTest {
    @get:Rule val compose = createComposeRule()
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private lateinit var originalSkin: String

    @Before fun usePaperSkin() {
        compose.runOnUiThread {
            originalSkin = MobileAppearance.skinId
            MobileAppearance.selectSkin(context, "paper")
        }
    }

    @After fun restoreSkin() {
        compose.runOnUiThread { MobileAppearance.selectSkin(context, originalSkin) }
    }

    private fun failure(code: String) = MobileOperationFailure.from(ProtocolFailure(code))

    private fun state() = MobileUiState().apply {
        connected = true; deviceLabel = "工作室服务"
        devices = listOf(MobileDeviceItem("fixture", "工作室服务", "fixture.invalid", selected = true, connected = true))
        overview = WorkbenchCounts(all = 3, approvals = 1, questions = 1, unread = 3, marked = 2)
    }

    @Test fun serviceStatusReplacesSpaceFilterAndPreservesServiceSwitching() {
        val state = state().apply { devicePlatform = "linux"; deviceLabel = "工作室的长名称服务" }
        var switches = 0
        var spaceSelections = 0
        compose.setContent {
            LexoraTheme(darkTheme = false) {
                Box(Modifier.width(320.dp).height(780.dp).background(MaterialTheme.colorScheme.background)) {
                    PaperWorkbench(state, { action, _ -> if (action == MobileAction.ChooseSpaceFilter) spaceSelections++ }, { switches++ }, {})
                }
            }
        }
        val service = compose.onNodeWithTag("service-selector").assertContentDescriptionEquals("${state.deviceLabel} · ${mobileText(R.string.label_connected)}").fetchSemanticsNode().boundsInRoot
        val space = compose.onNodeWithTag("space-filter").assertHeightIsAtLeast(48.dp).fetchSemanticsNode().boundsInRoot
        val settings = compose.onNodeWithTag("workbench-settings").assertWidthIsAtLeast(48.dp).fetchSemanticsNode().boundsInRoot
        assertEquals(service.center.y, space.center.y, 1f)
        assertTrue(settings.bottom <= service.top)
        assertTrue(service.right <= space.left)
        capture("service-status-connected.png")
        compose.onNodeWithTag("space-filter").assertIsDisplayed().performClick()
        compose.onNodeWithTag("connection-detail").assertDoesNotExist()
        compose.runOnIdle {
            assertEquals(1, spaceSelections)
            state.connected = false
            state.connectionPhase = app.uselexora.mobile.session.MobileConnectionPhase.Retrying
        }
        compose.onNodeWithTag("space-filter").assertDoesNotExist()
        compose.onNodeWithTag("service-state-label", useUnmergedTree = true).assertTextEquals(mobileText(R.string.service_connecting)).assertIsDisplayed()
        compose.onNodeWithTag("connection-detail").assertDoesNotExist()
        compose.onNodeWithTag("service-selector").assertHeightIsAtLeast(48.dp)
        capture("service-status-retrying.png")
        compose.onNodeWithTag("service-selector").performClick()
        compose.runOnIdle {
            assertEquals(1, switches)
            state.connectionPhase = app.uselexora.mobile.session.MobileConnectionPhase.Connecting
            state.overview = null
        }
        compose.onNodeWithTag("service-state-label", useUnmergedTree = true).assertTextEquals(mobileText(R.string.service_connecting))
        compose.runOnIdle { state.connected = true; state.overview = WorkbenchCounts(3, 1, 1, 3, 2); state.selectedSpaceId = "studio"; state.selectedSpaceLabel = "工作空间" }
        compose.onNodeWithTag("connection-detail").assertDoesNotExist()
        compose.onNodeWithText("工作空间").assertIsDisplayed()
        val approvals = compose.onNodeWithTag("home-approvals")
        val syncedTop = approvals.getUnclippedBoundsInRoot().top
        compose.runOnIdle { state.synchronization = "SYNCING" }
        assertEquals(syncedTop, approvals.getUnclippedBoundsInRoot().top)
    }

    @Test fun stoppedConnectionOpensServiceSwitcherAndOnlineFailureRefreshesTasks() {
        val state = state().apply {
            connected = false
            overviewError = mobileText(R.string.mobile_task_update_failed)
        }
        val actions = mutableListOf<MobileAction>()
        var switches = 0
        compose.setContent { LexoraTheme { PaperWorkbench(state, { action, _ -> actions.add(action) }, { switches++ }, {}) } }
        compose.onNodeWithTag("service-selector").performClick()
        compose.runOnIdle { assertEquals(1, switches) }
        compose.onNodeWithText(app.uselexora.mobile.i18n.mobileText(R.string.mobile_task_update_failed)).assertDoesNotExist()
        compose.runOnIdle { state.connected = true }
        compose.onNodeWithText(app.uselexora.mobile.i18n.mobileText(R.string.mobile_task_update_failed)).assertIsDisplayed()
        compose.onNodeWithText(app.uselexora.mobile.i18n.mobileText(R.string.label_retry)).performClick()
        compose.runOnIdle { assertEquals(listOf(MobileAction.Refresh), actions) }
    }

    @Test fun darkServiceStatusKeepsFailureDetailsOutOfTheHomeSelector() {
        val state = state().apply {
            connected = false; devicePlatform = "win32"
            deviceLabel = "工作室的长名称服务"
            connectionPhase = app.uselexora.mobile.session.MobileConnectionPhase.Unavailable
            connectionFailure = failure("NOT_AUTHORIZED")
        }
        compose.setContent {
            androidx.compose.runtime.CompositionLocalProvider(androidx.compose.ui.platform.LocalDensity provides androidx.compose.ui.unit.Density(androidx.compose.ui.platform.LocalDensity.current.density, 1.5f)) {
                LexoraTheme(darkTheme = true) {
                    Box(Modifier.width(320.dp).height(780.dp).background(MaterialTheme.colorScheme.background)) {
                        PaperWorkbench(state, { _, _ -> }, {}, {})
                    }
                }
            }
        }
        val bar = compose.onNodeWithTag("service-status-bar").fetchSemanticsNode().boundsInRoot
        compose.onNodeWithTag("service-selector").assertContentDescriptionEquals("${state.deviceLabel} · ${mobileText(R.string.service_offline)}")
        compose.onNodeWithTag("service-state-label", useUnmergedTree = true).assertTextEquals(mobileText(R.string.service_offline))
        capture("service-status-dark-large.png")
        compose.runOnIdle {
            state.connected = true; state.connectionFailure = null
            state.selectedSpaceId = "studio"; state.selectedSpaceLabel = "工作空间中的一个长名称"
        }
        val service = compose.onNodeWithTag("service-selector").assertHeightIsAtLeast(48.dp).fetchSemanticsNode().boundsInRoot
        val space = compose.onNodeWithTag("space-filter").assertHeightIsAtLeast(48.dp).fetchSemanticsNode().boundsInRoot
        val settings = compose.onNodeWithTag("workbench-settings").assertIsDisplayed().fetchSemanticsNode().boundsInRoot
        assertEquals(service.center.y, space.center.y, 1f)
        assertTrue(settings.bottom <= service.top)
        assertTrue(service.right <= space.left && space.right <= bar.right)
        capture("home-compact-dark-large.png")
        compose.onNodeWithTag("home-all-tasks").performScrollTo().assertIsDisplayed().assertHasClickAction()
    }

    @Test fun restrictedTaskOpensTheServiceSwitcherDirectly() {
        val state = MobileUiState()
        val actions = mutableListOf<Pair<MobileAction, String?>>()
        compose.setContent {
            val input = androidx.compose.runtime.remember { android.widget.EditText(context) }
            LexoraTheme { MobileShell(state, input, { action, payload -> actions.add(action to payload?.optString("id")) }) {} }
        }
        compose.onNodeWithTag("new-task").performClick()
        compose.onNodeWithTag("service-switcher").assertIsDisplayed()
        compose.onNodeWithTag("scan-service").performClick()
        compose.runOnIdle {
            assertEquals(listOf(MobileAction.ScanDevice to null), actions)
            state.devices = listOf(MobileDeviceItem("studio", "Studio", "studio.invalid"))
        }
        compose.onNodeWithTag("new-task").performClick()
        compose.onNodeWithTag("service-studio").assertIsDisplayed().performClick()
        compose.runOnIdle { assertEquals(listOf(MobileAction.ScanDevice to null, MobileAction.SelectDevice to "studio"), actions) }
    }

    @Test fun onlyManualReconnectConfirmsRecovery() {
        val state = state().apply {
            connected = false
            devices = devices.map { it.copy(connected = false) }
        }
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        compose.setContent {
            val input = androidx.compose.runtime.remember { android.widget.EditText(context) }
            LexoraTheme { MobileShell(state, input, { action, payload ->
                if (action == MobileAction.SelectDevice && payload?.optString("id") == "fixture") state.connected = true
            }) {} }
        }
        compose.runOnIdle { state.connected = true }
        compose.onNodeWithText(mobileText(R.string.service_restored)).assertDoesNotExist()
        compose.runOnIdle { state.connected = false }
        compose.onNodeWithTag("service-selector").performClick()
        compose.onNodeWithTag("connect-service-fixture").performClick()
        compose.onNodeWithText(mobileText(R.string.service_restored)).assertIsDisplayed()
    }

    @Test fun serviceSwitcherCentersItsEmptyMessageBelowTheHeader() {
        showServiceSwitcher(MobileUiState())
        compose.onNodeWithText(mobileText(R.string.label_no_saved_services)).assertDoesNotExist()
        compose.onNodeWithText(mobileText(R.string.service_scan_desktop_code)).assertIsDisplayed()
        compose.onNodeWithTag("manage-services").assertIsDisplayed().assertHasClickAction()
        val area = compose.onNodeWithTag("service-empty-area").fetchSemanticsNode().boundsInRoot
        val message = compose.onNodeWithTag("service-empty-message").fetchSemanticsNode().boundsInRoot
        assertEquals(area.center.x, message.center.x, 1f)
        assertEquals(area.center.y, message.center.y, 1f)
        compose.onNodeWithTag("scan-service").assert(hasAnyAncestor(hasTestTag("service-empty-area")))
            .assertTextContains(mobileText(R.string.label_scan_to_connect)).assertIsDisplayed().assertHasClickAction()
        captureSwitcher("service-switcher-empty.png")
    }

    @Test fun serviceSwitcherSeparatesSwitchingFromReconnectingAndKeepsCompactTouchTargets() {
        val state = MobileUiState().apply {
            devices = listOf(
                MobileDeviceItem("first", "工作室服务", "first.invalid", selected = true, platform = "linux"),
                MobileDeviceItem("second", "家庭服务", "second.invalid", platform = "win32"),
            )
        }
        val targets = mutableListOf<String>()
        showServiceSwitcher(state) { action, payload ->
            assertEquals(MobileAction.SelectDevice, action)
            targets.add(payload!!.getString("id"))
        }
        compose.onNodeWithTag("service-first").assertIsSelected().assertHasNoClickAction()
        captureSwitcher("service-switcher-offline.png")
        compose.onNodeWithTag("service-second").assertIsNotSelected().assertHasClickAction().assertTextContains(mobileText(R.string.service_switch)).performClick()
        val button = compose.onNodeWithTag("connect-service-first").assertIsEnabled().assertHeightIsAtLeast(48.dp).assertWidthIsAtLeast(48.dp)
        compose.onNodeWithTag("service-action-surface-first", useUnmergedTree = true).assertHeightIsEqualTo(32.dp)
        val row = compose.onNodeWithTag("service-first").fetchSemanticsNode().boundsInRoot
        val bounds = button.fetchSemanticsNode().boundsInRoot
        assertTrue(row.contains(bounds.topLeft) && bounds.right <= row.right && bounds.bottom <= row.bottom)
        button.performClick()
        compose.runOnIdle { assertEquals(listOf("second", "first"), targets) }
        compose.runOnIdle { state.devices = state.devices.map { it.copy(selected = false) } }
        for (id in listOf("first", "second")) compose.onNodeWithTag("service-$id").assertIsNotSelected().assertHasClickAction().assertTextContains(mobileText(R.string.service_connect))
    }

    @Test fun serviceSwitcherOffersOnlyTheRecoveryThatAppliesToTheSelectedService() {
        val state = MobileUiState().apply {
            devices = listOf(MobileDeviceItem("studio", "Studio", "studio.invalid", selected = true))
            connectionPhase = app.uselexora.mobile.session.MobileConnectionPhase.Unavailable
            connectionFailure = failure("SOURCE_CHANGED")
        }
        val actions = mutableListOf<Pair<MobileAction, String?>>()
        showServiceSwitcher(state) { action, payload -> actions.add(action to payload?.optString("id")) }
        val rowText = SemanticsMatcher.keyIsDefined(SemanticsProperties.Text) and hasAnyAncestor(hasTestTag("service-studio"))
        compose.onAllNodes(rowText, useUnmergedTree = true).assertCountEquals(2)
        val button = compose.onNodeWithTag("connect-service-studio")
        button.assertTextContains(mobileText(R.string.service_connect)).performClick()
        compose.runOnIdle { assertEquals(listOf(MobileAction.SelectDevice to "studio"), actions) }
        for ((code, reason, scan) in listOf(
            Triple("NOT_AUTHORIZED", R.string.service_authorization_expired, R.string.service_pair_again),
            Triple("TLS_IDENTITY_MISMATCH", R.string.service_identity_mismatch, R.string.service_check_code),
        )) {
            compose.runOnIdle { state.connectionFailure = failure(code); actions.clear() }
            compose.onAllNodes(rowText, useUnmergedTree = true).assertCountEquals(3)
            compose.onNodeWithText(mobileText(reason)).assertIsDisplayed()
            button.assertTextContains(mobileText(scan)).performClick()
            compose.runOnIdle { assertEquals(listOf(MobileAction.ScanDevice to null), actions) }
        }
    }

    @Test fun serviceSwitcherShowsLiveConnectionStateIndependentlyOfTheSelectedBorder() {
        val state = state().apply { devices = devices.map { it.copy(platform = "linux") } + MobileDeviceItem("other", "家庭服务", "other.invalid", platform = "darwin") }
        showServiceSwitcher(state)
        compose.onNodeWithText(mobileText(R.string.label_connected)).assertIsDisplayed()
        compose.onNodeWithTag("service-fixture").assertIsSelected().assertHasNoClickAction()
        compose.onNodeWithTag("service-other").assertIsNotSelected().assertHasClickAction().assertTextContains(mobileText(R.string.service_switch))
        captureSwitcher("service-switcher-connected.png")
        compose.runOnIdle {
            state.devices = state.devices.map { it.copy(connected = false) }
            state.connectionPhase = app.uselexora.mobile.session.MobileConnectionPhase.Connecting
        }
        compose.onNodeWithText(mobileText(R.string.service_connecting)).assertIsDisplayed()
        compose.onNodeWithTag("service-fixture").assertIsSelected().assertHasNoClickAction()
        compose.onNodeWithTag("service-other").assertHasClickAction()
        captureSwitcher("service-switcher-connecting.png")
        compose.runOnIdle { state.connectionPhase = app.uselexora.mobile.session.MobileConnectionPhase.Idle }
        compose.onNodeWithTag("service-fixture").assertIsSelected()
        compose.onNodeWithTag("connect-service-fixture").assertIsEnabled().assertTextContains(mobileText(R.string.service_connect))
        compose.runOnIdle {
            state.devices = state.devices.map { it.copy(selected = it.id == "other") }
            state.connectionPhase = app.uselexora.mobile.session.MobileConnectionPhase.Connecting
        }
        compose.onNodeWithTag("service-fixture").assertIsNotSelected().assertHasClickAction()
        compose.onNodeWithTag("service-other").assertIsSelected().assertHasNoClickAction()
        compose.onNodeWithText(mobileText(R.string.service_connecting)).assertIsDisplayed()
    }

    @Test fun serviceSwitcherKeepsActionsInsideTheirRowsInDarkModeWithLargeEnglishText() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val original = MobileAppearance.language
        compose.runOnUiThread { MobileAppearance.selectLanguage(context, "en") }
        try {
            val state = MobileUiState().apply {
                devices = listOf(MobileDeviceItem("long", "A long studio service name that wraps", "fixture.invalid", selected = true))
            }
            showServiceSwitcher(state, dark = true, fontScale = 1.5f)
            val row = compose.onNodeWithTag("service-long").fetchSemanticsNode().boundsInRoot
            val button = compose.onNodeWithTag("connect-service-long").assertIsDisplayed().assertIsEnabled().fetchSemanticsNode().boundsInRoot
            val name = compose.onNodeWithTag("service-name-long").fetchSemanticsNode().boundsInRoot
            compose.onNodeWithTag("connect-service-long").assertTextContains("Connect").assertHeightIsAtLeast(48.dp)
            assertTrue(name.right <= button.left && button.right <= row.right && button.bottom <= row.bottom)
            captureSwitcher("service-switcher-dark-large-en.png")
        } finally { compose.runOnUiThread { MobileAppearance.selectLanguage(context, original) } }
    }

    private fun showServiceSwitcher(state: MobileUiState, dark: Boolean = false, fontScale: Float = 1f, onAction: (MobileAction, JSONObject?) -> Unit = { _, _ -> }) {
        compose.setContent {
            androidx.compose.runtime.CompositionLocalProvider(androidx.compose.ui.platform.LocalDensity provides androidx.compose.ui.unit.Density(androidx.compose.ui.platform.LocalDensity.current.density, fontScale)) {
                LexoraTheme(darkTheme = dark) { ServiceSwitcher(state, onAction) {} }
            }
        }
    }

    private fun captureSwitcher(name: String) = captureNode("service-switcher", name)

    private fun captureNode(tag: String, name: String) {
        val bitmap = compose.onNodeWithTag(tag).captureToImage().asAndroidBitmap()
        try {
            File(InstrumentationRegistry.getInstrumentation().targetContext.filesDir, name).outputStream().use { bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it) }
        } finally { bitmap.recycle() }
    }

    private fun capture(name: String) {
        compose.mainClock.advanceTimeBy(500)
        compose.waitForIdle()
        val bitmap = compose.onRoot().captureToImage().asAndroidBitmap()
        File(InstrumentationRegistry.getInstrumentation().targetContext.filesDir, name).outputStream().use { bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it) }
        bitmap.recycle()
    }

    @Test fun compactControlFeedbackStaysInsideItsVisibleSurface() {
        compose.setContent {
            LexoraTheme(darkTheme = false) {
                Box(Modifier.width(360.dp).height(780.dp).background(MaterialTheme.colorScheme.background)) {
                    PaperWorkbench(state(), { _, _ -> }, {}, {})
                }
            }
        }
        capture("home-compact-light.png")
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        for ((target, surfaceTag) in listOf(
            compose.onNodeWithTag("workbench-settings") to "workbench-settings-surface",
            compose.onNodeWithTag("space-filter") to "space-filter-surface",
            compose.onNodeWithTag("service-selector") to "service-selector-surface",
        )) {
            target.assertHeightIsAtLeast(48.dp)
            val hit = target.fetchSemanticsNode().boundsInRoot
            val face = compose.onNodeWithTag(surfaceTag, useUnmergedTree = true).fetchSemanticsNode().boundsInRoot
            val before = compose.onRoot().captureToImage().asAndroidBitmap()
            if (surfaceTag == "service-selector-surface") {
                assertTrue("Service feedback must be shorter than its touch target", face.height < hit.height)
                captureNode("service-selector", "service-selector-rest.png")
            }
            target.performTouchInput { down(center) }
            compose.mainClock.advanceTimeBy(200)
            Thread.sleep(250)
            val pressed = compose.onRoot().captureToImage().asAndroidBitmap()
            File(context.filesDir, "$surfaceTag-pressed.png").outputStream().use { pressed.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it) }
            if (surfaceTag == "service-selector-surface") captureNode("service-selector", "service-selector-pressed.png")
            target.performTouchInput { up() }
            var insideChanges = 0
            var outsideChanges = 0
            for (y in hit.top.toInt() until hit.bottom.toInt()) for (x in hit.left.toInt() until hit.right.toInt()) {
                if (before.getPixel(x, y) == pressed.getPixel(x, y)) continue
                if (face.inflate(1f).contains(androidx.compose.ui.geometry.Offset(x + .5f, y + .5f))) insideChanges++ else outsideChanges++
            }
            assertTrue("$surfaceTag must show press feedback", insideChanges > 0)
            assertEquals("$surfaceTag must not highlight its larger touch target", 0, outsideChanges)
            compose.mainClock.advanceTimeBy(600)
            Thread.sleep(600)
            if (surfaceTag == "service-selector-surface") {
                val released = compose.onRoot().captureToImage().asAndroidBitmap()
                var remainingChanges = 0
                for (y in hit.top.toInt() until hit.bottom.toInt()) for (x in hit.left.toInt() until hit.right.toInt()) {
                    if (before.getPixel(x, y) != released.getPixel(x, y)) remainingChanges++
                }
                assertEquals("Service feedback must clear after release", 0, remainingChanges)
                captureNode("service-selector", "service-selector-released.png")
                released.recycle()
            }
            before.recycle(); pressed.recycle()
        }
    }
}
