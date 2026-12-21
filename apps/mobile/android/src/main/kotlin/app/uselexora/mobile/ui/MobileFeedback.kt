package app.uselexora.mobile.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp

@Composable
internal fun MobileFeedbackSurface(modifier: Modifier = Modifier, content: @Composable RowScope.() -> Unit) {
    val colors = MaterialTheme.colorScheme
    val variant = BuiltinSkins.current(LocalContext.current).variant(LocalMobileDarkTheme.current)
    Surface(
        modifier = modifier.widthIn(max = 328.dp), shape = MaterialTheme.shapes.medium,
        color = Color(variant.feedbackSurface), contentColor = colors.onSurface,
        border = BorderStroke(1.dp, colors.outline), shadowElevation = 2.dp,
    ) {
        Row(Modifier.padding(start = 14.dp), verticalAlignment = Alignment.CenterVertically, content = content)
    }
}

@Composable
internal fun MobileMessageHost(state: SnackbarHostState, modifier: Modifier = Modifier) {
    SnackbarHost(state, modifier) { data ->
        MobileFeedbackSurface {
            Text(data.visuals.message, Modifier.padding(end = 14.dp, top = 10.dp, bottom = 10.dp), style = MaterialTheme.typography.bodyMedium)
        }
    }
}
