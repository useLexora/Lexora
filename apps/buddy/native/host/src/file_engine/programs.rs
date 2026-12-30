use super::{
    protocol::{Error, Result, WorkspaceProgramOperation as Operation},
    resources::{Root, relative},
};
use crate::file_reader::{ReadError, ReadRequest, read_bounded_file};
use rustix::{
    fs::{Mode, OFlags, ResolveFlags, openat2},
    io::Errno,
};
use serde_json::{Value, json};
use std::{
    fs::{File, Metadata},
    os::{fd::AsRawFd, unix::fs::MetadataExt},
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
    time::Instant,
};

mod process;

const MAX_BYTES: usize = 2 * 1024 * 1024;

fn descriptor(file: &impl AsRawFd) -> PathBuf {
    PathBuf::from(format!("/proc/self/fd/{}", file.as_raw_fd()))
}

fn validate_path(path: &str) -> Result<()> {
    if path.split('/').any(str::is_empty)
        || matches!(path.as_bytes(), [b'a'..=b'z' | b'A'..=b'Z', b':', ..])
    {
        return Err(Error::Invalid);
    }
    relative(path)?;
    Ok(())
}

fn validate(operation: &Operation) -> Result<()> {
    let paths = match operation {
        Operation::ReadText { path } => return validate_path(path),
        Operation::Stat { paths } => paths,
        Operation::Run {
            program,
            args,
            stdin,
            env,
            write,
        } => {
            if !(1..=64).contains(&program.len())
                || !program.as_bytes()[0].is_ascii_alphanumeric()
                || !program.bytes().all(|c| {
                    c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'_' | b'-' | b'+')
                })
                || args.len() > 2048
                || stdin.encode_utf16().count() > MAX_BYTES
                || env.len() > 64
                || env.keys().any(|key| {
                    !(1..=128).contains(&key.len())
                        || key.as_bytes()[0].is_ascii_digit()
                        || !key.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
                        || key.eq_ignore_ascii_case("PATH")
                        || key == "LEXORA_WORKSPACE_PROGRAM_PATH"
                })
            {
                return Err(Error::Invalid);
            }
            let mut total = 0;
            for argument in args.iter().chain(env.values()) {
                let size = argument.encode_utf16().count();
                total += size;
                if argument.contains('\0') || size > 131072 || total > MAX_BYTES {
                    return Err(Error::Invalid);
                }
            }
            write
        }
    };
    if paths.len() > 550 {
        return Err(Error::Invalid);
    }
    paths.iter().try_for_each(|path| validate_path(path))
}

struct Context<'a> {
    root: &'a Root,
    cancelled: &'a AtomicBool,
    closed: &'a AtomicBool,
    deadline: Instant,
}

impl Context<'_> {
    fn check(&self) -> Result<()> {
        if self.root.revoked.load(Ordering::SeqCst) {
            return Err(Error::Revoked);
        }
        if self.cancelled.load(Ordering::SeqCst)
            || self.closed.load(Ordering::Acquire)
            || Instant::now() >= self.deadline
        {
            return Err(Error::Cancelled);
        }
        Ok(())
    }

    fn check_root(&self) -> Result<()> {
        self.root.check()?;
        if std::fs::read_link(descriptor(&self.root.dir))? != self.root.path {
            return Err(Error::Revoked);
        }
        self.check()
    }

    fn metadata(&self, path: &str) -> Result<Option<Metadata>> {
        self.check()?;
        match openat2(
            &self.root.dir,
            path,
            OFlags::PATH | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
            ResolveFlags::BENEATH | ResolveFlags::NO_SYMLINKS | ResolveFlags::NO_MAGICLINKS,
        ) {
            Ok(fd) => Ok(Some(File::from(fd).metadata()?)),
            Err(Errno::NOENT | Errno::NOTDIR) => Ok(None),
            Err(Errno::LOOP | Errno::XDEV) => Err(Error::Unsupported),
            Err(error) => Err(Error::Io(error.into())),
        }
    }

    fn stat(&self, path: &str) -> Result<Value> {
        let Some(meta) = self.metadata(path)? else {
            return Ok(json!({"kind":"missing", "size":0, "modified":"", "executable":false}));
        };
        if !meta.is_file() && !meta.is_dir() {
            return Ok(json!({"kind":"other", "size":0, "modified":"", "executable":false}));
        }
        let modified = i128::from(meta.mtime()) * 1_000_000_000 + i128::from(meta.mtime_nsec());
        Ok(json!({
            "kind": if meta.is_file() { "file" } else { "directory" },
            "size": meta.len(), "modified": modified.to_string(), "executable": meta.mode() & 0o111 != 0,
        }))
    }

    fn read(&self, path: &str) -> Result<Value> {
        let request = ReadRequest {
            root: self.root.path.to_str().ok_or(Error::Invalid)?.to_owned(),
            path: self
                .root
                .path
                .join(path)
                .into_os_string()
                .into_string()
                .map_err(|_| Error::Invalid)?,
            max_bytes: MAX_BYTES as u64,
            strict: true,
        };
        match read_bounded_file(&request) {
            Ok(bytes) => match String::from_utf8(bytes) {
                Ok(text) if !text.contains('\0') => Ok(json!({ "text": text })),
                _ => Ok(json!("binary")),
            },
            Err(ReadError::OutputLimit) => Ok(json!("large")),
            Err(_) => Err(Error::Unsupported),
        }
    }
}

pub(super) fn execute(
    root: &Root,
    operation: &Operation,
    cancelled: &AtomicBool,
    closed: &AtomicBool,
    deadline: Instant,
) -> Result<Value> {
    let context = Context {
        root,
        cancelled,
        closed,
        deadline,
    };
    context.check()?;
    validate(operation)?;
    context.check_root()?;
    let result = match operation {
        Operation::Stat { paths } => Value::Array(
            paths
                .iter()
                .map(|path| context.stat(path))
                .collect::<Result<_>>()?,
        ),
        Operation::ReadText { path } => context.read(path)?,
        Operation::Run {
            program,
            args,
            stdin,
            env,
            write,
        } => {
            for path in write {
                if context
                    .metadata(path)?
                    .is_some_and(|meta| !meta.is_file() && !meta.is_dir())
                {
                    return Err(Error::Unsupported);
                }
            }
            process::run(&context, program, args, stdin.as_bytes(), env)?
        }
    };
    context.check_root()?;
    Ok(result)
}
