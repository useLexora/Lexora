package app.uselexora.mobile.preview

import android.graphics.Bitmap
import android.text.format.Formatter
import android.widget.FrameLayout
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.view.ViewCompat
import kotlinx.coroutines.launch
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.ui.HeaderAction
import app.uselexora.mobile.ui.MobileMessageHost
import app.uselexora.mobile.ui.SkinnedAlertDialog
import app.uselexora.mobile.ui.rememberMobileDialogSkin
import androidx.compose.foundation.BorderStroke

@OptIn(ExperimentalComposeUiApi::class)
@Composable
internal fun PreviewScreen(
    info: PreviewInfo?, kind: PreviewKind, content: FrameLayout, image: Bitmap?, gallery: PreviewGallery?, toggleChrome: () -> Unit,
    originalAvailable: Boolean, originalProgress: Int?, loadOriginal: () -> Unit,
    loading: Boolean, error: String?, notice: String?, empty: Boolean,
    page: Int, pageCount: Int, chromeVisible: Boolean, canFollowup: Boolean,
    feedback: String?, feedbackShown: (String) -> Unit,
    back: () -> Unit, retry: () -> Unit, navigate: (Int) -> Unit,
    save: () -> Unit, share: () -> Unit, openWith: () -> Unit, followup: () -> Unit,
) {
    val pager = if (gallery != null && pageCount > 1) rememberPagerState(initialPage = page) { pageCount } else null
    val scope = rememberCoroutineScope()
    if (pager != null) LaunchedEffect(pager.settledPage) {
        if (pager.settledPage != page) navigate(pager.settledPage)
    }
    val settled = pager == null || !pager.isScrollInProgress && pager.settledPage == page
    val photo = kind == PreviewKind.IMAGE
    val canAct = info != null && settled && originalProgress == null
    val showActions = originalAvailable || image != null || loading && gallery?.pages?.containsKey(page) == true
    var menu by remember(page) { mutableStateOf(false) }
    var information by remember(page) { mutableStateOf(false) }
    val snackbar = remember { SnackbarHostState() }
    LaunchedEffect(feedback) {
        feedback?.let { snackbar.showSnackbar(it); feedbackShown(it) }
    }
    Surface(Modifier.fillMaxSize().semantics { testTagsAsResourceId = true }, color = MaterialTheme.colorScheme.background) {
        Box(Modifier.fillMaxSize().safeDrawingPadding()) {
            Column(Modifier.fillMaxSize()) {
                Box(Modifier.fillMaxWidth().height(64.dp)) {
                    if (chromeVisible) Row(
                        Modifier.fillMaxSize().padding(horizontal = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        HeaderAction(mobileText(R.string.label_back), Icons.AutoMirrored.Outlined.ArrowBack, action = back)
                        Box(Modifier.weight(1f).heightIn(min = 48.dp).clickable(enabled = canAct, role = Role.Button) { information = true }.padding(horizontal = 8.dp),
                            contentAlignment = if (pager != null) Alignment.Center else Alignment.CenterStart) {
                            if (pager != null) Text("${page + 1} / $pageCount", Modifier.testTag("preview-page").semantics { liveRegion = LiveRegionMode.Polite },
                                style = MaterialTheme.typography.titleMedium, maxLines = 1)
                            else Text(info?.name.orEmpty(), Modifier.testTag("preview-title"), style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                        Box(Modifier.size(48.dp)) {
                            if (showActions) HeaderAction(mobileText(R.string.more_options), Icons.Outlined.MoreHoriz, Modifier.testTag("preview-more")) { if (canAct) menu = true }
                            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }, containerColor = MaterialTheme.colorScheme.surfaceContainerHigh) {
                                DropdownMenuItem(text = { Text(mobileText(R.string.save_file)) }, leadingIcon = { Icon(Icons.Outlined.FileDownload, null) }, onClick = { menu = false; save() })
                                DropdownMenuItem(text = { Text(mobileText(R.string.share_file)) }, leadingIcon = { Icon(Icons.Outlined.Share, null) }, onClick = { menu = false; share() })
                                DropdownMenuItem(text = { Text(mobileText(R.string.open_other_app)) }, leadingIcon = { Icon(Icons.Outlined.OpenInNew, null) }, onClick = { menu = false; openWith() })
                                if (photo && canFollowup) DropdownMenuItem(
                                    text = { Text(mobileText(R.string.file_followup)) }, leadingIcon = { Icon(Icons.Outlined.Edit, null) },
                                    modifier = Modifier.testTag("preview-followup"), onClick = { menu = false; if (canAct) followup() },
                                )
                                DropdownMenuItem(text = { Text(mobileText(R.string.preview_file_info)) }, leadingIcon = { Icon(Icons.Outlined.Info, null) }, onClick = { menu = false; information = true })
                            }
                        }
                    }
                }
                if (notice != null) Text(
                    notice, Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 8.dp).semantics { liveRegion = LiveRegionMode.Polite },
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Box(Modifier.weight(1f).fillMaxWidth().then(if (!loading && originalProgress == null && error == null && settled) Modifier.testTag("preview-ready") else Modifier)) {
                    if (pager != null && gallery != null) {
                        HorizontalPager(state = pager, modifier = Modifier.fillMaxSize(), pageSpacing = 12.dp) { index ->
                            val cached = gallery.pages[index]?.bitmap
                            when {
                                index == page && image != null && info != null ->
                                    PreviewPhoto(image, info.name, toggleChrome, index, pageCount) { target ->
                                        scope.launch { pager.animateScrollToPage(target) }
                                    }
                                cached != null && (index != page || error == null) ->
                                    Image(cached.asImageBitmap(), null, Modifier.fillMaxSize())
                                index == page -> PreviewStatus(loading, error, retry)
                                else -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                    Icon(Icons.Outlined.Image, null, Modifier.size(36.dp), tint = MaterialTheme.colorScheme.outlineVariant)
                                }
                            }
                        }
                    } else if (kind == PreviewKind.IMAGE) {
                        if (image != null && info != null) PreviewPhoto(image, info.name, toggleChrome)
                    } else AndroidView(factory = { content }, modifier = Modifier.fillMaxSize().padding(horizontal = if (kind == PreviewKind.TEXT) 0.dp else 12.dp))
                    if (pager == null && (loading || error != null || empty)) PreviewStatus(loading, error, retry)
                    if (photo) MobileMessageHost(snackbar, Modifier.align(Alignment.BottomCenter).padding(12.dp))
                }
                if (kind == PreviewKind.PDF) Row(
                    Modifier.fillMaxWidth().padding(top = 4.dp), horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically,
                ) {
                    IconButton(onClick = { navigate(page - 1) }, enabled = !loading && page > 0, modifier = Modifier.size(48.dp).testTag("preview-previous")) {
                        Icon(Icons.AutoMirrored.Outlined.KeyboardArrowLeft, mobileText(R.string.previous_page))
                    }
                    Text("${page + 1} / $pageCount", Modifier.padding(horizontal = 20.dp).testTag("preview-page"), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    IconButton(onClick = { navigate(page + 1) }, enabled = !loading && page + 1 < pageCount, modifier = Modifier.size(48.dp).testTag("preview-next")) {
                        Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, mobileText(R.string.next_page))
                    }
                }
                if (photo && gallery != null) Box(Modifier.fillMaxWidth().heightIn(min = 72.dp).padding(12.dp), contentAlignment = Alignment.Center) {
                    if (chromeVisible && info != null && (originalProgress != null || !originalAvailable && !loading)) {
                        FilledTonalButton(onClick = loadOriginal, enabled = canAct, modifier = Modifier.heightIn(min = 48.dp).testTag("preview-original"),
                            contentPadding = PaddingValues(horizontal = 24.dp, vertical = 12.dp)) {
                            if (originalProgress != null) {
                                if (originalProgress == 0 || originalProgress == 100) CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                                else CircularProgressIndicator(progress = { originalProgress / 100f }, modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
                                Spacer(Modifier.width(8.dp))
                            }
                            Text(mobileText(R.string.preview_original, Formatter.formatFileSize(LocalContext.current, info.size)))
                        }
                    }
                } else if (!photo && canFollowup) Box(Modifier.fillMaxWidth().heightIn(min = 72.dp).padding(12.dp), contentAlignment = Alignment.Center) {
                    if (chromeVisible && showActions) FilledTonalButton(onClick = { if (canAct) followup() }, modifier = Modifier.heightIn(min = 48.dp).testTag("preview-followup"), contentPadding = PaddingValues(horizontal = 24.dp, vertical = 12.dp)) {
                        Icon(Icons.Outlined.Edit, null, Modifier.size(18.dp))
                        Spacer(Modifier.width(8.dp))
                        Text(mobileText(R.string.file_followup))
                    }
                }
            }
            if (!photo) MobileMessageHost(snackbar, Modifier.align(Alignment.BottomCenter).padding(12.dp))
        }
    }
    if (information && info != null) {
        val skin = rememberMobileDialogSkin()
        val colors = MaterialTheme.colorScheme
        SkinnedAlertDialog(
            onDismissRequest = { information = false },
            title = mobileText(R.string.preview_file_info),
            icon = Icons.Outlined.Info,
            confirmLabel = mobileText(R.string.review_close),
            onConfirm = { information = false },
        ) {
            SelectionContainer {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Surface(
                        modifier = Modifier.fillMaxWidth(),
                        shape = skin.cardShape,
                        color = colors.surface.copy(alpha = colors.surface.alpha * 0.78f),
                        border = BorderStroke(1.dp, colors.outlineVariant),
                    ) {
                        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(info.name, style = MaterialTheme.typography.titleSmall, color = colors.onSurface)
                            Text(Formatter.formatFileSize(LocalContext.current, info.size), style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant)
                            if (info.mime.isNotBlank()) Text(info.mime, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun PreviewStatus(loading: Boolean, error: String?, retry: () -> Unit) {
    Column(
        Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).padding(28.dp).semantics { liveRegion = LiveRegionMode.Polite },
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(16.dp, Alignment.CenterVertically),
    ) {
        if (loading) CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 2.dp)
        else Icon(Icons.Outlined.InsertDriveFile, null, Modifier.size(32.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(error ?: mobileText(if (loading) R.string.opening_file else R.string.preview_empty_text), style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
        if (error != null) TextButton(onClick = retry, modifier = Modifier.testTag("preview-retry")) { Text(mobileText(R.string.label_retry)) }
    }
}

@Composable
private fun PreviewPhoto(
    image: Bitmap, name: String, toggleChrome: () -> Unit,
    index: Int = 0, count: Int = 1, navigate: (Int) -> Unit = {},
) {
    key(index) {
        AndroidView(
            modifier = Modifier.fillMaxSize(),
            update = { it.replaceImage(image) },
            factory = { context ->
                ZoomImageView(context).apply {
                    id = PreviewActivity.IMAGE_ID
                    contentDescription = name
                    display(image)
                    setOnClickListener { toggleChrome() }
                    if (index > 0) ViewCompat.addAccessibilityAction(this, mobileText(R.string.previous_image)) { _, _ -> navigate(index - 1); true }
                    if (index + 1 < count) ViewCompat.addAccessibilityAction(this, mobileText(R.string.next_image)) { _, _ -> navigate(index + 1); true }
                }
            },
        )
    }
}
