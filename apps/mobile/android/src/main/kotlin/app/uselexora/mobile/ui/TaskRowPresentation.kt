package app.uselexora.mobile.ui

import app.uselexora.mobile.R
import app.uselexora.mobile.i18n.mobileText
import org.intellij.markdown.MarkdownElementTypes as Element
import org.intellij.markdown.MarkdownTokenTypes as Token
import org.intellij.markdown.ast.ASTNode
import org.intellij.markdown.flavours.gfm.GFMElementTypes
import org.intellij.markdown.flavours.gfm.GFMFlavourDescriptor
import org.intellij.markdown.flavours.gfm.GFMTokenTypes
import org.intellij.markdown.parser.MarkdownParser
import org.json.JSONObject

internal enum class TaskRowState(val priority: Int) {
    ApprovalAndAnswer(0), Approval(0), Answer(0), Running(1), Failed(2), Stopped(2), Idle(2),
}

internal fun taskRowState(task: JSONObject): TaskRowState {
    val activity = task.optString("activity")
    val answer = activity == "awaiting_answer" || task.optInt("pendingQuestionCount") > 0
    return when {
        activity == "awaiting_approval" -> if (answer) TaskRowState.ApprovalAndAnswer else TaskRowState.Approval
        answer -> TaskRowState.Answer
        activity == "running" -> TaskRowState.Running
        task.optString("lastRunStatus") == "failed" -> TaskRowState.Failed
        task.optString("lastRunStatus") == "cancelled" -> TaskRowState.Stopped
        else -> TaskRowState.Idle
    }
}

internal fun TaskRowState.subtitle(preview: String?): String? = when (this) {
    TaskRowState.ApprovalAndAnswer -> "${mobileText(R.string.task_pending_approval)} · ${mobileText(R.string.task_pending_answer)}"
    TaskRowState.Approval -> mobileText(R.string.task_pending_approval)
    TaskRowState.Answer -> mobileText(R.string.task_pending_answer)
    TaskRowState.Failed -> mobileText(R.string.task_last_run_failed)
    TaskRowState.Stopped -> mobileText(R.string.task_last_run_stopped)
    TaskRowState.Running, TaskRowState.Idle -> taskPreviewLine(preview)
}

private val previewWhitespace = Regex("\\s+")
private val previewFlavour = GFMFlavourDescriptor()

private fun StringBuilder.appendPreview(node: ASTNode, source: String) {
    when (node.type) {
        Element.IMAGE -> node.children.lastOrNull()?.let { appendPreview(it, source) }
        Element.INLINE_LINK, Element.FULL_REFERENCE_LINK -> node.children.firstOrNull { it.type == Element.LINK_TEXT }?.let { appendPreview(it, source) }
        Element.LINK_TEXT -> node.children.drop(1).dropLast(1).forEach { appendPreview(it, source) }
        Element.CODE_SPAN -> append(source, node.children.first().endOffset, node.children.last().startOffset)
        Element.EMPH, Element.STRONG, GFMElementTypes.STRIKETHROUGH -> node.children.filterNot { it.type == Token.EMPH || it.type == GFMTokenTypes.TILDE }.forEach { appendPreview(it, source) }
        Token.ATX_HEADER, Token.LIST_BULLET, Token.BLOCK_QUOTE, Token.CODE_FENCE_START, Token.CODE_FENCE_END, Token.FENCE_LANG -> Unit
        else -> if (node.children.isEmpty()) append(source, node.startOffset, node.endOffset) else node.children.forEach { appendPreview(it, source) }
    }
}

internal fun taskPreviewLine(text: String?): String? {
    if (text.isNullOrBlank()) return null
    val tree = MarkdownParser(previewFlavour).buildMarkdownTreeFromString(text)
    return buildString { appendPreview(tree, text) }.replace(previewWhitespace, " ").trim().ifEmpty { null }
}
