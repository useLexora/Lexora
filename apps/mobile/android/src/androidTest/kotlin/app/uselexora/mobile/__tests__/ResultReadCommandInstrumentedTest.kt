package app.uselexora.mobile

import androidx.test.platform.app.InstrumentationRegistry
import app.uselexora.mobile.protocol.CommandOutbox
import app.uselexora.mobile.protocol.ConversationTarget
import app.uselexora.mobile.storage.LocalStore
import app.uselexora.mobile.ui.ResultReadObservation
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.time.Instant
import java.util.concurrent.ConcurrentLinkedQueue

class ResultReadCommandInstrumentedTest {
    @Test fun productEnvelopeAndReceiptStayBoundToHistoricalAWhenTheLatestIsB() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val schemas = MobileApplication.schemas(context)
        val observed = ResultReadObservation(ConversationTarget("task", "branch"), "9", true, "B", null)
        val requests = ConcurrentLinkedQueue<JSONObject>()
        SyntheticProductService(schemas, listOf("runs.getResultAnchor", observed.method)) { call ->
            when (call.method) {
                "runs.getResultAnchor" -> call.reply(JSONObject().put("messageId", "final-A").put("kind", "final"))
                observed.method -> {
                    requests.add(call.params.getJSONObject("intent"))
                    val receipt = JSONObject().put("method", call.method).put("dataGeneration", call.params.getString("dataGeneration"))
                        .put("commandId", call.params.getString("commandId")).put("decidedAt", Instant.now().toString())
                        .put("decision", "accepted").put("target", observed.target.params()).put("result", JSONObject())
                    call.reply(JSONObject().put("receipt", receipt))
                }
                else -> error("Unexpected method: ${call.method}")
            }
        }.use { service ->
            val client = service.connect(); val partition = client.identity!!.partition
            LocalStore(context).use { store -> try {
                val run = observed.target.params().put("id", "A").put("executionKind", "root").put("purpose", "chat").put("status", "completed")
                val receipt = observed.acknowledgeVisible("A", JSONObject().put("id", "final-A"), run, null, { true }, client::supports, client::callValue) {
                    method, intent -> CommandOutbox(store).submit(client, method, intent)
                }
                assertEquals("accepted", receipt?.getString("decision"))
                val sent = requests.single(); assertEquals("A", sent.getString("resultRunId")); assertEquals("task", sent.getString("conversationId")); assertEquals("9", sent.getString("readRevision")); assertFalse(sent.has("read"))
                assertEquals(receipt.toString(), store.outbox(partition).single().receipt.toString())
            } finally {
                client.close(); store.writableDatabase.delete("outbox", "partition=?", arrayOf(partition))
            } }
        }
    }
}
