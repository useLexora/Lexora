package app.uselexora.mobile.ui

import android.app.Activity
import android.text.format.Formatter
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileQuantity
import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.preview.PreviewPolicy
import app.uselexora.mobile.session.MobileOperationFailure
import app.uselexora.mobile.storage.LocalFiles

class LocalFilesPanel(
    private val activity: Activity,
    private val files: LocalFiles,
    private val work: (() -> Unit) -> Unit,
    private val ui: (() -> Unit) -> Unit,
    private val open: (LocalFiles.Entry, Int) -> Unit,
) {
    fun show(partition: String): Unit = work {
        val entries = files.list()
        val temporary = files.temporary()
        val capacity = files.capacity()
        val rows = buildList<Pair<String, LocalFiles.Entry?>> {
            listOf(true, false).forEach { current ->
                val group = entries.filter { (it.record.getString("partition") == partition) == current }
                if (group.isNotEmpty()) {
                    add(mobileText(if (current) R.string.mobile_current_connection else R.string.mobile_other_connection) to null)
                    group.forEach { add(it.name to it) }
                }
            }
        }
        ui {
            val listItems = rows.map { (title, entry) ->
                if (entry == null) {
                    MobileDialogListItem(title = title, isHeader = true)
                } else {
                    val statusLabel = when {
                        entry.previewOnly && entry.complete -> mobileText(R.string.preview_cache_label)
                        entry.download && entry.complete -> mobileText(R.string.mobile_downloaded)
                        entry.download -> mobileText(R.string.mobile_download_incomplete)
                        entry.removable -> mobileText(R.string.mobile_upload_finished)
                        else -> mobileText(R.string.mobile_upload_awaiting_confirmation)
                    }
                    val sourceLabel = if (entry.record.getString("partition") == partition) {
                        mobileText(R.string.mobile_current_connection)
                    } else {
                        mobileText(R.string.mobile_other_connection)
                    }
                    val icon = when {
                        entry.mime.startsWith("image/") -> Icons.Outlined.Image
                        entry.mime == "application/pdf" -> Icons.Outlined.PictureAsPdf
                        else -> Icons.Outlined.InsertDriveFile
                    }
                    MobileDialogListItem(
                        title = title,
                        subtitle = "${Formatter.formatShortFileSize(activity, entry.file.length())} · $statusLabel · $sourceLabel",
                        icon = icon,
                    )
                }
            }
            val cleanupAction = if (temporary.isNotEmpty()) {
                MobileDialogAction(mobileText(R.string.mobile_clean_up_temporary_files)) {
                    MobileDialog.showMessage(
                        activity = activity,
                        title = mobileQuantity(R.plurals.mobile_remove_leftover_temporary_files, temporary.size),
                        message = mobileText(
                            R.string.mobile_total_these_files_are_over_24_hours_old_and,
                            Formatter.formatShortFileSize(activity, temporary.sumOf { it.bytes }),
                        ),
                        icon = Icons.Outlined.CleaningServices,
                        negative = MobileDialogAction(mobileText(R.string.label_cancel)),
                        positive = MobileDialogAction(mobileText(R.string.mobile_clean_up), destructive = true) {
                            work {
                                val removed = files.removeTemporary(temporary)
                                ui {
                                    MobileDialog.showMessage(
                                        activity = activity,
                                        message = mobileQuantity(R.plurals.mobile_removed_files_files_that_changed_during_cleanup_were_kept, removed),
                                        icon = Icons.Outlined.CheckCircle,
                                        positive = MobileDialogAction(mobileText(R.string.mobile_view_files)) { show(partition) },
                                    )
                                }
                            }
                        },
                    )
                }
            } else null

            MobileDialog.showList(
                activity = activity,
                title = mobileText(R.string.mobile_phone_files_256_mib, Formatter.formatShortFileSize(activity, capacity.used)),
                icon = Icons.Outlined.FolderOpen,
                items = listItems,
                emptyMessage = mobileText(R.string.mobile_no_downloaded_files_or_upload_copies_inputs_and_send),
                negative = MobileDialogAction(mobileText(R.string.review_close)),
                neutral = cleanupAction,
                onSelect = { index -> rows[index].second?.let { actions(it, partition) } },
            )
        }
    }

    private fun actions(entry: LocalFiles.Entry, partition: String) {
        val actions = mutableListOf<Int>()
        if (entry.complete) {
            if (PreviewPolicy.kind(entry.name, entry.mime) != null) actions.add(R.string.preview_action)
            actions.addAll(listOf(R.string.save_to_files, R.string.share_file_title))
        }
        if (entry.removable) actions.add(R.string.mobile_remove_phone_copy)
        if (actions.isEmpty()) {
            MobileDialog.showMessage(
                activity = activity,
                title = entry.name,
                message = mobileText(R.string.mobile_the_upload_or_command_is_still_unconfirmed_so_this),
                icon = Icons.Outlined.InsertDriveFile,
                negative = MobileDialogAction(mobileText(R.string.review_close)),
            )
            return
        }
        val items = actions.map { actionId ->
            MobileDialogListItem(
                title = mobileText(actionId),
                icon = when (actionId) {
                    R.string.preview_action -> Icons.Outlined.Visibility
                    R.string.save_to_files -> Icons.Outlined.SaveAlt
                    R.string.share_file_title -> Icons.Outlined.Share
                    else -> Icons.Outlined.DeleteOutline
                },
            )
        }
        MobileDialog.showList(
            activity = activity,
            title = entry.name,
            icon = Icons.Outlined.InsertDriveFile,
            items = items,
            negative = MobileDialogAction(mobileText(R.string.review_close)),
            onSelect = { index ->
                val chosen = actions[index]
                if (entry.previewOnly && chosen !in setOf(R.string.preview_action, R.string.mobile_remove_phone_copy)) {
                    work {
                        files.retain(entry.file)
                        ui { open(entry, chosen) }
                    }
                } else if (chosen != R.string.mobile_remove_phone_copy) {
                    open(entry, chosen)
                } else {
                    MobileDialog.showMessage(
                        activity = activity,
                        title = mobileText(R.string.mobile_remove_this_phone_copy),
                        message = mobileText(R.string.mobile_only_the_app_s_copy_of_will_be_removed, entry.name),
                        icon = Icons.Outlined.DeleteOutline,
                        negative = MobileDialogAction(mobileText(R.string.label_cancel)),
                        positive = MobileDialogAction(mobileText(R.string.mobile_clean_up), destructive = true) {
                            work {
                                try {
                                    files.remove(entry.record)
                                    show(partition)
                                } catch (error: Exception) {
                                    ui {
                                        MobileDialog.showMessage(
                                            activity = activity,
                                            title = entry.name,
                                            message = MobileFailurePresentation.message(MobileOperationFailure.from(error)),
                                            icon = Icons.Outlined.ErrorOutline,
                                            negative = MobileDialogAction(mobileText(R.string.review_close)),
                                            positive = MobileDialogAction(mobileText(R.string.mobile_view_files)) { show(partition) },
                                        )
                                    }
                                }
                            }
                        },
                    )
                }
            },
        )
    }
}
