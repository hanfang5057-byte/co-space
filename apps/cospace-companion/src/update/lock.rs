//! Serializes one update operation across local processes.
//!
//! Updating does not drain or block a running Host or MCP server. The stable
//! entry is a symlink into an immutable version directory, so replacing it
//! cannot affect a process that has already started: that process keeps its own
//! inode and the next launch picks up the new link. The only shared resource is
//! the update operation itself (staged files, persisted status and the entry
//! flip), which this lock covers.

use std::fs::{File, OpenOptions};
use std::io;
use std::path::Path;

use fs2::FileExt;

use crate::paths;

/// Exclusive ownership of one local update operation.
pub struct UpdateOperation {
    // The lock is released when this handle is dropped, including on panic.
    _lock: File,
}

/// Acquire the single update operation lock without waiting.
///
/// # Errors
/// Returns an I/O error if the coordination directory or lock file cannot be
/// opened, or if another process already owns the operation.
pub fn begin_update(directory: &Path) -> io::Result<UpdateOperation> {
    paths::create_private_directory(directory)?;
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let lock = options.open(directory.join("operation.lock"))?;
    FileExt::try_lock_exclusive(&lock)?;
    Ok(UpdateOperation { _lock: lock })
}
