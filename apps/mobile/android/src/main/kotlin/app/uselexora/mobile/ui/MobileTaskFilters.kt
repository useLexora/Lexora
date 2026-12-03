package app.uselexora.mobile.ui

import app.uselexora.mobile.i18n.mobileText
import app.uselexora.mobile.R
import org.json.JSONObject

internal fun taskFilterTitle(filter: MobileTaskFilter): String = when (filter) {
    MobileTaskFilter.All -> mobileText(R.string.label_all_tasks)
    MobileTaskFilter.Approvals -> mobileText(R.string.label_tasks_awaiting_approval)
    MobileTaskFilter.Questions -> mobileText(R.string.label_tasks_awaiting_answers)
    MobileTaskFilter.Unread -> mobileText(R.string.label_unread_tasks)
    MobileTaskFilter.Marked -> mobileText(R.string.label_marked)
}

internal data class WorkbenchCounts(val all: Int, val approvals: Int, val questions: Int, val unread: Int, val marked: Int) {
    operator fun get(filter: MobileTaskFilter) = when (filter) {
        MobileTaskFilter.All -> all
        MobileTaskFilter.Approvals -> approvals
        MobileTaskFilter.Questions -> questions
        MobileTaskFilter.Unread -> unread
        MobileTaskFilter.Marked -> marked
    }
    companion object {
        fun from(item: JSONObject, spaceId: String?): WorkbenchCounts? {
            if (when (spaceId) {
                null -> item.has("spaceId")
                "" -> !item.has("spaceId") || !item.isNull("spaceId")
                else -> item.opt("spaceId") != spaceId
            }) return null
            return WorkbenchCounts(item.getInt("all"), item.getInt("approvals"), item.getInt("questions"), item.getInt("unread"), item.getInt("marked"))
        }
    }
}
