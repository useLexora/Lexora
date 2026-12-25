//! Session tree SQL runs on the application's existing SQLite connection.
//! A second SQLite library or connection would lose connection-local triggers,
//! in-memory profiles and the host's isolation after uncertain commits.
//! The host owns BEGIN / COMMIT / ROLLBACK. Rust owns the prepared operations,
//! ownership checks and the compare-and-append protocol inside that boundary.
use napi::{
    Env, Error, JsString, Result, Unknown,
    bindgen_prelude::{FnArgs, Function, JsObjectValue, JsValuesTupleIntoVec, Object},
};
use napi_derive::napi;

const BINDING: &str = "
    FROM session_trees AS t
    JOIN execution_thread_bindings AS b ON b.thread_id = t.thread_id AND b.session_file = t.session_file
    JOIN execution_threads AS et ON et.id = t.thread_id AND et.conversation_id = t.conversation_id
    WHERE t.session_file = ? AND t.entry_count = ? AND b.root_entry_id = coalesce(?, b.root_entry_id)";

const LOAD: &str = "
    SELECT t.conversation_id = ? AND (
      ? IS NULL OR t.thread_id = ? OR
      (t.thread_id IS NULL AND EXISTS (
        SELECT 1 FROM execution_threads WHERE id = ? AND conversation_id = t.conversation_id
      ))
    ) AS allowed, (
      SELECT CASE WHEN count(*) = t.entry_count AND coalesce(max(seq), 0) = t.entry_count
        THEN CAST(concat('[', t.header_json, CASE WHEN t.entry_count > 0 THEN ',' END,
                         group_concat(entry_json), ']') AS BLOB) END
      FROM (SELECT seq, entry_json FROM session_entries
            WHERE session_file = t.session_file ORDER BY seq)
    ) AS records
    FROM session_trees AS t WHERE session_file = ?";

#[napi(string_enum = "lowercase")]
pub enum SessionStoreOperation {
    Read,
    Create,
    Single,
    Batch,
    Checkpoint,
}

// Bind to the original guarded StatementSync methods once. All handles remain
// ordinary JS references in the database's own environment, not process statics.
#[napi]
pub fn prepare_session_store<'a>(
    env: Env,
    prepare: Function<'a, String, Object<'a>>,
    utf8: bool,
    operation: Option<SessionStoreOperation>,
) -> Result<Object<'a>> {
    use SessionStoreOperation::*;

    let mut statements = Object::new(&env)?;
    let mut add = |key: &str, method: &str, sql: &str| -> Result<()> {
        let stmt = prepare.call(sql.to_owned())?;
        let op: Function = stmt.get_named_property(method)?;
        statements.set_named_property(key, op.bind(stmt)?)
    };
    // A host using the original two-argument API needs the complete set.
    if matches!(operation, None | Some(Read)) {
        // BLOB preserves the database's native encoding. Ask SQLite to convert
        // UTF-16 databases to text before supplying bytes to the journal.
        add(
            "load",
            "get",
            &LOAD.replace("AS BLOB", if utf8 { "AS BLOB" } else { "AS TEXT" }),
        )?;
    }
    if matches!(operation, None | Some(Create)) {
        add(
            "owner",
            "get",
            "SELECT 1 FROM execution_threads WHERE id = ? AND conversation_id = ?",
        )?;
        add("create", "run", "
            INSERT INTO session_trees (session_file, conversation_id, thread_id, header_json, migrated_from)
            VALUES (?, ?, ?, ?, ?)")?;
        add(
            "bind",
            "run",
            "
            INSERT INTO execution_thread_bindings (thread_id, session_file, root_entry_id)
            SELECT ?, session_file, ? FROM session_entries
            WHERE session_file = ? AND json_extract(entry_json, '$.id') = ? LIMIT 1",
        )?;
    }
    if matches!(operation, None | Some(Single)) {
        add(
            "single",
            "run",
            &format!(
                "
            INSERT INTO session_entries (session_file, seq, entry_json)
            SELECT t.session_file, t.entry_count + 1, ? {BINDING}"
            ),
        )?;
        add(
            "advanceOne",
            "run",
            "
            UPDATE session_trees SET entry_count = entry_count + 1
            WHERE session_file = ? AND entry_count = ?",
        )?;
    }
    if matches!(operation, None | Some(Batch | Checkpoint)) {
        add(
            "check",
            "get",
            &format!("SELECT t.thread_id, t.conversation_id {BINDING}"),
        )?;
    }
    if matches!(operation, None | Some(Create | Batch | Checkpoint)) {
        add(
            "batch",
            "run",
            "
            INSERT INTO session_entries (session_file, seq, entry_json)
            SELECT ?, ? + key + 1, CASE WHEN type = 'object' THEN value END
            FROM json_each(?) WHERE typeof(key) = 'integer'",
        )?;
        add(
            "advance",
            "run",
            "
            UPDATE session_trees SET entry_count = entry_count + ?
            WHERE session_file = ? AND entry_count = ? AND json_array_length(?) = ?",
        )?;
    }
    if matches!(operation, None | Some(Checkpoint)) {
        add(
            "cursor",
            "run",
            "
            INSERT INTO actor_public_cursors (thread_id, branch_id, public_sequence, context_entry_id)
            SELECT ?, b.id, ?, coalesce(?, json_extract(?, '$[0].id'))
            FROM conversation_branches b WHERE b.id = ? AND b.conversation_id = ?
            ON CONFLICT(thread_id, branch_id) DO UPDATE SET
              public_sequence = excluded.public_sequence, context_entry_id = excluded.context_entry_id",
        )?;
    }
    statements.freeze()?;
    Ok(statements)
}

fn mismatch(reason: &str) -> Error {
    Error::from_reason(format!("LEXORA_SESSION_OWNER:{reason}"))
}

fn unavailable(reason: &str) -> Error {
    Error::from_reason(format!("LEXORA_SESSION_STORAGE:{reason}"))
}

struct Statements<'a>(Object<'a>);

impl<'a> Statements<'a> {
    fn get<T>(&self, key: &str, args: T) -> Result<Option<Object<'a>>>
    where
        FnArgs<T>: JsValuesTupleIntoVec,
    {
        let stmt: Function<FnArgs<T>, Option<Object<'a>>> = self.0.get_named_property(key)?;
        stmt.call(args.into())
    }

    fn run<T>(&self, key: &str, args: T) -> Result<u32>
    where
        FnArgs<T>: JsValuesTupleIntoVec,
    {
        let stmt: Function<FnArgs<T>, Object> = self.0.get_named_property(key)?;
        stmt.call(args.into())?.get_named_property("changes")
    }

    fn batch(&self, locator: JsString, entries: JsString, count: u32) -> Result<()> {
        let changes = self.run("batch", (locator, count, entries))?;
        if changes == 0 {
            return Err(unavailable("Empty session batch"));
        }
        // A trigger using RAISE(IGNORE) must not publish a partial batch.
        if self.run("advance", (changes, locator, count, entries, changes))? != 1 {
            return Err(unavailable("Incomplete session batch"));
        }
        Ok(())
    }
}

#[napi]
pub fn read_session_tree<'a>(
    statements: Object<'a>,
    conversation: JsString<'a>,
    thread: Option<JsString<'a>>,
    locator: JsString<'a>,
) -> Result<Option<Unknown<'a>>> {
    let Some(row) =
        Statements(statements).get("load", (conversation, thread, thread, thread, locator))?
    else {
        return Ok(None);
    };
    if row.get_named_property::<Option<u32>>("allowed")? != Some(1) {
        return Err(mismatch("Session tree belongs to a different thread"));
    }
    let records: Option<Unknown> = row.get_named_property("records")?;
    records
        .map(Some)
        .ok_or_else(|| unavailable("Incomplete session tree"))
}

#[napi(object)]
pub struct SessionSeed<'a> {
    pub locator: JsString<'a>,
    pub conversation_id: JsString<'a>,
    pub thread_id: Option<JsString<'a>>,
    pub header: JsString<'a>,
    pub entries: Option<JsString<'a>>,
    pub root_id: Option<JsString<'a>>,
    pub migrated_from: Option<JsString<'a>>,
}

#[napi]
pub fn insert_session_tree(statements: Object, seed: SessionSeed) -> Result<()> {
    let db = Statements(statements);
    let SessionSeed {
        locator,
        conversation_id,
        thread_id,
        header,
        entries,
        root_id,
        migrated_from,
    } = seed;
    // Migrations run before bindings are complete and may import shared trees.
    if root_id.is_some() && db.get("owner", (thread_id, conversation_id))?.is_none() {
        return Err(mismatch(
            "Session thread belongs to a different conversation",
        ));
    }
    if db.run(
        "create",
        (locator, conversation_id, thread_id, header, migrated_from),
    )? != 1
    {
        return Err(unavailable("Missing session tree"));
    }
    if let Some(entries) = entries {
        db.batch(locator, entries, 0)?;
    }
    if let Some(root) = root_id
        && db.run("bind", (thread_id, root, locator, root))? != 1
    {
        return Err(unavailable("Missing session root or binding"));
    }
    Ok(())
}

#[napi(object)]
pub struct SessionCursor<'a> {
    pub branch_id: JsString<'a>,
    pub sequence: f64,
    pub existing_id: Option<JsString<'a>>,
}

#[napi]
pub fn append_session_tree(
    statements: Object,
    locator: JsString,
    entries: JsString,
    count: u32,
    root: Option<JsString>,
    single: bool,
    cursor: Option<SessionCursor>,
) -> Result<()> {
    let db = Statements(statements);
    let stale = || unavailable("Stale or detached session tree");
    if single {
        if cursor.is_some()
            || db.run("single", (entries, locator, count, root))? != 1
            || db.run("advanceOne", (locator, count))? != 1
        {
            return Err(stale());
        }
        return Ok(());
    }
    let owner = db.get("check", (locator, count, root))?.ok_or_else(stale)?;
    db.batch(locator, entries, count)?;
    if let Some(cursor) = cursor {
        let thread: JsString = owner.get_named_property("thread_id")?;
        let conversation: JsString = owner.get_named_property("conversation_id")?;
        let params = (
            thread,
            cursor.sequence,
            cursor.existing_id,
            entries,
            cursor.branch_id,
            conversation,
        );
        if db.run("cursor", params)? != 1 {
            return Err(mismatch("Invalid session cursor branch"));
        }
    }
    Ok(())
}
