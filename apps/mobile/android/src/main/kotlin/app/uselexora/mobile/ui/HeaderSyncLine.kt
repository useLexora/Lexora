package app.uselexora.mobile.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterExitState
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import kotlinx.coroutines.delay

@Composable
internal fun currentHeaderSkin() = BuiltinSkins.current(LocalContext.current).variant(LocalMobileDarkTheme.current)

@Composable
internal fun HeaderReconnectLine(connecting: Boolean, modifier: Modifier) {
    var visible by remember { mutableStateOf(false) }
    LaunchedEffect(connecting) {
        if (connecting) delay(400)
        visible = connecting
    }
    AnimatedVisibility(visible, modifier, enter = fadeIn(tween(90)), exit = fadeOut(tween(180))) {
        val skin = currentHeaderSkin()
        val ink = Color(skin.syncLine)
        val core = skin.syncLineCore?.let { Color(it) }
        val reducedMotion = rememberCoroutineScope().coroutineContext[MotionDurationScale]?.scaleFactor == 0f
        val sweep = if (reducedMotion) null else rememberInfiniteTransition(label = "connection").animateFloat(
            initialValue = 0f, targetValue = 1f, animationSpec = infiniteRepeatable(tween(1800, easing = LinearEasing)), label = "sweep",
        )
        val stretch = transition.animateFloat(transitionSpec = { tween(180) }, label = "retract") {
            if (it == EnterExitState.PostExit) 0f else 1f
        }
        val description = mobileText(R.string.connection_reconnecting)
        Spacer(Modifier.fillMaxWidth().height(2.dp).padding(horizontal = 16.dp).clipToBounds().testTag("header-reconnect-line").semantics {
            progressBarRangeInfo = ProgressBarRangeInfo.Indeterminate
            contentDescription = description
        }.drawWithCache {
            val length = size.width * .25f
            val start = Offset(0f, size.height / 2f)
            val end = Offset(length, start.y)
            fun trail(color: Color) = Brush.horizontalGradient(listOf(color.copy(alpha = 0f), color), endX = length)
            val edge = trail(ink)
            val center = core?.let(::trail)
            onDrawBehind {
                val x = (size.width + length) * (sweep?.value ?: .5f) - length
                translate(left = x) {
                    scale(stretch.value, 1f, pivot = end) {
                        drawLine(edge, start, end, size.height, StrokeCap.Round)
                        if (center != null) drawLine(center, start, end, size.height / 2f, StrokeCap.Round)
                    }
                }
            }
        })
    }
}

@Composable
internal fun HeaderSyncLine(updating: Boolean, label: Int, inset: Dp, modifier: Modifier) {
    val time = remember { Animatable(0f) }
    val reducedMotion = rememberCoroutineScope().coroutineContext[MotionDurationScale]?.scaleFactor == 0f
    var visible by remember { mutableStateOf(false) }
    LaunchedEffect(updating, reducedMotion) {
        if (updating) {
            delay(400)
            time.snapTo(if (reducedMotion) 1f else 0f)
            visible = true
            if (!reducedMotion) time.animateTo(1f, tween(1660, easing = LinearEasing))
        } else visible = false
    }
    AnimatedVisibility(visible, modifier, enter = fadeIn(tween(90)), exit = fadeOut(tween(180))) {
        val skin = currentHeaderSkin()
        val ink = Color(skin.syncLine)
        val core = skin.syncLineCore?.let { Color(it) }
        val description = mobileText(label)
        Canvas(Modifier.fillMaxWidth().height(2.dp).padding(horizontal = inset).testTag("header-sync-line").semantics {
            progressBarRangeInfo = ProgressBarRangeInfo.Indeterminate
            contentDescription = description
        }) {
            val t = time.value * 1660f
            val radius = size.height / 2f
            val span = (size.width - size.height).coerceAtLeast(0f)
            val tail = radius + (span - 14.dp.toPx()).coerceAtLeast(0f) * smoothStep((t - 220f) / 1440f)
            val head = radius + span * smoothStep(t / 1400f)
            val start = Offset(tail, radius)
            val end = Offset(head, radius)
            drawLine(ink, start, end, size.height, StrokeCap.Round)
            if (core != null) drawLine(core, start, end, size.height / 2f, StrokeCap.Round)
        }
    }
}

private fun smoothStep(fraction: Float): Float {
    val t = fraction.coerceIn(0f, 1f)
    return t * t * (3f - 2f * t)
}
