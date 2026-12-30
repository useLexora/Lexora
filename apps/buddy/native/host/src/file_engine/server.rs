use super::{
    io,
    journal::Journal,
    listing::ListingCache,
    operations,
    protocol::{Command, Error, MAX_FRAME, Request, Result, Status, ready},
    resources::{Claim, Roots, contains, identity, overlap, path_key},
    watch::{DirectoryWatches, Pending},
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    io::{BufRead, Read, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::Duration,
};

type Output = Arc<Mutex<std::io::Stdout>>;
type Job = Box<dyn FnOnce() + Send>;

struct Workers {
    closed: Arc<AtomicBool>,
    threads: Vec<std::thread::JoinHandle<()>>,
}

impl Workers {
    fn start(jobs: mpsc::Receiver<Job>, closed: Arc<AtomicBool>) -> Self {
        let jobs = Arc::new(Mutex::new(jobs));
        // Leave room for search while all four workspace program slots are active.
        let count = if cfg!(target_os = "linux") { 5 } else { 1 };
        let threads = (0..count)
            .map(|_| {
                let jobs = jobs.clone();
                let closed = closed.clone();
                std::thread::spawn(move || {
                    loop {
                        let job = match jobs.lock() {
                            Ok(receiver) => receiver.recv(),
                            Err(_) => return,
                        };
                        let Ok(job) = job else { return };
                        if closed.load(Ordering::Acquire) {
                            return;
                        }
                        job();
                    }
                })
            })
            .collect();
        Self { closed, threads }
    }
}

impl Drop for Workers {
    fn drop(&mut self) {
        for thread in self.threads.drain(..) {
            let _ = thread.join();
        }
    }
}

#[derive(Default)]
struct Controls {
    roots: HashMap<String, Arc<AtomicBool>>,
    cancellations: HashMap<String, Arc<AtomicBool>>,
}

impl Controls {
    fn cancellation(&mut self, id: &str) -> &mut Arc<AtomicBool> {
        self.cancellations.entry(id.to_owned()).or_default()
    }

    fn begin(&mut self, id: &str) -> Result<Arc<AtomicBool>> {
        let flag = self.cancellation(id);
        if Arc::get_mut(flag).is_none() {
            return Err(Error::IdConflict);
        }
        Ok(flag.clone())
    }
}

#[cfg(target_os = "linux")]
struct ActiveProgram {
    id: String,
    controls: Arc<Mutex<Controls>>,
    cancelled: Arc<AtomicBool>,
}

#[cfg(target_os = "linux")]
impl Drop for ActiveProgram {
    fn drop(&mut self) {
        if let Ok(mut controls) = self.controls.lock() {
            controls.cancellations.remove(&self.id);
        }
    }
}

enum Input {
    Request(Box<Request>),
    Closed,
}

pub fn serve(directory: &Path) -> Result<()> {
    let journal = Journal::open(directory)?;
    let output = Arc::new(Mutex::new(std::io::stdout()));
    let controls = Arc::new(Mutex::new(Controls::default()));
    let (sender, receiver) = mpsc::sync_channel(256);
    let reader_sender = sender.clone();
    let reader_controls = controls.clone();
    let closed = Arc::new(AtomicBool::new(false));
    let reader_closed = closed.clone();
    std::thread::spawn(move || {
        let mut reader = std::io::BufReader::new(std::io::stdin());
        loop {
            let mut frame = Vec::new();
            let read = std::io::Read::by_ref(&mut reader)
                .take(MAX_FRAME as u64 + 1)
                .read_until(b'\n', &mut frame);
            if !matches!(read, Ok(size) if size > 0 && size <= MAX_FRAME) {
                break;
            }
            let Ok(request) = serde_json::from_slice::<Request>(&frame) else {
                break;
            };
            if let Ok(mut controls) = reader_controls.lock() {
                match &request.command {
                    Command::Cancel { operation_id } => controls
                        .cancellation(operation_id)
                        .store(true, Ordering::SeqCst),
                    Command::Revoke { key } => controls
                        .roots
                        .entry(key.clone())
                        .or_default()
                        .store(true, Ordering::SeqCst),
                    _ => (),
                }
            } else {
                break;
            }
            if reader_sender
                .send(Input::Request(Box::new(request)))
                .is_err()
            {
                return;
            }
        }
        reader_closed.store(true, Ordering::Release);
        let _ = reader_sender.send(Input::Closed);
    });
    let changed = Arc::new(Mutex::new(Pending::default()));
    let watcher = DirectoryWatches::new(changed.clone());
    let (tasks, jobs) = mpsc::sync_channel(16);
    let mut engine = Engine {
        tasks,
        workers: Workers::start(jobs, closed),
        sessions: HashMap::new(),
        listings: ListingCache::default(),
        roots: Roots::default(),
        journal,
        controls,
        output,
        watcher,
        subscriptions: HashSet::new(),
        watched: HashMap::new(),
        pending: VecDeque::new(),
        active_leases: HashMap::new(),
    };
    send(&engine.output, ready())?;
    loop {
        let input = receiver.recv_timeout(Duration::from_millis(250));
        // Drain notifications before checking a version, including changes received while idle.
        engine.listings.expire();
        let changes = std::mem::take(&mut *changed.lock().map_err(|_| Error::Recovery)?);
        if !changes.is_empty() {
            engine.publish_changes(changes)?;
        }
        match input {
            Ok(Input::Request(request)) => {
                let request = *request;
                if matches!(request.command, Command::Shutdown) {
                    send(&engine.output, json!({ "id": request.id, "result": null }))?;
                    break;
                }
                if let Some(waiting) = engine.dispatch(request)? {
                    engine.pending.push_back(waiting);
                }
                let mut remaining = VecDeque::new();
                while let Some(request) = engine.pending.pop_front() {
                    if let Some(waiting) = engine.dispatch(request)? {
                        remaining.push_back(waiting);
                    }
                }
                engine.pending = remaining;
            }
            Ok(Input::Closed) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(mpsc::RecvTimeoutError::Timeout) => (),
        }
    }
    Ok(())
}

struct Engine {
    // Close the queue before joining workers, keeping the journal locked until all jobs stop.
    tasks: mpsc::SyncSender<Job>,
    workers: Workers,
    sessions: HashMap<String, std::sync::Weak<AtomicBool>>,
    listings: ListingCache,
    roots: Roots,
    journal: Journal,
    controls: Arc<Mutex<Controls>>,
    output: Output,
    watcher: DirectoryWatches,
    subscriptions: HashSet<String>,
    watched: HashMap<PathBuf, String>,
    pending: VecDeque<Request>,
    active_leases: HashMap<String, Vec<Claim>>,
}

impl Drop for Engine {
    fn drop(&mut self) {
        self.workers.closed.store(true, Ordering::Release);
        for session in self.sessions.values().filter_map(std::sync::Weak::upgrade) {
            session.store(true, Ordering::Relaxed);
        }
    }
}

impl Engine {
    fn publish_changes(&mut self, pending: Pending) -> Result<()> {
        if pending.rescan() {
            self.listings = ListingCache::default();
        }
        let mut keys = Vec::new();
        let mut details = Vec::new();
        let mut budget = 1024;
        for key in &self.subscriptions {
            let Some(root) = self.roots.0.get(key) else {
                continue;
            };
            if root.revoked.load(Ordering::SeqCst) {
                continue;
            }
            let changes = pending.relative_to(root, &self.watched);
            if changes.as_ref().is_some_and(Vec::is_empty) {
                continue;
            }
            let changes = changes.filter(|items| items.len() <= budget && details.len() < 256);
            self.listings.invalidate(root, changes.as_deref());
            keys.push(key);
            if let Some(changes) = changes {
                budget -= changes.len();
                details.push(json!({"root":key,"changes":changes}));
            }
        }
        if !keys.is_empty() {
            let mut frame = json!({"event":"changed","roots":keys});
            if !details.is_empty() {
                frame["details"] = Value::Array(details);
            }
            send(&self.output, frame)?;
        }
        Ok(())
    }

    fn watch_directory(&mut self, key: &str, path: &str) -> Result<()> {
        if !self.subscriptions.contains(key) {
            return Ok(());
        }
        let root = self.roots.get(key)?;
        root.check_canonical()?;
        let directory = root.resolve(path)?;
        for directory in directory
            .ancestors()
            .take_while(|path| path.starts_with(&root.path))
        {
            let relative = directory
                .strip_prefix(&root.path)
                .map_err(|_| Error::Invalid)?;
            let dir = root.dir.open_dir(if relative.as_os_str().is_empty() {
                Path::new(".")
            } else {
                relative
            })?;
            let current = identity(&dir.dir_metadata()?)?;
            if self.watched.get(directory) == Some(&current) {
                continue;
            }
            if self.watched.remove(directory).is_some() {
                self.watcher.unwatch(directory);
            }
            if self.watcher.watch(directory, &current) {
                self.watched.insert(directory.to_owned(), current);
            }
        }
        root.check()
    }

    fn revoke_watch(&mut self, key: &str) {
        self.subscriptions.remove(key);
        self.watched.retain(|path, _| {
            let retained = self.subscriptions.iter().any(|key| {
                self.roots.0.get(key).is_some_and(|root| {
                    !root.revoked.load(Ordering::SeqCst) && path.starts_with(&root.path)
                })
            });
            if !retained {
                self.watcher.unwatch(path);
            }
            retained
        });
    }

    fn dispatch(&mut self, request: Request) -> Result<Option<Request>> {
        let id = request.id;
        let result = match request.command {
            Command::Search { root, options } => self.schedule_search(id, &root, options),
            #[cfg(target_os = "linux")]
            Command::ResourceIndex { root, directory } => self.roots.get(&root).and_then(|root| {
                self.schedule(id, move || super::resource_files::index(&root, &directory))
            }),
            #[cfg(target_os = "linux")]
            Command::ReadResources {
                root,
                paths,
                max_bytes,
            } => self.roots.get(&root).and_then(|root| {
                self.schedule(id, move || {
                    super::resource_files::read(&root, &paths, max_bytes)
                })
            }),
            #[cfg(target_os = "linux")]
            Command::WorkspaceProgram {
                root,
                operation_id,
                operation,
            } => self.schedule_program(id, &root, operation_id, operation),
            ref command => match self.handle(command) {
                Ok(Some(value)) => {
                    send(&self.output, json!({ "id": id, "result": value }))?;
                    return Ok(None);
                }
                Ok(None) => return Ok(Some(request)),
                Err(error) => Err(error),
            },
        };
        if let Err(error) = result {
            send(
                &self.output,
                json!({ "id": id, "error": error.to_string() }),
            )?;
        }
        Ok(None)
    }

    fn schedule(
        &self,
        id: u64,
        job: impl FnOnce() -> Result<Value> + Send + 'static,
    ) -> Result<()> {
        let output = self.output.clone();
        self.tasks
            .try_send(Box::new(move || {
                let response = match job() {
                    Ok(result) => json!({"id":id, "result":result}),
                    Err(error) => json!({"id":id, "error":error.to_string()}),
                };
                let _ = send(&output, response);
            }))
            .map_err(|_| Error::Cancelled)
    }

    #[cfg(target_os = "linux")]
    fn schedule_program(
        &self,
        id: u64,
        key: &str,
        operation_id: String,
        operation: super::protocol::WorkspaceProgramOperation,
    ) -> Result<()> {
        if uuid::Uuid::parse_str(&operation_id).is_err() {
            return Err(Error::Invalid);
        }
        let root = self.roots.get(key)?;
        let cancelled = self
            .controls
            .lock()
            .map_err(|_| Error::Recovery)?
            .begin(&operation_id)?;
        let active = ActiveProgram {
            id: operation_id,
            controls: self.controls.clone(),
            cancelled,
        };
        let closed = self.workers.closed.clone();
        let deadline = std::time::Instant::now() + Duration::from_secs(25);
        self.schedule(id, move || {
            let result =
                super::programs::execute(&root, &operation, &active.cancelled, &closed, deadline);
            drop(active);
            result
        })
    }

    fn schedule_search(
        &mut self,
        id: u64,
        key: &str,
        options: super::protocol::SearchOptions,
    ) -> Result<()> {
        let root = self.roots.get(key)?;
        self.sessions
            .retain(|_, session| session.strong_count() != 0);
        if let Some(previous) = self
            .sessions
            .remove(&options.session)
            .and_then(|weak| weak.upgrade())
        {
            previous.store(true, Ordering::Relaxed);
        }
        if options.query.is_empty() {
            return send(
                &self.output,
                json!({"id": id, "result": {"hits":[], "limited":false}}),
            );
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        self.sessions
            .insert(options.session.clone(), Arc::downgrade(&cancelled));
        self.schedule(id, move || {
            super::search::search(&root, &options, &cancelled)
        })
    }

    fn available(&self, claims: &[Claim], own: Option<&str>) -> Result<bool> {
        if let Some(id) = own {
            let lease = self.active_leases.get(id).ok_or(Error::Lease)?;
            if !claims.iter().all(|claim| {
                lease.iter().any(|held| {
                    held.path == "*"
                        || held.path == claim.path
                        || (held.subtree && contains(&held.path, &claim.path))
                })
            }) {
                return Err(Error::Lease);
            }
        }
        for (id, held) in &self.active_leases {
            if Some(id.as_str()) != own && overlap(claims, held) {
                return Ok(false);
            }
        }
        Ok(true)
    }

    fn handle(&mut self, command: &Command) -> Result<Option<Value>> {
        let result = match command {
            Command::Register { key, path, watch } => {
                let revoked = self
                    .controls
                    .lock()
                    .map_err(|_| Error::Recovery)?
                    .roots
                    .entry(key.clone())
                    .or_default()
                    .clone();
                let root = self.roots.register(key.clone(), path.clone(), revoked)?;
                if *watch {
                    self.subscriptions.insert(key.clone());
                    self.watch_directory(key, "")?;
                }
                json!({ "identity": root.identity, "path": root.path })
            }
            Command::Revoke { key } => {
                if let Some(root) = self.roots.0.get(key) {
                    root.revoked.store(true, Ordering::SeqCst);
                    self.listings.invalidate(root, None);
                }
                self.revoke_watch(key);
                Value::Null
            }
            Command::List {
                root,
                path,
                cursor,
                versioned,
            } => {
                if !versioned || cursor.is_none() {
                    self.watch_directory(root, path)?;
                }
                self.listings
                    .list(self.roots.get(root)?, path, cursor.as_deref(), *versioned)?
            }
            Command::CheckDirectories { root, directories } => {
                self.listings.check(&self.roots.get(root)?, directories)?
            }
            Command::Read { root, path } => {
                let parent = path.rsplit_once('/').map_or("", |(parent, _)| parent);
                self.watch_directory(root, parent)?;
                io::read(self.roots.get(root)?.as_ref(), path)?
            }
            Command::Acquire {
                lease_id,
                claims,
                external,
            } => {
                if uuid::Uuid::parse_str(lease_id).is_err() {
                    return Err(Error::Invalid);
                }
                if self
                    .journal
                    .leases()?
                    .iter()
                    .any(|(id, _, _)| id == lease_id)
                {
                    return Err(Error::Lease);
                }
                let claims = self.roots.claims(claims)?;
                if !self.available(&claims, None)? {
                    return Ok(None);
                }
                self.journal.acquire(lease_id, &claims, *external)?;
                self.active_leases.insert(lease_id.clone(), claims);
                Value::Null
            }
            Command::Protect { lease_id, claims } => {
                if uuid::Uuid::parse_str(lease_id).is_err() || claims.len() > 128 {
                    return Err(Error::Invalid);
                }
                let claims = claims
                    .iter()
                    .map(|claim| {
                        let path = Path::new(&claim.path);
                        if claim.path != "*"
                            && (!path.is_absolute()
                                || claim.path.contains('\0')
                                || path
                                    .components()
                                    .any(|part| matches!(part, std::path::Component::ParentDir)))
                        {
                            return Err(Error::Invalid);
                        }
                        Ok(Claim {
                            path: path_key(path),
                            subtree: claim.subtree,
                            object: None,
                        })
                    })
                    .collect::<Result<Vec<_>>>()?;
                self.journal.protect(lease_id, &claims)?;
                Value::Null
            }
            Command::Release { lease_id, hazard } => {
                let mut retained = VecDeque::new();
                while let Some(request) = self.pending.pop_front() {
                    if matches!(&request.command, Command::Acquire { lease_id: id, .. } if id == lease_id)
                    {
                        send(
                            &self.output,
                            json!({"id": request.id, "error": "FILE_OPERATION_CANCELLED"}),
                        )?;
                    } else {
                        retained.push_back(request);
                    }
                }
                self.pending = retained;
                self.active_leases.remove(lease_id);
                self.journal.release(lease_id, *hazard)?;
                Value::Null
            }
            Command::Leases => serde_json::to_value(
                self.journal
                    .leases()?
                    .into_iter()
                    .map(|(id, _, _)| id)
                    .collect::<Vec<_>>(),
            )?,
            Command::Mutate { request } => {
                self.roots.get(&request.root)?;
                let mut normalized = request.clone();
                normalized.lease_id = None;
                if let Some((fingerprint, record)) = self.journal.find(&request.operation_id)? {
                    if fingerprint != io::digest(&serde_json::to_vec(&normalized)?) {
                        return Err(Error::IdConflict);
                    }
                    return Ok(Some(serde_json::to_value(record)?));
                }
                let claims = operations::claims(&self.roots, request)?;
                if !self.available(&claims, request.lease_id.as_deref())? {
                    return Ok(None);
                }
                let cancelled = self
                    .controls
                    .lock()
                    .map_err(|_| Error::Recovery)?
                    .begin(&request.operation_id)?;
                let output = self.output.clone();
                let operation_id = request.operation_id.clone();
                let progress = |bytes: u64| {
                    let _ = send(
                        &output,
                        json!({ "event": "progress", "operationId": operation_id, "bytes": bytes }),
                    );
                };
                let record = operations::execute(
                    &self.roots,
                    &mut self.journal,
                    request,
                    &claims,
                    &cancelled,
                    &progress,
                );
                self.controls
                    .lock()
                    .map_err(|_| Error::Recovery)?
                    .cancellations
                    .remove(&request.operation_id);
                let record = record?;
                send(
                    &self.output,
                    json!({ "event": "operation", "operation": record }),
                )?;
                serde_json::to_value(record)?
            }
            Command::Query {
                operation_id,
                request,
            } => serde_json::to_value(operations::query(
                &self.journal,
                operation_id,
                request.as_ref(),
            )?)?,
            Command::History { root } => {
                let root = self.roots.get(root)?;
                serde_json::to_value(self.journal.history(&path_key(&root.path))?)?
            }
            Command::Acknowledge { root, operation_id } => {
                if uuid::Uuid::parse_str(operation_id).is_err() {
                    return Err(Error::Invalid);
                }
                let root = self.roots.get(root)?;
                let (_, mut record) = self.journal.find(operation_id)?.ok_or(Error::Invalid)?;
                if !matches!(record.status, Status::NeedsRecovery | Status::Acknowledged) {
                    return Err(Error::Invalid);
                }
                let staging = record
                    .receipt
                    .as_ref()
                    .and_then(|receipt| receipt.get("staging"))
                    .map(|value| value.as_str().ok_or(Error::Invalid))
                    .transpose()?;
                for path in std::iter::once(record.source.as_str())
                    .chain(record.destination.as_deref())
                    .chain(staging)
                {
                    root.check_recorded_path(path)?;
                }
                root.check()?;
                if record.status == Status::NeedsRecovery {
                    record.status = Status::Acknowledged;
                    self.journal.update(&mut record)?;
                }
                serde_json::to_value(record)?
            }
            Command::Cancel { operation_id } => {
                let mut retained = VecDeque::new();
                while let Some(request) = self.pending.pop_front() {
                    if matches!(&request.command, Command::Mutate { request } if &request.operation_id == operation_id)
                    {
                        send(
                            &self.output,
                            json!({"id":request.id,"error":"FILE_OPERATION_CANCELLED"}),
                        )?;
                    } else {
                        retained.push_back(request);
                    }
                }
                self.pending = retained;
                Value::Null
            }
            Command::Search { .. } => return Err(Error::Invalid),
            #[cfg(target_os = "linux")]
            Command::WorkspaceProgram { .. }
            | Command::ResourceIndex { .. }
            | Command::ReadResources { .. } => return Err(Error::Invalid),
            Command::Shutdown => Value::Null,
        };
        Ok(Some(result))
    }
}

fn send(output: &Output, value: Value) -> Result<()> {
    let mut writer = output.lock().map_err(|_| Error::Recovery)?;
    serde_json::to_writer(&mut *writer, &value)?;
    writer.write_all(b"\n")?;
    writer.flush()?;
    Ok(())
}
