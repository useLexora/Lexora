package app.uselexora.mobile.storage

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONObject
import java.util.concurrent.CopyOnWriteArraySet

class TransferStore(context: Context) : SQLiteOpenHelper(context, "lexora-transfers.db", null, 1) {
    companion object {
        val fileLock = Any()
        private val listeners = CopyOnWriteArraySet<(String) -> Unit>()
        fun observe(listener: (String) -> Unit): () -> Unit {
            listeners.add(listener)
            return { listeners.remove(listener) }
        }
    }
    @Synchronized fun all(): List<JSONObject> = readableDatabase.rawQuery("SELECT record FROM transfers ORDER BY rowid DESC", null).use { cursor -> buildList { while (cursor.moveToNext()) add(JSONObject(cursor.getString(0))) } }
    override fun onConfigure(db: SQLiteDatabase) { db.execSQL("PRAGMA synchronous=FULL") }
    override fun onCreate(db: SQLiteDatabase) { db.execSQL("CREATE TABLE transfers(id TEXT PRIMARY KEY, partition TEXT NOT NULL, record TEXT NOT NULL)") }
    override fun onUpgrade(db: SQLiteDatabase, old: Int, new: Int) { error("UNSUPPORTED_STORAGE_VERSION") }
    private fun write(db: SQLiteDatabase, value: JSONObject): String {
        val partition = value.getString("partition")
        db.replaceOrThrow("transfers", null, ContentValues().apply {
            put("id", value.getString("id")); put("partition", partition); put("record", value.toString())
        })
        return partition
    }
    fun save(value: JSONObject) = notifyChanged(synchronized(this) { write(writableDatabase, value) })
    fun saveAll(records: List<JSONObject>) {
        if (records.isEmpty()) return
        val partitions = synchronized(this) {
            val db = writableDatabase
            db.transaction { records.mapTo(mutableSetOf()) { write(db, it) } }
        }
        partitions.forEach(::notifyChanged)
    }
    private fun notifyChanged(partition: String) {
        for (listener in listeners) try { listener(partition) } catch (error: RuntimeException) {
            android.util.Log.w("TransferStore", "Transfer observer failed", error)
        }
    }
    @Synchronized fun get(id: String): JSONObject? = readableDatabase.rawQuery("SELECT record FROM transfers WHERE id=?", arrayOf(id)).use {
        if (it.moveToFirst()) JSONObject(it.getString(0)) else null
    }
    @Synchronized fun list(partition: String): List<JSONObject> = readableDatabase.rawQuery("SELECT record FROM transfers WHERE partition=? ORDER BY rowid DESC", arrayOf(partition)).use { cursor -> buildList { while (cursor.moveToNext()) add(JSONObject(cursor.getString(0))) } }
}
