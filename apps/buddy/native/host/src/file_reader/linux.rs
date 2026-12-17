use super::ReadError;
use rustix::fs::{CWD, Mode, OFlags, ResolveFlags, openat2};
use std::{
    fs::{self, File},
    os::fd::AsRawFd,
    path::{Component, Path, PathBuf},
};

pub fn with_file<T>(
    root: &str,
    path: &str,
    exact_path: bool,
    operation: impl FnOnce(&mut File) -> Result<T, ReadError>,
) -> Result<T, ReadError> {
    let root_path = Path::new(root);
    let path = Path::new(path);
    if !root_path.is_absolute()
        || !path.is_absolute()
        || root_path
            .components()
            .chain(path.components())
            .any(|part| matches!(part, Component::ParentDir))
    {
        return Err(ReadError::ReadFailed);
    }
    let relative = path
        .strip_prefix(root_path)
        .map_err(|_| ReadError::ReadFailed)?;
    if relative.as_os_str().is_empty() {
        return Err(ReadError::ReadFailed);
    }
    let root = File::from(
        openat2(
            CWD,
            root_path,
            OFlags::PATH | OFlags::DIRECTORY | OFlags::CLOEXEC,
            Mode::empty(),
            ResolveFlags::NO_SYMLINKS | ResolveFlags::NO_MAGICLINKS,
        )
        .map_err(open_error)?,
    );
    verify_path(&root, root_path)?;
    let target = File::from(
        openat2(
            &root,
            relative,
            OFlags::PATH | OFlags::CLOEXEC,
            Mode::empty(),
            ResolveFlags::BENEATH
                | ResolveFlags::NO_MAGICLINKS
                | if exact_path {
                    ResolveFlags::NO_SYMLINKS
                } else {
                    ResolveFlags::empty()
                },
        )
        .map_err(open_error)?,
    );
    let metadata = target.metadata().map_err(|_| ReadError::ReadFailed)?;
    if !metadata.is_file() {
        return Err(ReadError::ReadFailed);
    }
    if exact_path {
        verify_path(&target, path)?;
    }
    // Reopen the pinned ordinary file, never the caller's replaceable pathname.
    let mut file = File::open(descriptor_path(&target)).map_err(|_| ReadError::ReadFailed)?;
    let result = operation(&mut file)?;
    verify_path(&root, root_path)?;
    if !fs::read_link(descriptor_path(&target))
        .map_err(|_| ReadError::ReadFailed)?
        .starts_with(root_path)
    {
        return Err(ReadError::ReadFailed);
    }
    Ok(result)
}

pub(super) fn verify_path(file: &File, expected: &Path) -> Result<(), ReadError> {
    if fs::read_link(descriptor_path(file)).map_err(|_| ReadError::ReadFailed)? != expected {
        return Err(ReadError::ReadFailed);
    }
    Ok(())
}

fn descriptor_path(file: &File) -> PathBuf {
    PathBuf::from(format!("/proc/self/fd/{}", file.as_raw_fd()))
}

fn open_error(error: rustix::io::Errno) -> ReadError {
    if error == rustix::io::Errno::NOSYS {
        ReadError::Unavailable
    } else {
        ReadError::ReadFailed
    }
}
