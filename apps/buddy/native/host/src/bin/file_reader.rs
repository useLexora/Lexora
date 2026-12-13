use lexora_buddy_host::file_engine::protocol::Error;
use std::{io, process::ExitCode};

fn main() -> ExitCode {
    if std::env::args().nth(1).as_deref() == Some("--serve") {
        let Some(directory) = std::env::args_os().nth(2) else {
            return ExitCode::FAILURE;
        };
        return match lexora_buddy_host::file_engine::serve(std::path::Path::new(&directory)) {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("{error}");
                let storage_error = match error {
                    Error::Io(error) => matches!(
                        error.kind(),
                        io::ErrorKind::StorageFull
                            | io::ErrorKind::QuotaExceeded
                            | io::ErrorKind::ReadOnlyFilesystem
                            | io::ErrorKind::PermissionDenied
                    ),
                    Error::Journal(error) => matches!(
                        error.sqlite_error_code(),
                        Some(rusqlite::ErrorCode::DiskFull | rusqlite::ErrorCode::ReadOnly)
                    ),
                    _ => false,
                };
                if storage_error {
                    ExitCode::from(5)
                } else {
                    ExitCode::FAILURE
                }
            }
        };
    }
    if std::env::args().nth(1).as_deref() == Some("--save-text") {
        return match lexora_buddy_host::file_writer::run(io::stdin().lock()) {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("{error}");
                ExitCode::FAILURE
            }
        };
    }
    let result = if std::env::args().nth(1).as_deref() == Some("--stream") {
        lexora_buddy_host::file_reader::run_stream(io::stdin().lock(), io::stdout().lock())
    } else if std::env::args().nth(1).as_deref() == Some("--batch") {
        lexora_buddy_host::file_reader::run_batch(io::stdin().lock(), io::stdout().lock())
    } else {
        lexora_buddy_host::file_reader::run(io::stdin().lock(), io::stdout().lock())
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}
