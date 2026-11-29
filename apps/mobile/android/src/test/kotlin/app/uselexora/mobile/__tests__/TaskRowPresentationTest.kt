package app.uselexora.mobile

import app.uselexora.mobile.ui.taskPreviewLine
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class TaskRowPresentationTest {
    @Test fun previewShowsLinkLabelsAndKeepsLiteralCodeAndIdentifiers() {
        assertEquals("PR #718 · **/*.kt · last_run", taskPreviewLine("[**PR #718**](https://example.org/pr_(718)) · `**/*.kt` · last_run"))
        assertEquals("不是 默认目录", taskPreviewLine("**不是**\n默认目录"))
        assertEquals("图示", taskPreviewLine("![图示](https://example.org/figure)"))
        assertNull(taskPreviewLine(" \n "))
    }
}
