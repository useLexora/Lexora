//! Synchronous Node-API boundary for Buddy. JS owns callback objects. The
//! cursor, session identity, append ordering and run decisions live in Rust.
#![deny(unsafe_code)]
mod engine;
pub mod history;
pub mod providers;
pub mod store;
pub mod tools;
mod warming;

use lexora_pi_coding_agent::{
    journal::{ExternalChange, JournalError, SessionManager},
    session::hosted::{Action, HostedAgentSession, Input},
};
use napi::bindgen_prelude::{FnArgs, Function, Uint8ArraySlice};
use napi::{Env, JsString};
use napi_derive::napi;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    cell::{Ref, RefCell, RefMut},
    fs::File,
    io::{self, Read},
    path::PathBuf,
};

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Mode {
    Memory,
    Stored,
    Open,
    Create,
    Exclusive,
    Snapshot,
}

#[derive(Deserialize)]
struct Options {
    mode: Mode,
    cwd: String,
    path: Option<PathBuf>,
    header: Option<Value>,
    #[serde(default)]
    entries: Vec<Value>,
}

type Result<T> = std::result::Result<T, JournalError>;

fn error(err: JournalError) -> napi::Error {
    let (kind, code) = match &err {
        JournalError::Missing(_) => ("missing", "ENOENT"),
        JournalError::Stale => ("conflict", "ESTALE"),
        JournalError::Invalid(_) | JournalError::Json(_) => ("invalid", "INVALID"),
        JournalError::Io(e) => (
            "io",
            match e.kind() {
                io::ErrorKind::NotFound => "ENOENT",
                io::ErrorKind::AlreadyExists => "EEXIST",
                io::ErrorKind::PermissionDenied => "EACCES",
                io::ErrorKind::ReadOnlyFilesystem => "EROFS",
                io::ErrorKind::StorageFull => "ENOSPC",
                io::ErrorKind::IsADirectory => "EISDIR",
                io::ErrorKind::NotADirectory => "ENOTDIR",
                io::ErrorKind::QuotaExceeded => "EDQUOT",
                _ => "EIO",
            },
        ),
    };
    let info = json!({ "kind": kind, "message": err.to_string(), "code": code });
    napi::Error::from_reason(format!("LEXORA_JOURNAL:{info}"))
}

fn open(options: Options) -> Result<SessionManager> {
    let Options {
        mode,
        cwd,
        path,
        header,
        mut entries,
    } = options;
    let path = || {
        path.as_deref()
            .ok_or(JournalError::Invalid("missing session path"))
    };
    if let Some(header) = header {
        entries.insert(0, header);
    }
    match mode {
        Mode::Stored => {
            if !entries.first().is_some_and(|v| v["type"] == "session") {
                return Err(JournalError::Invalid("missing stored session header"));
            }
            SessionManager::from_entries(&cwd, entries)
        }
        Mode::Memory => SessionManager::from_entries(&cwd, entries),
        Mode::Snapshot => {
            let mut source = File::open(path()?)?;
            source.lock_shared()?;
            let mut bytes = Vec::new();
            source.read_to_end(&mut bytes)?;
            SessionManager::from_jsonl_preview(&cwd, &bytes)
        }
        Mode::Open => SessionManager::open_existing(path()?),
        Mode::Exclusive => SessionManager::create_exclusive(path()?, entries),
        Mode::Create if entries.is_empty() => SessionManager::create(&cwd, path()?),
        Mode::Create => SessionManager::create_with_entries(path()?, entries),
    }
}

fn encode(value: impl Serialize) -> Result<String> {
    Ok(serde_json::to_string(&value)?)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Summary {
    parent_id: Option<String>,
    draft: Value,
}

type Persist<'a> = Function<'a, FnArgs<(JsString<'a>, u32)>, ()>;

// Serialize the validated records before invoking the transaction. The JS
// function is borrowed for this synchronous call only, including on failure.
fn commit_staged<'a>(
    env: Env,
    tree: &mut SessionManager,
    op: &str,
    data: &str,
    persist: Option<Persist<'a>>,
    single: bool,
) -> napi::Result<JsString<'a>> {
    let staged = match op {
        "append" | "durable" => tree.stage_external(ExternalChange::Append(
            serde_json::from_str(data).map_err(|e| error(e.into()))?,
        )),
        "appendBatch" => tree.stage_external(ExternalChange::AppendBatch(
            serde_json::from_str(data).map_err(|e| error(e.into()))?,
        )),
        "summary" => {
            let Summary { parent_id, draft } =
                serde_json::from_str(data).map_err(|e| error(e.into()))?;
            tree.stage_external(ExternalChange::Summary {
                parent: parent_id.as_deref(),
                draft,
            })
        }
        "import" => tree.stage_external(ExternalChange::Import(
            serde_json::from_str(data).map_err(|e| error(e.into()))?,
        )),
        _ => return Err(error(JournalError::Invalid("unknown journal write"))),
    }
    .map_err(error)?;
    let count = u32::try_from(staged.expected_count())
        .map_err(|_| error(JournalError::Invalid("too many session entries")))?;
    if staged.entries().is_empty() {
        return env
            .create_string_from_std(if op == "appendBatch" { "[]" } else { "null" }.to_owned());
    }
    // The SQL adapter accepts a single record without its array envelope.
    // Persist and return the same JS string handle, with no second allocation
    // or JS slicing. Direct users of call() still receive batches by default.
    let encoded = if single {
        let [entry] = staged.entries() else {
            return Err(error(JournalError::Invalid("expected one session entry")));
        };
        encode(entry)
    } else {
        encode(staged.entries())
    }
    .map_err(error)?;
    let response = match op {
        "import" => Some(env.create_string_from_std("null".to_owned())?),
        "appendBatch" => None,
        _ if single => None,
        _ => Some(env.create_string_from_std(encoded[1..encoded.len() - 1].to_owned())?),
    };
    let records = env.create_string_from_std(encoded)?;
    if let Some(persist) = persist {
        persist.call((records, count).into())?;
    }
    let result = response.unwrap_or(records);
    staged.commit();
    Ok(result)
}

fn command(tree: &mut SessionManager, command: &str, data: &str) -> Result<String> {
    let id = || serde_json::from_str::<String>(data);
    match command {
        "snapshot" => {
            #[derive(Serialize)]
            #[serde(rename_all = "camelCase")]
            struct Snapshot<'a> {
                header: &'a Value,
                entries: &'a [Value],
                leaf_id: Option<&'a str>,
            }
            encode(Snapshot {
                header: tree.header(),
                entries: tree.entries(),
                leaf_id: tree.leaf_id(),
            })
        }
        "entries" => {
            let from = serde_json::from_str::<Option<usize>>(data)?.unwrap_or(0);
            encode(
                tree.entries()
                    .get(from..)
                    .ok_or(JournalError::Invalid("entry offset"))?,
            )
        }
        "rows" => {
            // Indices belong to this journal. Read only the uncached part
            // of a selected branch, never a range spanning its siblings.
            let indices: Vec<usize> = serde_json::from_str(data)?;
            if indices.len() > tree.entries().len()
                || (!indices.windows(2).all(|pair| pair[0] < pair[1])
                    && indices
                        .iter()
                        .collect::<std::collections::HashSet<_>>()
                        .len()
                        != indices.len())
            {
                return Err(JournalError::Invalid("duplicate entry selection"));
            }
            let rows = indices
                .into_iter()
                .map(|index| {
                    tree.entries()
                        .get(index)
                        .ok_or(JournalError::Invalid("entry index"))
                })
                .collect::<Result<Vec<_>>>()?;
            encode(rows)
        }
        "customIndices" => encode(tree.custom_indices(&id()?)),
        "hasMessages" => encode(tree.has_messages()),
        "entry" => encode(tree.entry(&id()?)),
        "index" => encode(tree.entry_index(&id()?)),
        "header" => encode(tree.header()),
        "leaf" => encode(tree.leaf_id()),
        "count" => encode(tree.entries().len()),
        "name" => encode(tree.session_name()),
        "label" => encode(tree.label(&id()?)),
        "labelEntry" => encode(tree.label_entry(&id()?)),
        "ancestors" if data.starts_with('{') => {
            #[derive(Deserialize)]
            struct Selection {
                from: Option<String>,
                previous: Option<usize>,
            }
            let selection: Selection = serde_json::from_str(data)?;
            encode(tree.ancestor_suffix(selection.from.as_deref(), selection.previous))
        }
        "ancestors" => {
            encode(tree.branch_indices(serde_json::from_str::<Option<String>>(data)?.as_deref())?)
        }
        "branch" => {
            match serde_json::from_str::<Option<String>>(data)? {
                None => tree.reset_leaf(),
                Some(id) => tree.branch(&id)?,
            }
            encode(tree.leaf_id())
        }
        "projection" if data.starts_with('{') => {
            #[derive(Deserialize)]
            struct Previous {
                previous: Option<usize>,
            }
            let query: Previous = serde_json::from_str(data)?;
            encode(tree.projection_since(query.previous))
        }
        "projection" => encode(tree.projection_indices()),
        "branchPrompt" => history::branch_prompt(tree, data),
        "unknownUsage" => encode(
            lexora_pi_coding_agent::compaction::has_unknown_post_compaction_usage(
                &tree.branch_entries(),
            ),
        ),
        "durable" => {
            tree.append_durable(serde_json::from_str(data)?)?;
            encode(tree.leaf_entry())
        }
        "append" => {
            tree.append_draft(serde_json::from_str(data)?)?;
            encode(tree.leaf_entry())
        }
        "summary" => {
            let Summary { parent_id, draft } = serde_json::from_str(data)?;
            tree.branch_with_summary(parent_id.as_deref(), draft)?;
            encode(tree.leaf_entry())
        }
        "import" => {
            tree.import_entries(serde_json::from_str(data)?)?;
            encode(())
        }
        "sync" => {
            tree.sync()?;
            encode(())
        }
        _ => Err(JournalError::Invalid("unknown journal operation")),
    }
}

#[napi]
pub struct NativeJournal {
    session: RefCell<HostedAgentSession>,
    external: bool,
}

impl NativeJournal {
    fn session_ref(&self) -> napi::Result<Ref<'_, HostedAgentSession>> {
        self.session
            .try_borrow()
            .map_err(|_| napi::Error::from_reason("Session write in progress"))
    }

    fn session_mut(&self) -> napi::Result<RefMut<'_, HostedAgentSession>> {
        self.session
            .try_borrow_mut()
            .map_err(|_| napi::Error::from_reason("Session write in progress"))
    }
}

#[napi]
impl NativeJournal {
    #[napi(constructor)]
    pub fn new(
        options: String,
        external: Option<bool>,
        stored: Option<Uint8ArraySlice<'_>>,
    ) -> napi::Result<Self> {
        let mut options: Options = serde_json::from_str(&options).map_err(|e| error(e.into()))?;
        let external = external.unwrap_or_default();
        if let Some(bytes) = stored {
            if !matches!(options.mode, Mode::Stored)
                || options.header.is_some()
                || !options.entries.is_empty()
            {
                return Err(error(JournalError::Invalid("conflicting journal inputs")));
            }
            // The database buffer is borrowed only during construction. Rust
            // owns the validated records, including branches never seen by JS.
            options.entries = serde_json::from_slice(&bytes).map_err(|e| error(e.into()))?;
        }
        if external && !matches!(options.mode, Mode::Memory | Mode::Stored) {
            return Err(error(JournalError::Invalid(
                "external writes require a memory journal",
            )));
        }
        Ok(Self {
            session: RefCell::new(HostedAgentSession::new(open(options).map_err(error)?)),
            external,
        })
    }

    #[napi]
    pub fn replace(&self, options: String) -> napi::Result<()> {
        let mut session = self.session_mut()?;
        if self.external || session.active() || session.settling() {
            return Err(napi::Error::from_reason(
                "Cannot replace a running or database-backed session",
            ));
        }
        *session = Self::new(options, None, None)?.session.into_inner();
        Ok(())
    }

    #[napi]
    pub fn call<'a>(
        &self,
        env: Env,
        op: String,
        input: Option<String>,
        persist: Option<Persist<'a>>,
        single: Option<bool>,
    ) -> napi::Result<JsString<'a>> {
        let mut session = self.session_mut()?;
        let tree = session.journal_mut();
        let data = input.as_deref().unwrap_or("null");
        if op == "appendBatch"
            || self.external && matches!(op.as_str(), "append" | "durable" | "summary" | "import")
        {
            let writer = if self.external {
                Some(persist.ok_or_else(|| napi::Error::from_reason("Missing session writer"))?)
            } else {
                None
            };
            let single = single.unwrap_or_default();
            if single
                && (!self.external || !matches!(op.as_str(), "append" | "durable" | "summary"))
            {
                return Err(error(JournalError::Invalid("invalid session write mode")));
            }
            return commit_staged(env, tree, &op, data, writer, single);
        }
        env.create_string_from_std(command(tree, &op, data).map_err(error)?)
    }

    #[napi]
    pub fn compaction_trigger(
        &self,
        model: String,
        provider: String,
        window: u32,
        max_output: u32,
        reserve: u32,
        recovery: bool,
    ) -> napi::Result<Option<history::Trigger>> {
        let session = self.session_ref()?;
        Ok(history::check_trigger(
            session.journal(),
            &model,
            &provider,
            window.into(),
            max_output.into(),
            reserve.into(),
            recovery && !session.overflow_recovery(),
        ))
    }

    #[napi]
    pub fn summary_plan(&self, reserve: u32, keep: u32) -> napi::Result<Option<String>> {
        let settings = lexora_pi_coding_agent::compaction::CompactionSettings {
            reserve_tokens: reserve.into(),
            keep_recent_tokens: keep.into(),
            enabled: true,
        };
        history::prepare(&self.session_ref()?.journal().branch_entries(), settings)
    }

    #[napi]
    pub fn projected_tokens(&self) -> napi::Result<f64> {
        let session = self.session_ref()?;
        let branch = session.journal().branch_entries();
        Ok(
            lexora_pi_coding_agent::compaction::estimate_projected_context_tokens(&branch).tokens
                as f64,
        )
    }

    #[napi(getter)]
    pub fn active(&self) -> napi::Result<bool> {
        Ok(self.session_ref()?.active())
    }

    #[napi(getter)]
    pub fn aborted(&self) -> napi::Result<bool> {
        Ok(self.session_ref()?.aborted())
    }

    #[napi(getter)]
    pub fn settling(&self) -> napi::Result<bool> {
        Ok(self.session_ref()?.settling())
    }

    #[napi(getter)]
    pub fn attempt(&self) -> napi::Result<u32> {
        Ok(self.session_ref()?.attempt())
    }

    #[napi(getter)]
    pub fn overflow(&self) -> napi::Result<bool> {
        Ok(self.session_ref()?.overflow_recovery())
    }

    #[napi(setter)]
    pub fn set_overflow(&self, value: bool) -> napi::Result<()> {
        self.session_mut()?.set_overflow_recovery(value);
        Ok(())
    }

    #[napi]
    pub fn reset_retries(&self) -> napi::Result<()> {
        self.session_mut()?.reset_retries();
        Ok(())
    }

    #[napi]
    pub fn abort(&self) -> napi::Result<()> {
        self.session_mut()?.abort();
        Ok(())
    }

    #[napi]
    pub fn close(&self) -> napi::Result<()> {
        self.session_mut()?.close();
        Ok(())
    }

    #[napi]
    pub fn step(&self, event: String, value: Option<u32>) -> napi::Result<&'static str> {
        let value = value.unwrap_or_default();
        let input = match event.as_str() {
            "begin" => Input::Begin,
            "prepared" => Input::Prepared,
            "failed" => Input::PreparationFailed,
            "response" => Input::Response { retry_limit: value },
            "retry" => Input::RetryElapsed(value != 0),
            "checked" => Input::Checked {
                pending: value != 0,
            },
            "boundary" => Input::Boundary { resume: value != 0 },
            "finish" => Input::Finish,
            "settled" => Input::Settled,
            _ => return Err(napi::Error::from_reason("Unknown session event")),
        };
        Ok(
            match self
                .session_mut()?
                .advance(input)
                .map_err(napi::Error::from_reason)?
            {
                Action::Prepare => "prepare",
                Action::Prompt => "prompt",
                Action::Retry => "retry",
                Action::Check => "check",
                Action::Continue => "continue",
                Action::Boundary => "boundary",
                Action::Finish => "finish",
                Action::Notify => "notify",
                Action::Idle => "idle",
            },
        )
    }
}
