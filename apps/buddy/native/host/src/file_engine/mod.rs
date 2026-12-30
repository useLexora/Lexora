mod io;
mod journal;
mod listing;
mod operations;
#[cfg(target_os = "linux")]
mod programs;
pub mod protocol;
#[cfg(target_os = "linux")]
mod resource_files;
mod resources;
mod search;
mod server;
mod trash;
mod watch;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
mod windows_shell;

pub use server::serve;

#[cfg(test)]
#[path = "../../__tests__/file_engine_interrupt.rs"]
mod interruption;

#[cfg(test)]
#[path = "../../__tests__/file_engine_staged.rs"]
mod staged;
