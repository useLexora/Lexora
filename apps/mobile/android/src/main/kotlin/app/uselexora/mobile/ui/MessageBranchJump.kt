package app.uselexora.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.key.*
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.error
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText

@Composable
internal fun MessageBranchJump(group: MessageBranchGroup, onJump: (Int) -> Unit) {
    var input by remember(group) { mutableStateOf("") }
    val ordinal = input.takeIf { it.isNotEmpty() && it.all { char -> char in '0'..'9' } }?.toIntOrNull()
    val invalid = input.isNotEmpty() && (ordinal == null || ordinal !in 1..group.ids.size)
    val enabled = group.target(ordinal) != null
    val submit = { if (enabled && ordinal != null) onJump(ordinal) }
    val fieldLabel = mobileText(R.string.message_branch_number)
    val range = mobileText(R.string.message_branch_range, group.ids.size)
    val colors = MaterialTheme.colorScheme
    val interaction = remember { MutableInteractionSource() }
    val focused by interaction.collectIsFocusedAsState()
    val shape = RoundedCornerShape(8.dp)
    val numberStyle = MaterialTheme.typography.bodyMedium.copy(color = colors.onSurface, textAlign = TextAlign.Center, fontWeight = FontWeight.Medium, fontFeatureSettings = "tnum")
    Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 10.dp, top = 2.dp, bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f).padding(end = 4.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(mobileText(R.string.message_branch_jump_title), style = MaterialTheme.typography.labelLarge)
            Text(if (invalid) range else mobileText(R.string.message_branch_position, group.index, group.ids.size),
                style = MaterialTheme.typography.labelSmall, color = if (invalid) colors.error else colors.onSurfaceVariant)
        }
        BasicTextField(
            value = input, onValueChange = { input = it }, singleLine = true, textStyle = numberStyle,
            interactionSource = interaction, cursorBrush = SolidColor(colors.primary),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number, imeAction = ImeAction.Go),
            keyboardActions = KeyboardActions(onGo = { submit() }),
            modifier = Modifier.widthIn(min = 48.dp).heightIn(min = 48.dp).testTag("branch-number")
                .semantics { contentDescription = fieldLabel; if (invalid) error(range) }
                .onPreviewKeyEvent { event ->
                    if (event.key != Key.Enter && event.key != Key.NumPadEnter) false
                    else { if (event.type == KeyEventType.KeyDown && event.nativeKeyEvent.repeatCount == 0) submit(); true }
                },
            decorationBox = { inner ->
                Box(contentAlignment = Alignment.Center) {
                    Box(Modifier.width((group.ids.size.toString().length * 10 + 22).coerceIn(46, 74).dp)
                        .background(colors.surface, shape)
                        .border(if (focused) 1.5.dp else 1.dp, when { invalid -> colors.error; focused -> colors.primary; else -> colors.outlineVariant }, shape)
                        .heightIn(min = 30.dp).padding(horizontal = 4.dp, vertical = 3.dp), contentAlignment = Alignment.Center) {
                        if (input.isEmpty()) Text(group.index.toString(), style = numberStyle, color = colors.onSurfaceVariant)
                        Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) { inner() }
                    }
                }
            },
        )
        TextButton(onClick = submit, enabled = enabled, contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
            modifier = Modifier.widthIn(min = 48.dp), shape = shape,
            colors = ButtonDefaults.textButtonColors(contentColor = colors.primary)) {
            Text(mobileText(R.string.message_branch_jump), style = MaterialTheme.typography.labelLarge)
        }
    }
}
