package app.uselexora.mobile.ui

import android.app.Activity
import android.content.Context
import android.graphics.Color as AndroidColor
import android.graphics.drawable.ColorDrawable
import android.os.Bundle
import android.view.Gravity
import android.view.ViewGroup
import android.view.Window
import android.view.WindowManager
import androidx.activity.ComponentDialog
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.CutCornerShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.drawOutline
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.ViewCompositionStrategy
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.lifecycle.ViewModelStoreOwner
import androidx.lifecycle.setViewTreeLifecycleOwner
import androidx.lifecycle.setViewTreeViewModelStoreOwner
import androidx.savedstate.SavedStateRegistry
import androidx.savedstate.SavedStateRegistryController
import androidx.savedstate.SavedStateRegistryOwner
import androidx.savedstate.setViewTreeSavedStateRegistryOwner
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText

internal fun Color.scaleAlpha(factor: Float): Color = copy(alpha = (alpha * factor).coerceIn(0f, 1f))

internal enum class MobileDialogKind { Paper, ColorPlay, Mecha, Standard }

internal data class MobileDialogSkin(
    val kind: MobileDialogKind,
    val cutCorners: Boolean,
    val containerShape: Shape,
    val sheetShape: Shape,
    val cardShape: Shape,
    val buttonShape: Shape,
    val badgeShape: Shape,
    val outline: Color,
    val underlay: Color,
    val offset: Dp,
    val signal: Color,
    val syncLine: Color,
    val paperSheet: List<Color>,
    val paperTint: List<Color>,
)

@Composable
internal fun rememberMobileDialogSkin(): MobileDialogSkin {
    val context = LocalContext.current
    val dark = LocalMobileDarkTheme.current
    val skinId = MobileAppearance.skinId
    val colors = MaterialTheme.colorScheme
    return remember(context, dark, skinId, colors) {
        resolveMobileDialogSkin(context, dark, skinId, colors)
    }
}

internal fun resolveMobileDialogSkin(
    context: Context,
    dark: Boolean,
    skinId: String,
    colors: ColorScheme,
): MobileDialogSkin {
    val skin = BuiltinSkins.get(context, skinId)
    val variant = skin.variant(dark)
    val style = variant.newTask
    val cut = style?.cutCorners == true || skin.id == "mecha-armor"
    val kind = when {
        skin.id == "paper" -> MobileDialogKind.Paper
        cut -> MobileDialogKind.Mecha
        skin.id == "color-play" -> MobileDialogKind.ColorPlay
        else -> MobileDialogKind.Standard
    }
    val outline = style?.let { Color(it.outline) } ?: colors.outlineVariant
    val underlay = style?.let { Color(it.underlay) } ?: colors.outlineVariant.copy(alpha = 0.45f)
    val offset = when (kind) {
        MobileDialogKind.ColorPlay -> (style?.offset ?: 4f).dp
        MobileDialogKind.Mecha -> (style?.offset ?: 2f).dp
        MobileDialogKind.Paper -> 0.dp
        MobileDialogKind.Standard -> (style?.offset ?: 0f).dp
    }
    val paperSheet = if (dark) listOf(Color(0xFF33303D), Color(0xFF26232E)) else listOf(Color.White, Color(0xFFF2ECF8))
    val paperTint = if (dark) listOf(Color(0xFF47414F), Color(0xFF36313F)) else listOf(Color(0xFFF9F5FD), Color(0xFFE8E0F2))
    return MobileDialogSkin(
        kind = kind,
        cutCorners = cut,
        containerShape = when (kind) {
            MobileDialogKind.Paper -> PaperFoldShape(20.dp)
            MobileDialogKind.Mecha -> CutCornerShape(14.dp)
            MobileDialogKind.ColorPlay -> RoundedCornerShape(22.dp)
            MobileDialogKind.Standard -> RoundedCornerShape(20.dp)
        },
        sheetShape = if (cut) CutCornerShape(topStart = 18.dp, topEnd = 18.dp) else RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
        cardShape = if (cut) CutCornerShape(9.dp) else RoundedCornerShape(14.dp),
        buttonShape = if (cut) CutCornerShape(9.dp) else RoundedCornerShape(12.dp),
        badgeShape = if (cut) CutCornerShape(6.dp) else RoundedCornerShape(11.dp),
        outline = outline,
        underlay = underlay,
        offset = offset,
        signal = Color(variant.connectionSignal),
        syncLine = Color(variant.syncLineCore ?: variant.syncLine),
        paperSheet = paperSheet,
        paperTint = paperTint,
    )
}

@Composable
internal fun SkinnedDialogSurface(
    modifier: Modifier = Modifier,
    skin: MobileDialogSkin = rememberMobileDialogSkin(),
    maxWidth: Dp = 440.dp,
    maxHeightFraction: Float = 0.82f,
    content: @Composable BoxScope.() -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val maxHeight = (LocalConfiguration.current.screenHeightDp.dp * maxHeightFraction).coerceIn(260.dp, 680.dp)
    val sized = modifier
        .widthIn(max = maxWidth)
        .fillMaxWidth()
        .heightIn(max = maxHeight)

    when (skin.kind) {
        MobileDialogKind.Paper -> {
            PaperSurface(
                shape = skin.containerShape,
                modifier = sized,
                colors = skin.paperSheet,
                elevation = 8.dp,
            ) {
                content()
                PaperCurl(Modifier.size(20.dp).align(Alignment.BottomEnd))
            }
        }
        MobileDialogKind.ColorPlay, MobileDialogKind.Mecha -> {
            val frame = sized.drawWithCache {
                val outline = skin.containerShape.createOutline(size, layoutDirection, this)
                val shift = skin.offset.toPx()
                onDrawBehind {
                    if (shift > 0f) {
                        translate(shift, shift) { drawOutline(outline, skin.underlay) }
                    }
                }
            }
            Surface(
                modifier = frame,
                shape = skin.containerShape,
                color = colors.surfaceContainerHigh,
                contentColor = colors.onSurface,
                border = BorderStroke(1.5.dp, skin.outline),
                shadowElevation = if (skin.kind == MobileDialogKind.Mecha) 4.dp else 2.dp,
            ) {
                Box(Modifier.fillMaxWidth()) {
                    if (skin.kind == MobileDialogKind.Mecha) {
                        Box(
                            Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 14.dp)
                                .height(2.5.dp)
                                .align(Alignment.TopCenter)
                                .background(
                                    Brush.horizontalGradient(
                                        listOf(Color.Transparent, skin.signal, skin.syncLine, Color.Transparent),
                                    ),
                                ),
                        )
                    }
                    content()
                }
            }
        }
        MobileDialogKind.Standard -> {
            Surface(
                modifier = sized,
                shape = skin.containerShape,
                color = colors.surfaceContainerHigh,
                contentColor = colors.onSurface,
                border = BorderStroke(1.dp, colors.outlineVariant),
                shadowElevation = 6.dp,
            ) {
                Box(Modifier.fillMaxWidth(), content = content)
            }
        }
    }
}

@Composable
internal fun SkinnedDialogHeader(
    title: String,
    subtitle: String? = null,
    icon: ImageVector? = null,
    tone: Color = MaterialTheme.colorScheme.primary,
    badge: String? = null,
    onClose: (() -> Unit)? = null,
    skin: MobileDialogSkin = rememberMobileDialogSkin(),
) {
    val colors = MaterialTheme.colorScheme
    val topPadding = if (skin.kind == MobileDialogKind.ColorPlay || skin.kind == MobileDialogKind.Mecha) 20.dp else 18.dp
    Column(Modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 20.dp, end = if (onClose != null) 10.dp else 20.dp, top = topPadding, bottom = 14.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (icon != null) {
                SkinnedDialogIconBadge(icon = icon, tint = tone, skin = skin)
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = title,
                    style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.onSurface,
                    maxLines = 3,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.semantics { heading() },
                )
                if (!subtitle.isNullOrBlank()) {
                    Text(
                        text = subtitle,
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.onSurfaceVariant,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (!badge.isNullOrBlank()) {
                Surface(
                    shape = skin.badgeShape,
                    color = colors.primaryContainer,
                    contentColor = colors.onPrimaryContainer,
                    border = BorderStroke(1.dp, colors.primary.copy(alpha = 0.28f)),
                ) {
                    Text(
                        text = badge,
                        style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                    )
                }
            }
            if (onClose != null) {
                IconButton(onClick = onClose, modifier = Modifier.size(40.dp)) {
                    Icon(
                        imageVector = Icons.Outlined.Close,
                        contentDescription = mobileText(R.string.review_close),
                        modifier = Modifier.size(19.dp),
                        tint = colors.onSurfaceVariant,
                    )
                }
            }
        }
        HorizontalDivider(
            color = when (skin.kind) {
                MobileDialogKind.Mecha -> skin.outline.scaleAlpha(0.45f)
                MobileDialogKind.ColorPlay -> skin.outline.scaleAlpha(0.35f)
                else -> colors.outlineVariant.scaleAlpha(0.75f)
            },
        )
    }
}

@Composable
internal fun SkinnedDialogIconBadge(
    icon: ImageVector,
    tint: Color = MaterialTheme.colorScheme.primary,
    skin: MobileDialogSkin = rememberMobileDialogSkin(),
) {
    val bg = when (skin.kind) {
        MobileDialogKind.Paper -> null
        MobileDialogKind.Mecha -> tint.copy(alpha = 0.14f)
        else -> tint.copy(alpha = 0.12f)
    }
    if (skin.kind == MobileDialogKind.Paper) {
        PaperSurface(
            shape = skin.badgeShape,
            modifier = Modifier.size(38.dp),
            colors = skin.paperTint,
            elevation = 1.dp,
        ) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Icon(icon, null, Modifier.size(20.dp), tint = tint)
            }
        }
    } else {
        Surface(
            modifier = Modifier.size(38.dp),
            shape = skin.badgeShape,
            color = bg!!,
            border = BorderStroke(1.dp, tint.copy(alpha = if (skin.kind == MobileDialogKind.Mecha) 0.48f else 0.25f)),
        ) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Icon(icon, null, Modifier.size(20.dp), tint = tint)
            }
        }
    }
}

@Composable
internal fun SkinnedDialogStatusBanner(
    text: String,
    isError: Boolean = false,
    isSuccess: Boolean = false,
    isLoading: Boolean = false,
    modifier: Modifier = Modifier,
    skin: MobileDialogSkin = rememberMobileDialogSkin(),
) {
    val colors = MaterialTheme.colorScheme
    val container = when {
        isError -> colors.errorContainer
        isSuccess -> colors.secondaryContainer
        else -> colors.primaryContainer
    }
    val content = when {
        isError -> colors.onErrorContainer
        isSuccess -> colors.onSecondaryContainer
        else -> colors.onPrimaryContainer
    }
    val borderColor = when {
        isError -> colors.error.copy(alpha = 0.38f)
        isSuccess -> colors.secondary.copy(alpha = 0.38f)
        else -> colors.primary.copy(alpha = 0.32f)
    }
    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = skin.cardShape,
        color = container,
        contentColor = content,
        border = BorderStroke(1.dp, borderColor),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            when {
                isLoading -> CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp, color = content)
                isError -> Icon(Icons.Outlined.ErrorOutline, null, Modifier.size(18.dp), tint = content)
                isSuccess -> Icon(Icons.Outlined.CheckCircle, null, Modifier.size(18.dp), tint = content)
                else -> Icon(Icons.Outlined.Info, null, Modifier.size(18.dp), tint = content)
            }
            Text(text = text, style = MaterialTheme.typography.bodySmall, color = content)
        }
    }
}

@Composable
internal fun SkinnedPrimaryButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    destructive: Boolean = false,
    skin: MobileDialogSkin = rememberMobileDialogSkin(),
) {
    val colors = MaterialTheme.colorScheme
    Button(
        onClick = onClick,
        enabled = enabled,
        modifier = modifier.heightIn(min = 44.dp),
        shape = skin.buttonShape,
        colors = ButtonDefaults.buttonColors(
            containerColor = if (destructive) colors.error else colors.primary,
            contentColor = if (destructive) colors.onError else colors.onPrimary,
            disabledContainerColor = colors.surfaceVariant,
            disabledContentColor = colors.onSurfaceVariant.copy(alpha = 0.65f),
        ),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
    ) {
        Text(label, style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold), maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
internal fun SkinnedSecondaryButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    destructive: Boolean = false,
    skin: MobileDialogSkin = rememberMobileDialogSkin(),
    maxLines: Int = 1,
) {
    val colors = MaterialTheme.colorScheme
    OutlinedButton(
        onClick = onClick,
        enabled = enabled,
        modifier = modifier.heightIn(min = 44.dp),
        shape = skin.buttonShape,
        border = BorderStroke(
            1.dp,
            if (!enabled) colors.outlineVariant.scaleAlpha(0.6f)
            else if (destructive) colors.error.scaleAlpha(0.55f)
            else colors.outlineVariant,
        ),
        colors = ButtonDefaults.outlinedButtonColors(
            contentColor = if (destructive) colors.error else colors.onSurface,
        ),
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp),
    ) {
        Text(label, style = MaterialTheme.typography.labelLarge, maxLines = maxLines, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
internal fun SkinnedTextButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    destructive: Boolean = false,
    skin: MobileDialogSkin = rememberMobileDialogSkin(),
) {
    val colors = MaterialTheme.colorScheme
    TextButton(
        onClick = onClick,
        enabled = enabled,
        modifier = modifier.heightIn(min = 44.dp),
        shape = skin.buttonShape,
        colors = ButtonDefaults.textButtonColors(
            contentColor = if (destructive) colors.error else colors.onSurfaceVariant,
        ),
        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
    ) {
        Text(label, style = MaterialTheme.typography.labelLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@OptIn(ExperimentalLayoutApi::class, ExperimentalComposeUiApi::class)
@Composable
internal fun SkinnedAlertDialog(
    onDismissRequest: () -> Unit,
    title: String? = null,
    subtitle: String? = null,
    icon: ImageVector? = null,
    iconTone: Color = MaterialTheme.colorScheme.primary,
    confirmLabel: String? = null,
    onConfirm: (() -> Unit)? = null,
    confirmEnabled: Boolean = true,
    confirmDestructive: Boolean = false,
    confirmTag: String? = null,
    dismissLabel: String? = null,
    onDismiss: (() -> Unit)? = null,
    dismissTag: String? = null,
    neutralLabel: String? = null,
    onNeutral: (() -> Unit)? = null,
    neutralEnabled: Boolean = true,
    neutralTag: String? = null,
    onClose: (() -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val skin = rememberMobileDialogSkin()
    val colors = MaterialTheme.colorScheme
    Dialog(
        onDismissRequest = onDismissRequest,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .semantics { testTagsAsResourceId = true }
                .padding(horizontal = 20.dp, vertical = 16.dp),
            contentAlignment = Alignment.Center,
        ) {
            SkinnedDialogSurface(skin = skin) {
                Column(Modifier.fillMaxWidth()) {
                    if (!title.isNullOrBlank()) {
                        SkinnedDialogHeader(
                            title = title,
                            subtitle = subtitle,
                            icon = icon,
                            tone = if (confirmDestructive && iconTone == colors.primary) colors.error else iconTone,
                            onClose = onClose,
                            skin = skin,
                        )
                    }
                    Column(
                        modifier = Modifier
                            .weight(1f, fill = false)
                            .fillMaxWidth()
                            .verticalScroll(rememberScrollState())
                            .padding(
                                start = 20.dp,
                                end = 20.dp,
                                top = if (title.isNullOrBlank()) 20.dp else 14.dp,
                                bottom = 14.dp,
                            ),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                        content = content,
                    )
                    if (confirmLabel != null || dismissLabel != null || neutralLabel != null) {
                        HorizontalDivider(color = colors.outlineVariant.scaleAlpha(0.65f))
                        FlowRow(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp, vertical = 12.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (neutralLabel != null && onNeutral != null) {
                                SkinnedTextButton(
                                    label = neutralLabel,
                                    onClick = onNeutral,
                                    enabled = neutralEnabled,
                                    modifier = if (neutralTag != null) Modifier.testTag(neutralTag) else Modifier,
                                    skin = skin,
                                )
                            }
                            if (dismissLabel != null) {
                                SkinnedSecondaryButton(
                                    label = dismissLabel,
                                    onClick = onDismiss ?: onDismissRequest,
                                    modifier = if (dismissTag != null) Modifier.testTag(dismissTag) else Modifier,
                                    skin = skin,
                                )
                            }
                            if (confirmLabel != null && onConfirm != null) {
                                SkinnedPrimaryButton(
                                    label = confirmLabel,
                                    onClick = onConfirm,
                                    enabled = confirmEnabled,
                                    destructive = confirmDestructive,
                                    modifier = if (confirmTag != null) Modifier.testTag(confirmTag) else Modifier,
                                    skin = skin,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun SkinnedBottomSheet(
    onDismissRequest: () -> Unit,
    sheetState: SheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
    containerColor: Color? = null,
    properties: ModalBottomSheetProperties = ModalBottomSheetDefaults.properties,
    content: @Composable ColumnScope.() -> Unit,
) {
    val skin = rememberMobileDialogSkin()
    val colors = MaterialTheme.colorScheme
    val sheetBg = containerColor ?: when (skin.kind) {
        MobileDialogKind.Paper -> skin.paperSheet.first()
        MobileDialogKind.ColorPlay -> colors.surfaceContainerHigh
        MobileDialogKind.Mecha -> colors.surfaceContainerHigh
        MobileDialogKind.Standard -> colors.surfaceContainerHigh
    }
    ModalBottomSheet(
        onDismissRequest = onDismissRequest,
        sheetState = sheetState,
        properties = properties,
        shape = skin.sheetShape,
        containerColor = sheetBg,
        contentColor = colors.onSurface,
        dragHandle = {
            Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
                if (skin.kind == MobileDialogKind.Mecha) {
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .height(2.5.dp)
                            .background(
                                Brush.horizontalGradient(
                                    listOf(Color.Transparent, skin.signal, skin.syncLine, Color.Transparent),
                                ),
                            ),
                    )
                } else if (skin.kind == MobileDialogKind.ColorPlay) {
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .height(3.dp)
                            .background(
                                Brush.horizontalGradient(
                                    listOf(colors.primary.copy(alpha = 0.7f), skin.syncLine.copy(alpha = 0.8f)),
                                ),
                            ),
                    )
                }
                Box(Modifier.padding(top = 12.dp, bottom = 6.dp), contentAlignment = Alignment.Center) {
                    Surface(
                        modifier = Modifier.size(
                            width = if (skin.kind == MobileDialogKind.Mecha) 40.dp else 34.dp,
                            height = 4.dp,
                        ),
                        shape = if (skin.cutCorners) CutCornerShape(1.dp) else CircleShape,
                        color = when (skin.kind) {
                            MobileDialogKind.Mecha -> skin.signal.copy(alpha = 0.7f)
                            MobileDialogKind.ColorPlay -> skin.outline.copy(alpha = 0.55f)
                            else -> colors.onSurfaceVariant.copy(alpha = 0.42f)
                        },
                    ) {}
                }
            }
        },
        content = content,
    )
}

@Composable
internal fun SkinnedPopupSurface(
    modifier: Modifier = Modifier,
    skin: MobileDialogSkin = rememberMobileDialogSkin(),
    content: @Composable () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    when (skin.kind) {
        MobileDialogKind.Paper -> {
            PaperSurface(
                shape = RoundedCornerShape(14.dp),
                modifier = modifier,
                colors = skin.paperSheet,
                elevation = 6.dp,
            ) {
                content()
            }
        }
        MobileDialogKind.ColorPlay, MobileDialogKind.Mecha -> {
            val shape = if (skin.cutCorners) CutCornerShape(10.dp) else RoundedCornerShape(14.dp)
            val framed = modifier.drawWithCache {
                val outline = shape.createOutline(size, layoutDirection, this)
                val shift = (skin.offset * 0.65f).toPx()
                onDrawBehind {
                    if (shift > 0f) translate(shift, shift) { drawOutline(outline, skin.underlay) }
                }
            }
            Surface(
                modifier = framed,
                shape = shape,
                color = colors.surfaceContainerHigh,
                contentColor = colors.onSurface,
                border = BorderStroke(1.25.dp, skin.outline),
                shadowElevation = 6.dp,
                content = content,
            )
        }
        MobileDialogKind.Standard -> {
            Surface(
                modifier = modifier,
                shape = RoundedCornerShape(14.dp),
                color = colors.surfaceContainerHigh,
                contentColor = colors.onSurface,
                border = BorderStroke(1.dp, colors.outlineVariant),
                shadowElevation = 6.dp,
                content = content,
            )
        }
    }
}

internal data class MobileDialogAction(
    val label: String,
    val destructive: Boolean = false,
    val enabled: Boolean = true,
    val dismissOnClick: Boolean = true,
    val onClick: () -> Unit = {},
)

internal data class MobileDialogListItem(
    val title: String,
    val subtitle: String? = null,
    val selected: Boolean = false,
    val isHeader: Boolean = false,
    val icon: ImageVector? = null,
)

internal class MobileDialogHandle internal constructor(private val dialog: ComponentDialog) {
    val isShowing: Boolean get() = dialog.isShowing
    fun dismiss() {
        if (dialog.isShowing) runCatching { dialog.dismiss() }
    }
    fun setOnDismissListener(listener: () -> Unit) {
        dialog.setOnDismissListener { listener() }
    }
}

private class SkinnedComponentDialog(
    private val hostActivity: Activity,
    private val secure: Boolean,
    private val content: @Composable (dismiss: () -> Unit) -> Unit,
) : ComponentDialog(hostActivity), SavedStateRegistryOwner {
    private val savedStateController = SavedStateRegistryController.create(this)
    override val savedStateRegistry: SavedStateRegistry get() = savedStateController.savedStateRegistry

    override fun onCreate(savedInstanceState: Bundle?) {
        savedStateController.performAttach()
        savedStateController.performRestore(savedInstanceState)
        requestWindowFeature(Window.FEATURE_NO_TITLE)
        super.onCreate(savedInstanceState)
        window?.apply {
            setBackgroundDrawable(ColorDrawable(AndroidColor.TRANSPARENT))
            decorView.setPadding(0, 0, 0, 0)
            setGravity(Gravity.CENTER)
            setDimAmount(0.48f)
            addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND)
            if (secure) {
                addFlags(WindowManager.LayoutParams.FLAG_SECURE)
                decorView.importantForAutofill = android.view.View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
                if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.R) {
                    decorView.importantForContentCapture = android.view.View.IMPORTANT_FOR_CONTENT_CAPTURE_NO_EXCLUDE_DESCENDANTS
                }
            }
            setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        }
        val composeView = ComposeView(context).apply {
            setViewCompositionStrategy(ViewCompositionStrategy.DisposeOnDetachedFromWindow)
            setContent {
                content { if (isShowing) runCatching { dismiss() } }
            }
        }
        window?.decorView?.let { decor ->
            decor.setViewTreeLifecycleOwner(this)
            decor.setViewTreeSavedStateRegistryOwner(this)
            (hostActivity as? ViewModelStoreOwner)?.let { decor.setViewTreeViewModelStoreOwner(it) }
        }
        setContentView(composeView)
        window?.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
    }

    override fun onSaveInstanceState(): Bundle {
        val bundle = super.onSaveInstanceState()
        savedStateController.performSave(bundle)
        return bundle
    }
}

internal object MobileDialog {
    @OptIn(ExperimentalComposeUiApi::class)
    fun showCustom(
        activity: Activity,
        cancelable: Boolean = true,
        onDismiss: () -> Unit = {},
        secure: Boolean = false,
        content: @Composable (dismiss: () -> Unit) -> Unit,
    ): MobileDialogHandle {
        val dialog = SkinnedComponentDialog(activity, secure) { dismiss ->
            LexoraTheme {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .semantics { testTagsAsResourceId = true }
                        .padding(horizontal = 20.dp, vertical = 16.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    content(dismiss)
                }
            }
        }
        dialog.setCancelable(cancelable)
        dialog.setCanceledOnTouchOutside(cancelable)
        dialog.setOnDismissListener { onDismiss() }
        if (!activity.isFinishing && !activity.isDestroyed) {
            dialog.show()
            dialog.window?.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        }
        return MobileDialogHandle(dialog)
    }

    @OptIn(ExperimentalLayoutApi::class)
    fun showMessage(
        activity: Activity,
        title: String? = null,
        message: String,
        icon: ImageVector? = null,
        positive: MobileDialogAction? = null,
        negative: MobileDialogAction? = null,
        neutral: MobileDialogAction? = null,
        cancelable: Boolean = true,
        selectable: Boolean = false,
        onDismiss: () -> Unit = {},
    ): MobileDialogHandle = showCustom(activity, cancelable = cancelable, onDismiss = onDismiss) { dismiss ->
        val skin = rememberMobileDialogSkin()
        val colors = MaterialTheme.colorScheme
        SkinnedDialogSurface(skin = skin) {
            Column(Modifier.fillMaxWidth()) {
                if (!title.isNullOrBlank()) {
                    SkinnedDialogHeader(
                        title = title,
                        icon = icon,
                        tone = if (positive?.destructive == true) colors.error else colors.primary,
                        skin = skin,
                    )
                }
                Column(
                    modifier = Modifier
                        .weight(1f, fill = false)
                        .fillMaxWidth()
                        .verticalScroll(rememberScrollState())
                        .padding(
                            start = 20.dp,
                            end = 20.dp,
                            top = if (title.isNullOrBlank()) 22.dp else 14.dp,
                            bottom = 16.dp,
                        ),
                ) {
                    if (selectable) {
                        SelectionContainer {
                            Text(message, style = MaterialTheme.typography.bodyMedium, color = colors.onSurface)
                        }
                    } else {
                        Text(message, style = MaterialTheme.typography.bodyMedium, color = colors.onSurface)
                    }
                }
                if (positive != null || negative != null || neutral != null) {
                    HorizontalDivider(color = colors.outlineVariant.scaleAlpha(0.65f))
                    FlowRow(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 12.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        if (neutral != null) {
                            SkinnedTextButton(
                                label = neutral.label,
                                enabled = neutral.enabled,
                                destructive = neutral.destructive,
                                skin = skin,
                                onClick = {
                                    if (neutral.dismissOnClick) dismiss()
                                    neutral.onClick()
                                },
                            )
                        }
                        if (negative != null) {
                            SkinnedSecondaryButton(
                                label = negative.label,
                                enabled = negative.enabled,
                                destructive = negative.destructive,
                                skin = skin,
                                onClick = {
                                    if (negative.dismissOnClick) dismiss()
                                    negative.onClick()
                                },
                            )
                        }
                        if (positive != null) {
                            SkinnedPrimaryButton(
                                label = positive.label,
                                enabled = positive.enabled,
                                destructive = positive.destructive,
                                skin = skin,
                                onClick = {
                                    if (positive.dismissOnClick) dismiss()
                                    positive.onClick()
                                },
                            )
                        }
                    }
                }
            }
        }
    }

    @OptIn(ExperimentalLayoutApi::class)
    fun showList(
        activity: Activity,
        title: String,
        subtitle: String? = null,
        icon: ImageVector? = null,
        items: List<MobileDialogListItem>,
        emptyMessage: String? = null,
        singleChoice: Boolean = false,
        negative: MobileDialogAction? = MobileDialogAction(mobileText(R.string.review_close)),
        neutral: MobileDialogAction? = null,
        onSelect: (Int) -> Unit,
        onDismiss: () -> Unit = {},
    ): MobileDialogHandle = showCustom(activity, cancelable = true, onDismiss = onDismiss) { dismiss ->
        val skin = rememberMobileDialogSkin()
        val colors = MaterialTheme.colorScheme
        SkinnedDialogSurface(skin = skin) {
            Column(Modifier.fillMaxWidth()) {
                SkinnedDialogHeader(title = title, subtitle = subtitle, icon = icon, onClose = dismiss, skin = skin)
                if (items.isEmpty() && !emptyMessage.isNullOrBlank()) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 20.dp, vertical = 24.dp),
                    ) {
                        Text(emptyMessage, style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant)
                    }
                } else {
                    LazyColumn(
                        modifier = Modifier
                            .weight(1f, fill = false)
                            .fillMaxWidth(),
                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 12.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        itemsIndexed(items) { index, item ->
                            if (item.isHeader) {
                                Text(
                                    text = item.title,
                                    style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                    color = colors.primary,
                                    modifier = Modifier.padding(start = 8.dp, end = 8.dp, top = if (index == 0) 2.dp else 10.dp, bottom = 2.dp),
                                )
                            } else {
                                val selected = item.selected
                                Surface(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clip(skin.cardShape)
                                        .semantics { if (singleChoice) this.selected = selected }
                                        .clickable(role = if (singleChoice) Role.RadioButton else Role.Button) {
                                            dismiss()
                                            onSelect(index)
                                        },
                                    shape = skin.cardShape,
                                    color = if (selected) colors.primaryContainer else colors.surface.scaleAlpha(if (skin.kind == MobileDialogKind.Paper) 0.65f else 0.78f),
                                    border = BorderStroke(
                                        width = if (selected) 1.5.dp else 1.dp,
                                        color = if (selected) colors.primary else colors.outlineVariant,
                                    ),
                                ) {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .heightIn(min = 50.dp)
                                            .padding(horizontal = 14.dp, vertical = 11.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                                    ) {
                                        if (item.icon != null) {
                                            Icon(
                                                imageVector = item.icon,
                                                contentDescription = null,
                                                modifier = Modifier.size(20.dp),
                                                tint = if (selected) colors.primary else colors.onSurfaceVariant,
                                            )
                                        }
                                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                                            Text(
                                                text = item.title,
                                                style = MaterialTheme.typography.bodyMedium.copy(fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium),
                                                color = if (selected) colors.onPrimaryContainer else colors.onSurface,
                                                maxLines = 3,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                            if (!item.subtitle.isNullOrBlank()) {
                                                Text(
                                                    text = item.subtitle,
                                                    style = MaterialTheme.typography.bodySmall,
                                                    color = if (selected) colors.onPrimaryContainer.copy(alpha = 0.8f) else colors.onSurfaceVariant,
                                                    maxLines = 2,
                                                    overflow = TextOverflow.Ellipsis,
                                                )
                                            }
                                        }
                                        if (selected) {
                                            Icon(Icons.Outlined.Check, mobileText(R.string.label_selected), Modifier.size(18.dp), tint = colors.primary)
                                        } else if (!singleChoice) {
                                            Icon(Icons.Outlined.ChevronRight, null, Modifier.size(18.dp), tint = colors.outline)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                if (negative != null || neutral != null) {
                    HorizontalDivider(color = colors.outlineVariant.scaleAlpha(0.65f))
                    FlowRow(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 12.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        if (neutral != null) {
                            SkinnedTextButton(
                                label = neutral.label,
                                enabled = neutral.enabled,
                                skin = skin,
                                onClick = {
                                    if (neutral.dismissOnClick) dismiss()
                                    neutral.onClick()
                                },
                            )
                        }
                        if (negative != null) {
                            SkinnedSecondaryButton(
                                label = negative.label,
                                enabled = negative.enabled,
                                skin = skin,
                                onClick = {
                                    if (negative.dismissOnClick) dismiss()
                                    negative.onClick()
                                },
                            )
                        }
                    }
                }
            }
        }
    }

    @OptIn(ExperimentalLayoutApi::class)
    fun showInput(
        activity: Activity,
        title: String,
        initialValue: String,
        placeholder: String = "",
        maxLength: Int = 80,
        confirmLabel: String = mobileText(R.string.save_file),
        cancelLabel: String = mobileText(R.string.label_cancel),
        icon: ImageVector? = Icons.Outlined.Edit,
        onConfirm: (String) -> Unit,
    ): MobileDialogHandle = showCustom(activity, cancelable = true) { dismiss ->
        val skin = rememberMobileDialogSkin()
        val colors = MaterialTheme.colorScheme
        var value by remember { mutableStateOf(initialValue) }
        val trimmed = value.trim()
        fun submit() {
            if (trimmed.isNotEmpty()) {
                dismiss()
                onConfirm(trimmed)
            }
        }
        SkinnedDialogSurface(skin = skin) {
            Column(Modifier.fillMaxWidth()) {
                SkinnedDialogHeader(title = title, icon = icon, onClose = dismiss, skin = skin)
                Column(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 16.dp)) {
                    OutlinedTextField(
                        value = value,
                        onValueChange = { if (it.length <= maxLength) value = it },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                        shape = skin.cardShape,
                        placeholder = if (placeholder.isNotBlank()) ({ Text(placeholder) }) else null,
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                        keyboardActions = KeyboardActions(onDone = { submit() }),
                        colors = OutlinedTextFieldDefaults.colors(
                            focusedBorderColor = colors.primary,
                            unfocusedBorderColor = colors.outlineVariant,
                            focusedContainerColor = colors.surface.copy(alpha = 0.65f),
                            unfocusedContainerColor = colors.surface.copy(alpha = 0.45f),
                        ),
                    )
                }
                HorizontalDivider(color = colors.outlineVariant.scaleAlpha(0.65f))
                FlowRow(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 12.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    SkinnedSecondaryButton(label = cancelLabel, onClick = dismiss, skin = skin)
                    SkinnedPrimaryButton(label = confirmLabel, enabled = trimmed.isNotEmpty(), onClick = ::submit, skin = skin)
                }
            }
        }
    }
}
