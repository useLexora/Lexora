package app.uselexora.mobile.ui

import android.graphics.Bitmap
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.GenericShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.preview.PreviewKind
import app.uselexora.mobile.preview.PreviewPolicy
import kotlinx.coroutines.CancellationException

@Composable
internal fun ComposerAttachmentCard(
    item: MobileAttachmentItem, thumbnails: InputThumbnails?, editable: Boolean, open: () -> Unit, remove: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val shape = RoundedCornerShape(8.dp)
    val attention = item.status == AttachmentStatus.Attention
    Box(Modifier.size(56.dp)) {
        Box(
            Modifier.fillMaxSize().clip(shape).background(colors.surfaceContainerHigh)
                .border(1.dp, if (attention) colors.error else colors.outlineVariant, shape)
                .clickable(role = Role.Button, onClick = open)
                .semantics {
                    contentDescription = item.name
                    if (!item.ready) text = AnnotatedString(item.stateLabel)
                }.testTag("attachment-card"),
            contentAlignment = Alignment.Center,
        ) {
            if (PreviewPolicy.kind(item.name, item.mimeType) == PreviewKind.IMAGE) {
                key(item.file, thumbnails) { AttachmentPhoto(item, thumbnails) }
                if (!item.ready) TransferOverlay(item)
            } else {
                FileTile(item, remember(item.name) { attachmentCard(item.name) })
            }
        }
        if (item.canRemove) {
            val label = mobileText(R.string.mobile_remove_attachment, item.name)
            Box(
                Modifier.align(Alignment.TopEnd).offset(x = 6.dp, y = (-6).dp).size(24.dp)
                    .clickable(enabled = editable, role = Role.Button, onClick = remove)
                    .semantics { contentDescription = label },
                contentAlignment = Alignment.Center,
            ) {
                Icon(Icons.Outlined.Close, null, Modifier.size(17.dp).background(colors.onSurface, CircleShape)
                    .padding(2.dp), tint = colors.surface)
            }
        }
    }
}

@Composable
private fun AttachmentPhoto(item: MobileAttachmentItem, thumbnails: InputThumbnails?) {
    val file = item.file
    val bitmap by produceState<Bitmap?>(null) {
        if (file != null && file.size in 1..THUMBNAIL_SOURCE_LIMIT && thumbnails != null) {
            value = try { thumbnails.load(file) } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) { null }
        }
    }
    val image = bitmap
    if (image == null) Icon(Icons.Outlined.Image, null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
    else Image(image.asImageBitmap(), null, Modifier.fillMaxSize().testTag("attachment-thumbnail"), contentScale = ContentScale.Crop)
}

private val FoldedPage = GenericShape { size, _ ->
    val fold = size.width * .3f
    lineTo(size.width - fold, 0f)
    lineTo(size.width, fold)
    lineTo(size.width, size.height)
    lineTo(0f, size.height)
    close()
}

@Composable
private fun FileTile(item: MobileAttachmentItem, card: AttachmentCard) {
    val colors = MaterialTheme.colorScheme
    val dark = LocalMobileDarkTheme.current
    val palette = MobileTheme.palette(LocalContext.current, dark)
    val (ink, tint) = when (card.tone) {
        AttachmentTone.Pdf -> colors.error to colors.errorContainer
        AttachmentTone.Sheet -> colors.secondary to colors.secondaryContainer
        AttachmentTone.Document -> colors.primary to MobileTheme.color(palette, "accent-surface")
        AttachmentTone.Slides -> colors.tertiary to colors.tertiaryContainer
        AttachmentTone.Other -> colors.onSurfaceVariant to colors.surfaceVariant
    }
    val lettering = if (card.tone == AttachmentTone.Document) colors.onPrimary else if (dark) colors.background else colors.surfaceContainerHigh
    Column(Modifier.fillMaxSize().clearAndSetSemantics { }, horizontalAlignment = Alignment.CenterHorizontally) {
        Box(Modifier.fillMaxWidth().weight(1f).background(tint), contentAlignment = Alignment.Center) {
            if (!item.ready) {
                TransferOverlay(item)
            } else {
                Box(Modifier.size(26.dp, 28.dp).clip(FoldedPage).clip(RoundedCornerShape(3.dp)).background(ink)) {
                    Spacer(Modifier.align(Alignment.TopEnd).size(8.dp).background(lettering.copy(alpha = .45f), RoundedCornerShape(bottomStart = 3.dp)))
                    Text(card.format, Modifier.align(Alignment.Center).padding(top = 4.dp), color = lettering,
                        fontSize = with(LocalDensity.current) { (if (card.format.length > 4) 7.dp else 8.5.dp).toSp() },
                        fontWeight = FontWeight.Bold, maxLines = 1, softWrap = false)
                }
            }
        }
        Text(card.title, Modifier.padding(horizontal = 3.dp, vertical = 2.dp), color = colors.onSurface,
            fontSize = 11.sp, lineHeight = 14.sp, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
    }
}

@Composable
private fun TransferOverlay(item: MobileAttachmentItem) {
    val colors = MaterialTheme.colorScheme
    Box(Modifier.size(32.dp).background(colors.surface.copy(alpha = .94f), CircleShape).clearAndSetSemantics { }, contentAlignment = Alignment.Center) {
        when (item.status) {
            AttachmentStatus.Busy -> {
                val progress = item.progress
                if (progress == null) CircularProgressIndicator(Modifier.size(26.dp), strokeWidth = 2.dp)
                else CircularProgressIndicator(progress = { progress }, modifier = Modifier.size(26.dp), strokeWidth = 2.dp, trackColor = colors.outlineVariant)
            }
            AttachmentStatus.Waiting -> Icon(Icons.Outlined.Schedule, null, tint = colors.onSurfaceVariant)
            AttachmentStatus.Attention -> Icon(if (item.retry != null) Icons.Outlined.Refresh else Icons.Outlined.ErrorOutline, null, tint = colors.error)
            AttachmentStatus.Ready -> Unit
        }
    }
}
